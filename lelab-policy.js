'use strict';
/**
 * VISTA Robot Control Station — policy for the embedded Hugging Face LeLab service.
 *
 * LeLab (Apache-2.0, https://github.com/huggingface/leLab, commit 9b5afae) is run UNMODIFIED as a managed local service. Everything the
 * embedded UI may ask the service to do passes through this policy first (see lelab-gateway.js). Nothing here touches hardware.
 *
 * Default is DENY for every non-GET API call; LeLab features that are not part of the P0 scope (dataset recording, training, inference,
 * uploads, Hugging Face login, self-update, extra installs) are refused so the embedded view cannot reach the network or other motors.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ---- route classification ----------------------------------------------------------------------------------------------------------------
const ALLOW_READ = [
  /^\/health$/, /^\/get-configs$/, /^\/teleoperation-status$/, /^\/joint-positions$/, /^\/calibration-status$/,
  /^\/calibration-configs\/(robot|teleop)$/, /^\/available-ports$/, /^\/available-cameras$/, /^\/robots$/, /^\/robots\/[^/]+$/,
  /^\/robot-port\/[^/]+$/, /^\/robot-config\/[^/]+$/, /^\/camera-feed\/[^/]+$/, /^\/ws-test$/
];
// Safe writes: stop/finish actions and LeLab's own robot-record/port bookkeeping (plain local JSON/TXT; never motor access).
const ALLOW_WRITE = [
  { method: 'POST', re: /^\/stop-teleoperation$/ }, { method: 'POST', re: /^\/stop-calibration$/ }, { method: 'POST', re: /^\/complete-calibration-step$/ },
  { method: 'POST', re: /^\/start-port-detection$/ }, { method: 'POST', re: /^\/detect-port-after-disconnect$/ },
  { method: 'POST', re: /^\/save-robot-port$/ }, { method: 'POST', re: /^\/save-robot-config$/ }, { method: 'POST', re: /^\/robots\/[^/]+$/ }
];
// Motor-moving / EEPROM-writing starts. These need the hardware lease and body validation.
const GATED = [
  { method: 'POST', re: /^\/move-arm$/, gate: 'teleoperation' },       // LeLab's name for "start teleoperation"
  { method: 'POST', re: /^\/start-calibration$/, gate: 'calibration' } // writes EEPROM
];
// Anything under these prefixes is out of P0 scope (and several reach the network). GET static assets are everything else.
const API_PREFIXES = [
  '/datasets', '/dataset-', '/jobs', '/system', '/hf-auth', '/recording', '/start-recording', '/stop-recording', '/start-inference',
  '/stop-inference', '/inference-status', '/upload-dataset', '/delete-dataset', '/dataset-info', '/move-arm', '/start-calibration',
  '/stop-teleoperation', '/stop-calibration', '/complete-calibration-step', '/start-port-detection', '/detect-port-after-disconnect',
  '/save-robot', '/robot', '/calibration', '/teleoperation', '/joint-positions', '/available-', '/camera-feed', '/get-configs', '/health', '/ws'
];

function classifyRequest(method, pathname) {
  const m = String(method || 'GET').toUpperCase();
  let p;
  try { p = decodeURIComponent(String(pathname || '/')); } catch { return { action: 'deny', reason: 'bad_path' }; }
  if (p.includes('..') || p.includes('\\') || p.includes('\0')) return { action: 'deny', reason: 'bad_path' };
  if (m === 'DELETE') return { action: 'deny', reason: 'delete_blocked_protects_calibration' };
  for (const g of GATED) if (m === g.method && g.re.test(p)) return { action: 'gate', gate: g.gate };
  for (const w of ALLOW_WRITE) if (m === w.method && w.re.test(p)) return { action: 'allow', kind: 'write' };
  if (m === 'GET' || m === 'HEAD') {
    if (ALLOW_READ.some((re) => re.test(p))) return { action: 'allow', kind: 'read' };
    if (p === '/ws/joint-data') return { action: 'allow', kind: 'ws' };
    if (API_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix.endsWith('-') || prefix.endsWith('/') ? prefix : prefix + '/') || p.startsWith(prefix))) {
      return { action: 'deny', reason: 'out_of_p0_scope' };
    }
    return { action: 'allow', kind: 'static' };
  }
  return { action: 'deny', reason: 'method_not_allowed' };
}

// ---- pair configuration (owner-written, absent by default) ---------------------------------------------------------------------------------
const SERIAL_RE = /^[A-Za-z0-9]{6,32}$/;
const ID_RE = /^[A-Za-z0-9_.-]{3,96}$/;

function parsePairConfig(raw) {
  if (!raw || typeof raw !== 'object' || raw.schema !== 'vista.so101.pair.v1') throw new Error('pair_config_schema_invalid');
  const side = (name, expectedDir) => {
    const s = raw[name];
    if (!s || !SERIAL_RE.test(s.usbSerial || '') || !Array.isArray(s.acceptedConfigNames) || !s.acceptedConfigNames.length ||
        !s.acceptedConfigNames.every((n) => ID_RE.test(n.replace(/\.json$/, ''))) || typeof s.calibrationSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(s.calibrationSha256) ||
        typeof s.calibrationDir !== 'string' || !path.isAbsolute(s.calibrationDir)) throw new Error(`pair_config_${name}_invalid`);
    if (!s.calibrationDir.endsWith(expectedDir)) throw new Error(`pair_config_${name}_dir_invalid`);
    return { usbSerial: s.usbSerial, acceptedConfigNames: s.acceptedConfigNames.map((n) => (n.endsWith('.json') ? n : `${n}.json`)),
      calibrationDir: s.calibrationDir, calibrationSha256: s.calibrationSha256 };
  };
  const leader = side('leader', 'so_leader'), follower = side('follower', 'so_follower');
  if (leader.usbSerial === follower.usbSerial) throw new Error('pair_config_same_serial');
  const org = raw.operatorOrganizationId;
  if (org !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(org))) throw new Error('pair_config_operator_org_invalid');
  let roles = null;
  if (raw.operatorRoleCodes !== undefined) {
    if (!Array.isArray(raw.operatorRoleCodes) || !raw.operatorRoleCodes.length || !raw.operatorRoleCodes.every((r) => /^[a-z][a-z0-9_]{2,39}$/.test(r) && r !== 'student')) throw new Error('pair_config_operator_roles_invalid');
    roles = [...raw.operatorRoleCodes];
  }
  return { leader, follower, pairId: String(raw.pairId || 'so101-pair'), operatorOrganizationId: org ? String(org).toLowerCase() : null, operatorRoleCodes: roles };
}

function loadPairConfig(file) {
  try { return parsePairConfig(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (error) {
    if (error.code === 'ENOENT') throw new Error('pair_config_missing');
    throw error;
  }
}

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** /dev/serial/by-id entry of a USB serial, found by scanning the directory so ANY adapter vendor/product string works (no hardcoded name). Falls back to the
 *  historical CH34x name only when the directory cannot be listed (tests with an injected realpath, other hosts); the caller then fails closed on realpath. */
function byIdPath(serial, deps = {}) {
  const dir = deps.byIdDir || '/dev/serial/by-id';
  try {
    const hits = (deps.readdir || fs.readdirSync)(dir).filter((n) => /^usb-.+_[A-Za-z0-9]{6,32}-if\d{2}$/.test(n) && n.replace(/-if\d{2}$/, '').endsWith(`_${serial}`)).sort();
    if (hits.length) return path.join(dir, hits[0]);
  } catch { /* directory missing */ }
  return `/dev/serial/by-id/usb-1a86_USB_Single_Serial_${serial}-if00`;
}

/**
 * Validates a start request against the pair config. Returns the list of safe facts to show the operator, or throws an Error whose message is a
 * stable reason code. Ports are resolved through /dev/serial/by-id so a changed plug order (ttyACM0/1 swap) can never swap the arms.
 */
function validateTeleopRequest(body, pair, deps = {}) {
  const realpath = deps.realpath || fs.realpathSync;
  const hash = deps.sha256File || sha256File;
  const holders = deps.portHolders || (() => []);
  if (!body || typeof body !== 'object') throw new Error('body_invalid');
  for (const key of ['leader_port', 'follower_port', 'leader_config', 'follower_config']) if (typeof body[key] !== 'string' || !body[key] || body[key].length > 300) throw new Error(`field_invalid:${key}`);
  if (pair.calibrationPending) throw new Error('calibration_pending');   // devices saved, calibration not finalized: teleoperation stays refused
  if (body.leader_port === body.follower_port) throw new Error('leader_and_follower_share_a_port');
  const resolve = (serial, port) => {
    let expected, actual;
    try { expected = realpath(byIdPath(serial, deps)); } catch { throw new Error(`device_not_present:${serial}`); }
    try { actual = realpath(port); } catch { throw new Error(`port_not_present:${port}`); }
    if (expected !== actual) throw new Error(`port_does_not_match_serial:${serial}`);
    return actual;
  };
  const leaderDev = resolve(pair.leader.usbSerial, body.leader_port);
  const followerDev = resolve(pair.follower.usbSerial, body.follower_port);
  const checkConfig = (side, name, sideName) => {
    const file = name.endsWith('.json') ? name : `${name}.json`;
    if (!side.acceptedConfigNames.includes(file)) throw new Error(`${sideName}_calibration_not_accepted:${file}`);
    const full = path.join(side.calibrationDir, file);
    let digest;
    try { digest = hash(full); } catch { throw new Error(`${sideName}_calibration_missing:${file}`); }
    if (digest !== side.calibrationSha256) throw new Error(`${sideName}_calibration_changed:${file}`);
    return { file, sha256: digest };
  };
  const leaderCal = checkConfig(pair.leader, body.leader_config, 'leader');
  const followerCal = checkConfig(pair.follower, body.follower_config, 'follower');
  for (const dev of [leaderDev, followerDev]) {
    const h = holders(dev);
    if (h.length) throw new Error(`serial_port_in_use:${dev}:${h.join(',')}`);
  }
  return { leader: { serial: pair.leader.usbSerial, device: leaderDev, calibration: leaderCal }, follower: { serial: pair.follower.usbSerial, device: followerDev, calibration: followerCal } };
}

/** Calibration may only target a side whose port matches the configured serial. Pressing Start Calibration is the operator's decision to replace
 *  that arm's calibration: an existing file is not a reason to refuse (it is backed up first, see backupCalibrationFiles). */
function validateCalibrationRequest(body, pair, deps = {}) {
  const realpath = deps.realpath || fs.realpathSync;
  const holders = deps.portHolders || (() => []);
  if (!body || typeof body !== 'object' || !['robot', 'teleop'].includes(body.device_type) || typeof body.port !== 'string' || typeof body.config_file !== 'string') throw new Error('body_invalid');
  const side = body.device_type === 'teleop' ? pair.leader : pair.follower;
  const name = body.config_file.endsWith('.json') ? body.config_file : `${body.config_file}.json`;
  if (!/^[A-Za-z0-9_.-]{3,96}$/.test(name)) throw new Error('config_name_invalid');
  let expected, actual;
  try { expected = realpath(byIdPath(side.usbSerial, deps)); actual = realpath(body.port); } catch { throw new Error('port_or_device_not_present'); }
  if (expected !== actual) throw new Error('port_does_not_match_serial');
  const h = holders(actual);
  if (h.length) throw new Error(`serial_port_in_use:${actual}:${h.join(',')}`);
  return { device: actual, serial: side.usbSerial, newConfig: name };
}

/**
 * Backs up the calibration JSON files a recalibration could touch BEFORE LeLab is allowed to start it. Writes to a fresh timestamped directory
 * (flag 'wx', never overwrites a prior backup or any source file), records SHA-256, timestamp, role and USB serial in manifest.json, and verifies
 * every copy by re-hashing. Any failure throws -> the caller refuses Start Calibration. Never restores anything; never touches EEPROM.
 */
function backupCalibrationFiles({ role, side, newConfig, backupRoot, extraFiles = [], now = () => new Date(), fsImpl = fs }) {
  if (!backupRoot || !path.isAbsolute(backupRoot)) throw new Error('calibration_backup_dir_missing');
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(backupRoot, `${stamp}_${role}_${side.usbSerial}`);
  const names = [...new Set([...side.acceptedConfigNames, newConfig])];
  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const files = [];
    for (const name of names) {
      const src = path.join(side.calibrationDir, name);
      let data;
      try { data = fsImpl.readFileSync(src); } catch (e) { if (e.code === 'ENOENT') continue; throw e; } // nothing there yet: nothing to back up
      const sha = crypto.createHash('sha256').update(data).digest('hex');
      const dest = path.join(dir, name);
      fsImpl.writeFileSync(dest, data, { flag: 'wx', mode: 0o600 });
      const back = crypto.createHash('sha256').update(fsImpl.readFileSync(dest)).digest('hex');
      if (back !== sha) throw new Error('backup_verify_failed');
      files.push({ name, source: src, sha256: sha, workingBaseline: side.acceptedConfigNames.includes(name) });
    }
    for (const src of extraFiles) {                       // the profile files a successful calibration rewrites
      let data;
      try { data = fsImpl.readFileSync(src); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      fsImpl.writeFileSync(path.join(dir, `profile_${path.basename(src)}`), data, { flag: 'wx', mode: 0o600 });
    }
    fsImpl.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ schema: 'vista.calibration.backup.v1', createdAt: now().toISOString(), role, usbSerial: side.usbSerial, newConfig, files }, null, 2), { flag: 'wx', mode: 0o600 });
    return { dir, files };
  } catch (e) { throw new Error(`calibration_backup_failed:${e.message}`); }
}

/**
 * After a successful calibration, point the station profile at the new file: the pair's accepted name and SHA-256, the commissioning record of the
 * follower (what Robot Setup and physical execution check), and the saved binding profile that was identical to the active pair.
 */
function pinCalibration({ pairFile, executionFile, role, name }) {
  const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
  const write = (file, data) => { const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`; fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file); };
  const before = read(pairFile);
  if (before === null) return { pinned: false, reason: 'pair_not_configured' };   // first run: onboarding finalizes the pair
  const pair = JSON.parse(before), side = pair[role];
  const file = path.join(side.calibrationDir, name);
  const check = require('./so101-onboarding').readCalibrationFile(file);
  if (!check.ok) throw new Error(`calibration_${check.error}`);
  side.acceptedConfigNames = [name.replace(/\.json$/, '')];
  side.calibrationSha256 = check.sha256;
  parsePairConfig(pair);
  write(pairFile, pair);
  const profiles = path.join(path.dirname(pairFile), 'profiles');
  let names = []; try { names = fs.readdirSync(profiles); } catch { /* none saved */ }
  for (const profile of names) { const copy = path.join(profiles, profile, path.basename(pairFile)); if (read(copy) === before) write(copy, pair); }
  if (role === 'follower' && executionFile) {
    const execution = JSON.parse(read(executionFile) || 'null');
    const recordFile = execution?.commissioning || execution?.commissioningRecord;
    const record = recordFile ? JSON.parse(read(recordFile) || 'null') : null;
    if (record && record.followerSerial === side.usbSerial) write(recordFile, { ...record, calibrationFile: file, calibrationSha256: check.sha256 });
  }
  return { pinned: true, file, sha256: check.sha256 };
}

// ---- exclusive hardware ownership ---------------------------------------------------------------------------------------------------------------
const OWNERS = Object.freeze({ NONE: 'NONE', LELAB_TELEOP: 'MANUAL_TELEOPERATION', LELAB_CALIBRATION: 'CALIBRATION', PHYSICAL_LESSON: 'PHYSICAL_LESSON_EXECUTION', APPROVED_PROGRAM: 'APPROVED_PROGRAM_EXECUTION', AI_TASK: 'AI_TASK_EXECUTION' });

/** One owner at a time. LeLab teleop/calibration and the VISTA Edge (physical connection, arming or a lesson) never overlap. */
class HardwareArbiter {
  constructor() { this.owner = OWNERS.NONE; this.since = null; this.reason = null; }
  snapshot() { return { owner: this.owner, since: this.since, reason: this.reason }; }
  acquire(owner, reason = '') {
    if (!Object.values(OWNERS).includes(owner) || owner === OWNERS.NONE) throw new Error('hardware_owner_invalid');
    if (this.owner !== OWNERS.NONE && this.owner !== owner) throw new Error(`hardware_busy:${this.owner}`);
    this.owner = owner; this.since = this.since || new Date().toISOString(); this.reason = reason || null;
  }
  release(owner) { if (this.owner === owner) { this.owner = OWNERS.NONE; this.since = null; this.reason = null; } }
  isHeldBy(owner) { return this.owner === owner; }
}

/** Reads the PIDs holding a device node open (Linux /proc scan, own processes only). Never blocks on hardware; never throws. */
function procPortHolders(device, procRoot = '/proc') {
  const holders = [];
  let entries = [];
  try { entries = fs.readdirSync(procRoot).filter((n) => /^\d+$/.test(n)); } catch { return holders; }
  for (const pid of entries) {
    if (Number(pid) === process.pid) continue;
    let fds;
    try { fds = fs.readdirSync(path.join(procRoot, pid, 'fd')); } catch { continue; }
    for (const fd of fds) {
      try { if (fs.readlinkSync(path.join(procRoot, pid, 'fd', fd)) === device) { holders.push(Number(pid)); break; } } catch { /* fd closed */ }
    }
  }
  return holders;
}

module.exports = { classifyRequest, parsePairConfig, loadPairConfig, validateTeleopRequest, validateCalibrationRequest, HardwareArbiter, OWNERS, procPortHolders, byIdPath, backupCalibrationFiles, pinCalibration };
