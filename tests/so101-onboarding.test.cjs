'use strict';
/**
 * Fresh-machine SO-101 onboarding, in an ISOLATED environment: a temp HOME/userData, a fake /dev/serial/by-id directory and fake calibration roots.
 * It never reads the developer's calibration/config directories, never touches /dev, never opens a serial port and never moves a motor.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ob = require('../so101-onboarding');
const policy = require('../lelab-policy');

const LEADER = 'AAAA111111', FOLLOWER = 'BBBB222222', OTHER = 'CCCC333333';
function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-onboard-'));
  const byId = path.join(home, 'dev', 'serial', 'by-id'); const tty = path.join(home, 'dev');
  fs.mkdirSync(byId, { recursive: true });
  const plug = (serial, vendorLabel, ttyName) => { fs.writeFileSync(path.join(tty, ttyName), ''); fs.symlinkSync(path.join(tty, ttyName), path.join(byId, `usb-${vendorLabel}_${serial}-if00`)); };
  const root = path.join(home, '.cache', 'huggingface', 'lerobot', 'calibration');
  const userData = path.join(home, 'userData');
  return { home, byId, tty, plug, root, userData, pairFile: path.join(userData, 'so101-pair.json'), devicesFile: path.join(userData, 'so101-devices.json'),
    deps: { byIdDir: byId, udev: () => ({ usbVendorId: '1a86', usbProductId: '55d3' }) } };
}
const cal = (shift = 0) => Object.fromEntries(ob.JOINTS.map((j, i) => [j, { id: i + 1, drive_mode: 0, homing_offset: 100 + shift + i, range_min: 500 + i, range_max: 3500 - i }]));
const writeCal = (file, obj = cal()) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj)); return file; };
const ORG = '123e4567-e89b-42d3-a456-426614174000';

test('first launch: nothing configured, nothing plugged in -> NO_CONFIG, no adapters, no error, nothing created', () => {
  const w = world(); fs.rmSync(w.byId, { recursive: true });
  const st = ob.onboardingStatus({ pairFile: w.pairFile, devicesFile: w.devicesFile, calibrationRoot: w.root, python: path.join(w.home, 'none'), guardDir: w.home }, w.deps);
  assert.equal(st.state, 'NO_CONFIG'); assert.deepEqual(st.adapters.adapters, []); assert.equal(st.checks.lelabPython, false);
  assert.equal(fs.existsSync(w.userData), false);
});

test('discovery is vendor-agnostic, uses the USB serial (not ttyACM order), ignores foreign entries and never opens a port', () => {
  const w = world();
  w.plug(LEADER, '1a86_USB_Single_Serial', 'ttyACM7'); w.plug(FOLLOWER, 'FTDI_FT232R_USB_UART', 'ttyUSB3');
  fs.symlinkSync(path.join(w.tty, 'ttyUSB3'), path.join(w.byId, 'not-a-usb-serial-entry'));
  const { adapters } = ob.discoverAdapters(w.deps);
  assert.deepEqual(adapters.map((a) => a.serial).sort(), [LEADER, FOLLOWER].sort());
  assert.equal(adapters.find((a) => a.serial === LEADER).device, fs.realpathSync(path.join(w.tty, 'ttyACM7')));
  assert.equal(adapters.find((a) => a.serial === FOLLOWER).label, 'FTDI_FT232R_USB_UART');
  assert.equal(ob.resolveByIdPath(FOLLOWER, w.deps), path.join(w.byId, `usb-FTDI_FT232R_USB_UART_${FOLLOWER}-if00`));
  assert.equal(policy.byIdPath(FOLLOWER, w.deps), path.join(w.byId, `usb-FTDI_FT232R_USB_UART_${FOLLOWER}-if00`));   // the policy no longer hardcodes the CH34x name
  assert.equal(ob.resolveByIdPath(OTHER, w.deps), null);
});

test('a changed plug order cannot swap the arms: the serial resolves to wherever that adapter is now', () => {
  const w = world(); w.plug(LEADER, 'X_Y', 'ttyACM0'); w.plug(FOLLOWER, 'X_Y', 'ttyACM1');
  const before = fs.realpathSync(policy.byIdPath(LEADER, w.deps));
  for (const n of fs.readdirSync(w.byId)) fs.unlinkSync(path.join(w.byId, n));
  fs.symlinkSync(path.join(w.tty, 'ttyACM1'), path.join(w.byId, `usb-X_Y_${LEADER}-if00`)); fs.symlinkSync(path.join(w.tty, 'ttyACM0'), path.join(w.byId, `usb-X_Y_${FOLLOWER}-if00`));
  const after = fs.realpathSync(policy.byIdPath(LEADER, w.deps));
  assert.notEqual(before, after);
  assert.equal(after, fs.realpathSync(path.join(w.tty, 'ttyACM1')));
});

test('full fresh-user flow: assign roles -> calibration pending (teleop refused) -> import calibrations -> finalize -> restart reloads -> teleop validation passes', () => {
  const w = world(); w.plug(LEADER, 'A_B', 'ttyACM0'); w.plug(FOLLOWER, 'A_B', 'ttyACM1');
  const adapters = ob.discoverAdapters(w.deps).adapters;
  // the operator must choose: wrong or missing choices are refused
  assert.throws(() => ob.saveDevicesConfig(w.devicesFile, { leaderSerial: LEADER, followerSerial: LEADER, calibrationRoot: w.root, adapters }), /leader_and_follower_must_differ/);
  assert.throws(() => ob.saveDevicesConfig(w.devicesFile, { leaderSerial: LEADER, followerSerial: OTHER, calibrationRoot: w.root, adapters }), /adapter_not_present/);
  assert.throws(() => ob.saveDevicesConfig(w.devicesFile, { leaderSerial: LEADER, followerSerial: FOLLOWER, calibrationRoot: w.root, adapters, organizationId: 'not-a-uuid' }), /operator_organization_invalid/);
  assert.equal(fs.existsSync(w.devicesFile), false);
  assert.equal(ob.saveDevicesConfig(w.devicesFile, { leaderSerial: LEADER, followerSerial: FOLLOWER, calibrationRoot: w.root, adapters, organizationId: ORG, roleCodes: ['instructor'] }).state, 'DEVICES_SAVED_CALIBRATION_PENDING');
  if (process.platform !== 'win32') assert.equal(fs.statSync(w.devicesFile).mode & 0o777, 0o600);   // POSIX permission bits do not exist on Windows
  const pending = ob.loadPairOrDevices(w.pairFile, w.devicesFile);
  assert.equal(pending.calibrationPending, true); assert.equal(pending.operatorOrganizationId, ORG);
  const body = { leader_port: path.join(w.tty, 'ttyACM0'), follower_port: path.join(w.tty, 'ttyACM1'), leader_config: 'x.json', follower_config: 'y.json' };
  assert.throws(() => policy.validateTeleopRequest(body, pending, w.deps), /calibration_pending/);             // never teleoperate before calibration is pinned
  assert.equal(policy.validateCalibrationRequest({ device_type: 'robot', port: body.follower_port, config_file: 'new_follower' }, pending, w.deps).newConfig, 'new_follower.json');   // first-time calibration is possible
  // no calibration yet: nothing is invented
  let st = ob.onboardingStatus({ pairFile: w.pairFile, devicesFile: w.devicesFile, calibrationRoot: w.root, python: __filename, guardDir: w.home }, w.deps);
  assert.equal(st.state, 'DEVICES_SAVED_CALIBRATION_PENDING'); assert.deepEqual(st.configuredPair.calibration.leader, []); assert.equal(st.configuredPair.leaderPresent, true);
  assert.throws(() => ob.finalizePair(w.pairFile, w.devicesFile, { leaderConfig: 'missing.json', followerConfig: 'missing2.json' }), /leader_calibration_unreadable/);
  // import existing, valid calibration files (kept elsewhere, e.g. a USB stick)
  const srcL = writeCal(path.join(w.home, 'usb', 'leader.json'), cal(1)), srcF = writeCal(path.join(w.home, 'usb', 'follower.json'), cal(2));
  const iL = ob.importCalibration({ src: srcL, role: 'leader', serial: LEADER, root: w.root }), iF = ob.importCalibration({ src: srcF, role: 'follower', serial: FOLLOWER, root: w.root });
  assert.equal(iL.file, `vista_so101_leader_${LEADER}.json`); assert.equal(iF.created, true);
  assert.equal(ob.importCalibration({ src: srcL, role: 'leader', serial: LEADER, root: w.root }).created, false);   // idempotent
  const fin = ob.finalizePair(w.pairFile, w.devicesFile, { leaderConfig: iL.file, followerConfig: iF.file });
  assert.equal(fin.state, 'PAIR_READY');
  // "restart": a brand-new load from disk
  const reloaded = ob.loadPairOrDevices(w.pairFile, w.devicesFile);
  assert.equal(reloaded.calibrationPending, undefined); assert.equal(reloaded.leader.calibrationSha256, iL.sha256);
  assert.equal(reloaded.operatorOrganizationId, ORG);
  const ok = policy.validateTeleopRequest({ ...body, leader_config: iL.file, follower_config: iF.file }, reloaded, w.deps);
  assert.equal(ok.leader.serial, LEADER); assert.equal(ok.follower.serial, FOLLOWER);
  // the pinned calibration is enforced: a later change is refused, a swapped port is refused
  fs.writeFileSync(path.join(w.root, 'teleoperators', 'so_leader', iL.file), JSON.stringify(cal(9)));
  assert.throws(() => policy.validateTeleopRequest({ ...body, leader_config: iL.file, follower_config: iF.file }, reloaded, w.deps), /leader_calibration_changed/);
  assert.throws(() => policy.validateTeleopRequest({ ...body, leader_port: body.follower_port, follower_port: body.leader_port, leader_config: iL.file, follower_config: iF.file }, reloaded, w.deps), /port_does_not_match_serial/);
  // replacing a finished configuration needs an explicit replace and leaves a backup
  assert.throws(() => ob.finalizePair(w.pairFile, w.devicesFile, { leaderConfig: iL.file, followerConfig: iF.file }), /config_exists/);
});

test('calibration problems are reported, never papered over: corrupt, wrong shape, bad ranges, missing, different file with the same name', () => {
  const w = world(); const dir = path.join(w.root, 'robots', 'so_follower'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'corrupt.json'), '{not json'); writeCal(path.join(dir, 'fewjoints.json'), { shoulder_pan: cal().shoulder_pan });
  const badRange = cal(); badRange.elbow_flex.range_min = 4000; writeCal(path.join(dir, 'badrange.json'), badRange);
  const dup = cal(); dup.gripper.id = 1; writeCal(path.join(dir, 'dupid.json'), dup); writeCal(path.join(dir, 'good.json'));
  const scanned = Object.fromEntries(ob.scanCalibrations({ root: w.root, role: 'follower', serial: FOLLOWER }).files.map((f) => [f.file, f]));
  assert.equal(scanned['corrupt.json'].error, 'corrupt_json'); assert.equal(scanned['fewjoints.json'].error, 'joint_set_mismatch');
  assert.match(scanned['badrange.json'].error, /range_invalid/); assert.match(scanned['dupid.json'].error, /id_invalid/); assert.equal(scanned['good.json'].ok, true);
  assert.throws(() => ob.importCalibration({ src: path.join(dir, 'corrupt.json'), role: 'follower', serial: FOLLOWER, root: w.root }), /calibration_corrupt_json/);
  assert.throws(() => ob.importCalibration({ src: path.join(w.home, 'absent.json'), role: 'follower', serial: FOLLOWER, root: w.root }), /calibration_unreadable/);
  assert.throws(() => ob.importCalibration({ src: 'relative.json', role: 'follower', serial: FOLLOWER, root: w.root }), /source_path_invalid/);
  const first = ob.importCalibration({ src: path.join(dir, 'good.json'), role: 'follower', serial: FOLLOWER, root: w.root });
  const other = writeCal(path.join(w.home, 'other.json'), cal(5));
  const before = fs.readFileSync(path.join(dir, first.file), 'utf8');
  assert.throws(() => ob.importCalibration({ src: other, role: 'follower', serial: FOLLOWER, root: w.root }), /calibration_exists_different/);
  assert.equal(fs.readFileSync(path.join(dir, first.file), 'utf8'), before);                                   // the existing calibration was NOT overwritten
});

test('config replacement keeps a backup; devices config cannot be replaced silently', () => {
  const w = world(); w.plug(LEADER, 'A_B', 'ttyACM0'); w.plug(FOLLOWER, 'A_B', 'ttyACM1'); const adapters = ob.discoverAdapters(w.deps).adapters;
  const req = { leaderSerial: LEADER, followerSerial: FOLLOWER, calibrationRoot: w.root, adapters };
  ob.saveDevicesConfig(w.devicesFile, req);
  assert.throws(() => ob.saveDevicesConfig(w.devicesFile, { ...req, leaderSerial: FOLLOWER, followerSerial: LEADER }), /config_exists/);
  ob.saveDevicesConfig(w.devicesFile, { ...req, leaderSerial: FOLLOWER, followerSerial: LEADER }, { replace: true });
  assert.equal(fs.readdirSync(w.userData).filter((n) => n.startsWith('so101-devices.json.bak-')).length, 1);
  assert.equal(ob.loadPairOrDevices(w.pairFile, w.devicesFile).leader.usbSerial, FOLLOWER);
  fs.writeFileSync(w.devicesFile, '{broken'); assert.throws(() => ob.loadPairOrDevices(w.pairFile, w.devicesFile), /devices_config_corrupt/);
});

test('disconnected adapters are reported after the mapping is saved', () => {
  const w = world(); w.plug(LEADER, 'A_B', 'ttyACM0'); w.plug(FOLLOWER, 'A_B', 'ttyACM1');
  ob.saveDevicesConfig(w.devicesFile, { leaderSerial: LEADER, followerSerial: FOLLOWER, calibrationRoot: w.root, adapters: ob.discoverAdapters(w.deps).adapters });
  fs.unlinkSync(path.join(w.byId, `usb-A_B_${FOLLOWER}-if00`));
  const st = ob.onboardingStatus({ pairFile: w.pairFile, devicesFile: w.devicesFile, calibrationRoot: w.root, python: __filename, guardDir: w.home }, w.deps);
  assert.equal(st.configuredPair.leaderPresent, true); assert.equal(st.configuredPair.followerPresent, false);
  assert.throws(() => policy.validateCalibrationRequest({ device_type: 'robot', port: path.join(w.tty, 'ttyACM1'), config_file: 'fresh' }, ob.loadPairOrDevices(w.pairFile, w.devicesFile), w.deps), /port_or_device_not_present|port_does_not_match_serial/);
});

test('LeLab interpreter resolution: explicit env, then the per-user venv, then the uv tool location', () => {
  const home = path.join(path.sep, 'h'), userData = path.join(path.sep, 'u'); const has = (set) => (p) => set.includes(p);
  const explicit = path.join(path.sep, 'e', 'py'), venv = path.join(userData, 'lelab-venv', 'bin', 'python'), uv = path.join(home, '.local', 'share', 'uv', 'tools', 'lelab', 'bin', 'python');
  assert.equal(ob.resolveLeLabPython({ env: { VISTA_LELAB_PYTHON: explicit }, home, userData, exists: has([explicit, venv]) }), explicit);
  assert.equal(ob.resolveLeLabPython({ env: {}, home, userData, exists: has([venv]) }), venv);
  assert.equal(ob.resolveLeLabPython({ env: {}, home, userData, exists: has([]) }), uv);
  assert.equal(ob.defaultCalibrationRoot({}, home), path.join(home, '.cache', 'huggingface', 'lerobot', 'calibration'));
});

test('nothing developer-specific is hardcoded and the packaged app ships the module', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'so101-onboarding.js'), 'utf8');
  for (const forbidden of ['ttyACM', 'ttyUSB', '5B8E116773', '5B79016810', '/home/quangduc', 'quangduc']) assert.equal(src.includes(forbidden), false, forbidden);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(pkg.build.files.includes('so101-onboarding.js'));
  new Function(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));   // main.js must parse (it once did not)
});
