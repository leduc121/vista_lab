'use strict';
/**
 * SO-101 first-run onboarding for VISTA Desktop (no motor, no serial port is ever opened here).
 *
 *   discover USB serial adapters (/dev/serial/by-id + udev facts)  ->  operator assigns Leader / Follower (never guessed)
 *   -> save devices (calibration pending)  ->  import an existing calibration OR calibrate through the guarded LeLab flow
 *   -> finalize: pin the calibration SHA-256 into so101-pair.json (schema vista.so101.pair.v1, unchanged)  ->  restart-safe.
 *
 * Nothing here hardcodes a tty name, a developer serial number, a developer path or an adapter vendor string. Files are never overwritten
 * (a different file with the same name is refused); replacing a configuration keeps a timestamped backup.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { parsePairConfig } = require('./lelab-policy');

const BY_ID_DIR = '/dev/serial/by-id';
const SERIAL_RE = /^[A-Za-z0-9]{6,32}$/;
const JOINTS = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const ROLE_DIR = { leader: path.join('teleoperators', 'so_leader'), follower: path.join('robots', 'so_follower') };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** usb-<vendor>_<product>_<SERIAL>-ifNN  ->  parts (the serial is the last '_' separated token before -ifNN). */
function parseByIdName(name) {
  const m = /^usb-(.+)_([A-Za-z0-9]{6,32})-if(\d{2})$/.exec(name || '');
  return m ? { label: m[1], serial: m[2], iface: m[3] } : null;
}

function udevFacts(device, execFile = execFileSync) {
  try {
    const out = execFile('udevadm', ['info', '-q', 'property', '-n', device], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    const get = (k) => (new RegExp(`^${k}=(.*)$`, 'm').exec(out) || [])[1] || null;
    return { usbVendorId: get('ID_VENDOR_ID'), usbProductId: get('ID_MODEL_ID'), usbPath: get('ID_PATH'), usbSerialShort: get('ID_SERIAL_SHORT') };
  } catch { return null; }                  // udevadm missing (other OS, container): report what by-id alone tells us
}

/**
 * Lists the serial adapters currently plugged in. Identity is the USB serial from /dev/serial/by-id (stable across ports and reboots); `device` is
 * only the CURRENT tty and is informational. Read-only: directory listing, realpath and `udevadm info` — no port is opened.
 */
function discoverAdapters(deps = {}) {
  const dir = deps.byIdDir || BY_ID_DIR, readdir = deps.readdir || fs.readdirSync, realpath = deps.realpath || fs.realpathSync;
  let names = [];
  try { names = readdir(dir); } catch { return { platformSupported: fs.existsSync(dir), adapters: [], note: 'no_serial_by_id_directory' }; }
  const seen = new Map();
  for (const name of names.sort()) {
    const parsed = parseByIdName(name); if (!parsed) continue;
    let device = null; try { device = realpath(path.join(dir, name)); } catch { continue; }
    const facts = (deps.udev || udevFacts)(device) || {};
    const entry = { serial: parsed.serial, byId: path.join(dir, name), device, label: parsed.label, ...facts,
      // A HINT only (CH34x bridge used on SO-101 boards). Any adapter can still be chosen manually; an unrecognised one is simply marked.
      so101Candidate: facts.usbVendorId === '1a86' };
    if (!seen.has(parsed.serial) || parsed.iface < seen.get(parsed.serial).iface) seen.set(parsed.serial, { ...entry, iface: parsed.iface });
  }
  return { platformSupported: true, adapters: [...seen.values()].map(({ iface, ...rest }) => rest), note: null };
}

/** by-id path of a USB serial, found by scanning the directory (no hardcoded vendor string). Null when absent; throws when the serial is ambiguous. */
function resolveByIdPath(serial, deps = {}) {
  const dir = deps.byIdDir || BY_ID_DIR, readdir = deps.readdir || fs.readdirSync;
  if (!SERIAL_RE.test(serial || '')) throw new Error('serial_invalid');
  let names; try { names = readdir(dir); } catch { return null; }
  const hits = names.filter((n) => parseByIdName(n)?.serial === serial);
  if (!hits.length) return null;
  const sorted = hits.sort();
  return path.join(dir, sorted[0]);
}

// ---- calibration -------------------------------------------------------------------------------------------------------------------------
/** Structural validation of a LeRobot SO-101 calibration file. It proves the file is well formed — NOT which physical arm it came from. */
function validateCalibrationObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 'not_an_object';
  const keys = Object.keys(obj);
  if (keys.length !== JOINTS.length || !JOINTS.every((j) => keys.includes(j))) return 'joint_set_mismatch';
  const ids = new Set();
  for (const j of JOINTS) {
    const c = obj[j]; const int = (v) => Number.isInteger(v);
    if (!c || !int(c.id) || c.id < 1 || c.id > 253 || ids.has(c.id)) return `${j}:id_invalid`;
    ids.add(c.id);
    if (![0, 1].includes(c.drive_mode)) return `${j}:drive_mode_invalid`;
    if (!int(c.homing_offset) || Math.abs(c.homing_offset) > 8192) return `${j}:homing_offset_invalid`;
    if (!int(c.range_min) || !int(c.range_max) || c.range_min < 0 || c.range_max > 4095 || c.range_min >= c.range_max) return `${j}:range_invalid`;
  }
  return null;
}
function readCalibrationFile(file) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, error: 'unreadable' }; }
  let obj; try { obj = JSON.parse(text); } catch { return { ok: false, error: 'corrupt_json' }; }
  const error = validateCalibrationObject(obj);
  return error ? { ok: false, error } : { ok: true, sha256: sha256File(file), joints: JOINTS.length };
}

/** Same location LeLab/LeRobot use for this user (the managed service runs with this HOME). */
function defaultCalibrationRoot(env = process.env, home = os.homedir()) {
  return env.HF_LEROBOT_CALIBRATION || path.join(env.HF_HOME || path.join(home, '.cache', 'huggingface'), 'lerobot', 'calibration');
}
const calibrationDir = (root, role) => path.join(root, ROLE_DIR[role]);

function scanCalibrations({ root, role, serial }) {
  if (!ROLE_DIR[role]) throw new Error('role_invalid');
  const dir = calibrationDir(root, role); let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return { dir, files: [] }; }
  return { dir, files: names.map((file) => ({ file, ...readCalibrationFile(path.join(dir, file)), conventionalName: file === conventionalName(role, serial) })) };
}
const conventionalName = (role, serial) => `vista_so101_${role}_${serial}.json`;

/** Copies a VALID calibration file into the LeRobot calibration directory under the conventional name. Never overwrites a different file. */
function importCalibration({ src, role, serial, root }) {
  if (!ROLE_DIR[role]) throw new Error('role_invalid');
  if (!SERIAL_RE.test(serial || '')) throw new Error('serial_invalid');
  if (!src || !path.isAbsolute(src)) throw new Error('source_path_invalid');
  const check = readCalibrationFile(src); if (!check.ok) throw new Error(`calibration_${check.error}`);
  const dir = calibrationDir(root, role); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = path.join(dir, conventionalName(role, serial));
  try { fs.writeFileSync(dest, fs.readFileSync(src), { flag: 'wx', mode: 0o600 }); return { file: path.basename(dest), sha256: check.sha256, created: true }; }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (sha256File(dest) === check.sha256) return { file: path.basename(dest), sha256: check.sha256, created: false };   // already there, identical: idempotent
    throw new Error('calibration_exists_different');                                                                    // never overwrite a working calibration
  }
}

// ---- configuration files ------------------------------------------------------------------------------------------------------------------
function atomicWrite(file, data, { replace = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) {
    if (!replace) throw new Error('config_exists');
    fs.copyFileSync(file, `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`, fs.constants.COPYFILE_EXCL);
  }
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}
function parseOperator({ organizationId, roleCodes }) {
  if (organizationId !== undefined && organizationId !== null && organizationId !== '' && !UUID_RE.test(String(organizationId))) throw new Error('operator_organization_invalid');
  const roles = roleCodes && roleCodes.length ? roleCodes : undefined;
  if (roles && !(Array.isArray(roles) && roles.every((r) => /^[a-z][a-z0-9_]{2,39}$/.test(r) && r !== 'student'))) throw new Error('operator_roles_invalid');
  return { organizationId: organizationId ? String(organizationId).toLowerCase() : undefined, roleCodes: roles };
}

/** Step 1: the operator-confirmed role assignment. Calibration is still pending, so teleoperation stays refused (see lelab-policy). */
function saveDevicesConfig(file, { leaderSerial, followerSerial, calibrationRoot, organizationId, roleCodes, adapters }, opts = {}) {
  if (!SERIAL_RE.test(leaderSerial || '') || !SERIAL_RE.test(followerSerial || '')) throw new Error('serial_invalid');
  if (leaderSerial === followerSerial) throw new Error('leader_and_follower_must_differ');
  if (adapters) {                                                       // when the caller knows what is plugged in, both choices must be real adapters
    const present = new Set(adapters.map((a) => a.serial));
    if (!present.has(leaderSerial) || !present.has(followerSerial)) throw new Error('adapter_not_present');
  }
  if (!path.isAbsolute(calibrationRoot || '')) throw new Error('calibration_root_invalid');
  const op = parseOperator({ organizationId, roleCodes });
  const data = { schema: 'vista.so101.devices.v1', pairId: 'so101-pair',
    leader: { usbSerial: leaderSerial, calibrationDir: calibrationDir(calibrationRoot, 'leader') },
    follower: { usbSerial: followerSerial, calibrationDir: calibrationDir(calibrationRoot, 'follower') },
    ...(op.organizationId ? { operatorOrganizationId: op.organizationId } : {}), ...(op.roleCodes ? { operatorRoleCodes: op.roleCodes } : {}) };
  atomicWrite(file, data, opts);
  return { state: 'DEVICES_SAVED_CALIBRATION_PENDING' };
}

function parseDevicesConfig(raw) {
  if (!raw || raw.schema !== 'vista.so101.devices.v1') throw new Error('devices_config_schema_invalid');
  const side = (name, suffix) => {
    const s = raw[name];
    if (!s || !SERIAL_RE.test(s.usbSerial || '') || typeof s.calibrationDir !== 'string' || !path.isAbsolute(s.calibrationDir) || !s.calibrationDir.endsWith(suffix)) throw new Error(`devices_config_${name}_invalid`);
    // pair-shaped, but with NO accepted calibration: every teleoperation start is refused until the pair is finalized
    return { usbSerial: s.usbSerial, acceptedConfigNames: [], calibrationDir: s.calibrationDir, calibrationSha256: null };
  };
  const leader = side('leader', 'so_leader'), follower = side('follower', 'so_follower');
  if (leader.usbSerial === follower.usbSerial) throw new Error('devices_config_same_serial');
  const op = parseOperator({ organizationId: raw.operatorOrganizationId, roleCodes: raw.operatorRoleCodes });
  return { leader, follower, pairId: String(raw.pairId || 'so101-pair'), operatorOrganizationId: op.organizationId || null, operatorRoleCodes: op.roleCodes || null, calibrationPending: true };
}

/** What the station loads: the finalized pair when present; otherwise the devices file (calibration pending); otherwise `pair_config_missing`. */
function loadPairOrDevices(pairFile, devicesFile) {
  try { return require('./lelab-policy').loadPairConfig(pairFile); } catch (error) {
    if (error.message !== 'pair_config_missing') throw error;
  }
  let raw; try { raw = JSON.parse(fs.readFileSync(devicesFile, 'utf8')); } catch (error) { if (error.code === 'ENOENT') throw new Error('pair_config_missing'); throw new Error('devices_config_corrupt'); }
  return parseDevicesConfig(raw);
}

/** Final step: pin the chosen calibration files (validated, SHA-256) into the strict pair configuration. */
function finalizePair(pairFile, devicesFile, { leaderConfig, followerConfig }, opts = {}) {
  let raw; try { raw = JSON.parse(fs.readFileSync(devicesFile, 'utf8')); } catch { throw new Error('devices_not_saved'); }
  const dev = parseDevicesConfig(raw);
  const side = (s, file, role) => {
    if (!/^[A-Za-z0-9_.-]{3,96}\.json$/.test(file || '')) throw new Error(`${role}_config_name_invalid`);
    const full = path.join(s.calibrationDir, file);
    const check = readCalibrationFile(full); if (!check.ok) throw new Error(`${role}_calibration_${check.error}`);
    return { usbSerial: s.usbSerial, acceptedConfigNames: [file], calibrationDir: s.calibrationDir, calibrationSha256: check.sha256 };
  };
  const pair = { schema: 'vista.so101.pair.v1', pairId: dev.pairId, leader: side(dev.leader, leaderConfig, 'leader'), follower: side(dev.follower, followerConfig, 'follower'),
    ...(dev.operatorOrganizationId ? { operatorOrganizationId: dev.operatorOrganizationId } : {}), ...(dev.operatorRoleCodes ? { operatorRoleCodes: dev.operatorRoleCodes } : {}) };
  parsePairConfig(pair);                                               // self-check with the strict production parser before anything is written
  atomicWrite(pairFile, pair, opts);
  return { state: 'PAIR_READY', leader: pair.leader.acceptedConfigNames[0], follower: pair.follower.acceptedConfigNames[0] };
}

/** One call for the UI: where the operator is in the flow, what is plugged in, and what is missing. Never opens a port. */
function onboardingStatus({ pairFile, devicesFile, calibrationRoot, python, guardDir }, deps = {}) {
  const fsx = deps.fs || fs;
  const out = { state: 'NO_CONFIG', configuredPair: null, adapters: discoverAdapters(deps), calibrationRoot, checks: {
    lelabPython: Boolean(python) && fsx.existsSync(python), guard: Boolean(guardDir) && fsx.existsSync(path.join(guardDir, 'vista_action_guard.py')) && fsx.existsSync(path.join(guardDir, 'sitecustomize.py')) } };
  try {
    const pair = loadPairOrDevices(pairFile, devicesFile);
    out.state = pair.calibrationPending ? 'DEVICES_SAVED_CALIBRATION_PENDING' : 'PAIR_READY';
    const present = new Set(out.adapters.adapters.map((a) => a.serial));
    out.configuredPair = { leaderSerial: pair.leader.usbSerial, followerSerial: pair.follower.usbSerial, leaderPresent: present.has(pair.leader.usbSerial), followerPresent: present.has(pair.follower.usbSerial),
      calibration: pair.calibrationPending ? { leader: scanCalibrations({ root: calibrationRoot, role: 'leader', serial: pair.leader.usbSerial }).files, follower: scanCalibrations({ root: calibrationRoot, role: 'follower', serial: pair.follower.usbSerial }).files } : 'pinned' };
  } catch (error) { out.state = error.message === 'pair_config_missing' ? 'NO_CONFIG' : 'CONFIG_ERROR'; out.error = error.message === 'pair_config_missing' ? null : error.message; }
  return out;
}

/** First existing LeLab interpreter: explicit env, the managed per-user venv, then the `uv tool` location. Reports the default when none exists (fails loudly later). */
function resolveLeLabPython({ env = process.env, home = os.homedir(), userData, exists = fs.existsSync } = {}) {
  const candidates = [env.VISTA_LELAB_PYTHON, userData && path.join(userData, 'lelab-venv', 'bin', 'python'), path.join(home, '.local', 'share', 'uv', 'tools', 'lelab', 'bin', 'python')].filter(Boolean);
  return candidates.find((c) => exists(c)) || candidates[candidates.length - 1];
}

module.exports = { parseByIdName, discoverAdapters, resolveByIdPath, validateCalibrationObject, readCalibrationFile, defaultCalibrationRoot, scanCalibrations, importCalibration,
  saveDevicesConfig, parseDevicesConfig, loadPairOrDevices, finalizePair, onboardingStatus, resolveLeLabPython, conventionalName, JOINTS };
