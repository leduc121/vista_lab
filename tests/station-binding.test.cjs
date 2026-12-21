'use strict';
// Robot Setup: switching which robot resource this station serves. Temporary copy-style configuration, fake follower, fake API. No motor code.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const f = require('./support/fake-station.cjs');
const { StationApi } = require('../station-api');
const { StationBinding } = require('../station-binding');

function rig(t, { busy = null, adapters = [f.FOLLOWER, f.LEADER], env = {}, writeFile } = {}) {
  const station = f.fakeStation();
  t.after(station.cleanup);
  const world = { busy, adapters };
  let clock = Date.parse('2026-12-06T08:00:00Z');
  const api = new StationApi({ getConfig: () => ({ educationApi: f.API, supabaseUrl: f.SUPABASE, supabaseAnonKey: 'anon' }), fetchImpl: station.backend.fetchImpl, now: () => clock });
  const make = (over = {}) => new StationBinding({ configDir: station.configDir, api, env, now: () => (clock += 1000), busyReason: () => world.busy,
    discover: () => ({ adapters: world.adapters.map((serial) => ({ serial })) }), ...(writeFile ? { writeFile } : {}), ...over });
  return { station, backend: station.backend.state, server: station.backend, api, binding: make(), make, world, advance: (ms) => { clock += ms; } };
}
const login = (r, email = 'admin-both@example.test') => r.api.login({ email, password: f.PASSWORD });
const target = async (r, over = {}) => {
  const { deviceId } = await r.binding.enrollIdentity({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW });
  return { organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW, deviceId, confirmSerial: f.FOLLOWER, approvedBy: 'Owner Test', ...over };
};
/** The wizard order: check sessions while the old device can still be asked, then suspend it. */
async function ready(r, over) {
  await login(r);
  const t = await target(r, over);
  await r.binding.checkSessions();
  await r.binding.suspendCurrentDevice({ confirm: true });
  return t;
}
const refused = (promise, reason) => assert.rejects(promise, (e) => { assert.match(e.message, reason); return true; });

test('the current resource, school, device, follower and calibration are reported from the station files', (t) => {
  const r = rig(t);
  const now = r.binding.current();
  assert.equal(now.binding.robotId, f.ROBOT_OLD);
  assert.equal(now.binding.organizationId, f.ORG_OLD);
  assert.equal(now.binding.deviceId, f.DEVICE_OLD);
  assert.equal(now.binding.physicalEnabled, true);
  assert.deepEqual([now.follower.expected, now.follower.present], [f.FOLLOWER, true]);
  assert.equal(now.calibration.ok, true);
  assert.equal(now.interrupted, null);
  assert.doesNotMatch(JSON.stringify(now), /PRIVATE KEY/);
});

const BINDING_CHECKS = ['usb_serial', 'follower_identity', 'calibration', 'joint_limits', 'station_auth', 'resource_match', 'school_authorization', 'edge_device', 'execution_readiness'];
const states = (report) => Object.fromEntries(report.checks.map((c) => [c.id, c.state]));
const codes = (report) => report.physical.blockers.map((b) => b.code);

test('acceptance is never READY from USB discovery alone', async (t) => {
  const r = rig(t);
  r.backend.offline = true;
  const report = await r.binding.acceptance();
  const by = states(report);
  assert.deepEqual(Object.keys(by), BINDING_CHECKS);
  assert.equal(by.usb_serial, 'PASS');
  assert.equal(by.station_auth, 'BLOCKED');
  assert.equal(by.execution_readiness, 'BLOCKED');
  assert.notEqual(report.overall, 'PASS');
  assert.ok(codes(report).includes('binding_not_ready'));
});

test('a switched binding is READY without any STOP test; STOP and physical execution are reported apart and physical stays off', async (t) => {
  const r = rig(t);
  await r.binding.apply(await ready(r));
  const report = await r.binding.acceptance();
  for (const id of BINDING_CHECKS) assert.equal(states(report)[id], 'PASS', id);
  assert.equal(report.overall, 'PASS');
  assert.equal(report.stop.state, 'UNVERIFIED');
  assert.deepEqual([report.physical.enabled, report.physical.configured], [false, false]);
  assert.deepEqual(codes(report), ['physical_disabled']);
  assert.ok(report.physical.perRun.length >= 3, 'conditions Setup cannot verify are named, not assumed');
  assert.equal('commissioning' in JSON.parse(fs.readFileSync(path.join(r.station.configDir, 'execution.json'), 'utf8')), false);
});

test('a station commissioned before Robot Setup is not blocked for lack of a recorded STOP', async (t) => {
  const r = rig(t);
  await login(r);
  const report = await r.binding.acceptance();
  assert.equal(report.overall, 'PASS');
  assert.equal(report.stop.state, 'UNVERIFIED');
  assert.deepEqual([report.physical.enabled, report.physical.configured, codes(report)], [true, true, []]);
});

test('a failed binding check blocks physical execution even when it is enabled', async (t) => {
  const r = rig(t, { adapters: [f.LEADER] });
  await login(r);
  const report = await r.binding.acceptance();
  assert.equal(report.overall, 'FAIL');
  assert.deepEqual([report.physical.configured, codes(report)], [false, ['binding_not_ready']]);
});

test('only staff with robot.control can sign in to setup; the token never leaves the process', async (t) => {
  const r = rig(t);
  await refused(login(r, 'student@example.test'), /setup_access_denied/);
  await refused(r.api.login({ email: 'admin-new@example.test', password: 'wrong' }), /setup_login_denied/);
  const status = await login(r, 'admin-new@example.test');
  assert.deepEqual(status.organizations.map((o) => [o.organizationId, o.canManageDevices]), [[f.ORG_NEW, true]]);
  assert.doesNotMatch(JSON.stringify([status, r.api.status()]), /user:|fake-password/);
});

test('an authorized school lists its resources; an unauthorized school or resource is rejected', async (t) => {
  const r = rig(t);
  await login(r, 'admin-new@example.test');
  const list = await r.binding.resources(f.ORG_NEW);
  assert.deepEqual(list.map((x) => [x.robotId, x.entitled]), [[f.ROBOT_NEW, true]]);
  await refused(r.binding.resources(f.ORG_OTHER), /school_not_authorized/);
  await refused(r.binding.enrollIdentity({ organizationId: f.ORG_OTHER, robotId: f.ROBOT_NEW }), /school_not_authorized/);
  await refused(r.binding.enrollIdentity({ organizationId: f.ORG_NEW, robotId: f.ROBOT_UNENTITLED }), /resource_not_authorized/);
});

test('enrollment creates a private identity file and verifies school and resource', async (t) => {
  const r = rig(t);
  await login(r, 'admin-new@example.test');
  const { deviceId } = await r.binding.enrollIdentity({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW });
  const file = path.join(r.station.configDir, 'edge-identities', `${deviceId}.json`);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);   // Windows has no POSIX mode
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), ['apiBase', 'deviceId', 'privateKeyPem']);
  assert.equal(r.binding.current().binding.deviceId, f.DEVICE_OLD, 'preparing changes nothing active');
});

test('an instructor can use an enrollment code from the Web; a code of another school is rejected and leaves no identity', async (t) => {
  const r = rig(t);
  await login(r, 'teacher-new@example.test');
  await refused(r.binding.enrollIdentity({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW }), /enrollment_code_required/);
  const wrong = r.server.addDevice({ organizationId: f.ORG_OLD });
  await refused(r.binding.enrollIdentity({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW, enrollmentCode: r.server.issueCode(wrong.id) }), /edge_identity_wrong_school/);
  assert.deepEqual(fs.readdirSync(path.join(r.station.configDir, 'edge-identities')), []);
  // the Web registers a device with no Resource: the server would never give it a program, so it must not become the station's identity
  const unbound = r.server.addDevice({ organizationId: f.ORG_NEW });
  await refused(r.binding.enrollIdentity({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW, enrollmentCode: r.server.issueCode(unbound.id) }), /edge_identity_not_bound_to_resource/);
  assert.deepEqual(fs.readdirSync(path.join(r.station.configDir, 'edge-identities')), []);
  const right = r.server.addDevice({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW });
  assert.equal((await r.binding.enrollIdentity({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW, enrollmentCode: r.server.issueCode(right.id) })).deviceId, right.id);
});

test('an invalid Edge identity is rejected', async (t) => {
  const r = rig(t);
  const target_ = await ready(r);
  await refused(r.binding.apply({ ...target_, deviceId: f.uuid(999) }), /edge_identity_missing/);
  await refused(r.binding.apply({ ...target_, deviceId: '../../etc/passwd' }), /edge_identity_invalid/);
  const file = path.join(r.station.configDir, 'edge-identities', `${target_.deviceId}.json`);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.privateKeyPem = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  fs.writeFileSync(file, JSON.stringify(data));
  await refused(r.binding.apply(target_), /preflight_failed:.*new_identity/);
  assert.equal(r.binding.current().binding.robotId, f.ROBOT_OLD);
});

for (const [name, spoil, reason] of [
  ['a missing calibration file', (r) => fs.rmSync(r.station.followerCal), /preflight_failed:.*calibration/],
  ['a changed calibration file', (r) => fs.appendFileSync(r.station.followerCal, ' '), /preflight_failed:.*calibration/],
  ['a busy robot (program or motor lease)', (r) => { r.world.busy = 'program_running'; }, /preflight_failed:.*station_idle/],
  ['an executing target resource', (r) => { r.backend.robots[f.ORG_NEW][0].usage = 'executing'; }, /preflight_failed:.*target_resource/],
  ['an open Lab Session on the current resource', (r) => { r.backend.robots[f.ORG_OLD][0].usage = 'in_lab_session'; }, /preflight_failed:.*current_sessions/],
  ['a different USB serial', (r) => { r.world.adapters = ['SOMEOTHERARM99']; }, /preflight_failed:.*usb_serial/],
  ['a wrongly confirmed serial', (r, t) => { t.confirmSerial = f.LEADER; }, /preflight_failed:.*confirmation/],
  ['no approver name', (r, t) => { t.approvedBy = '  '; }, /preflight_failed:.*confirmation/],
  ['an old device that is still active', (r) => { r.backend.devices.get(f.DEVICE_OLD).status = 'active'; }, /preflight_failed:.*old_device/],
  ['an unreachable server', (r) => { r.backend.offline = true; }, /preflight_failed:/],
]) {
  test(`switching is refused with ${name}, and nothing changes`, async (t) => {
    const r = rig(t);
    const want = await ready(r);
    const before = r.station.bytes();
    spoil(r, want);
    await refused(r.binding.apply(want), reason);
    assert.deepEqual(r.station.bytes(), before);
    assert.equal(fs.existsSync(path.join(r.station.configDir, 'profile-switch.json')), false);
  });
}

test('a pending approval for the current resource blocks switching', async (t) => {
  const r = rig(t);
  await login(r);
  const want = await target(r);
  r.backend.executions.push({ id: f.uuid(50), robotId: f.ROBOT_OLD, organizationId: f.ORG_OLD, state: 'APPROVED' });
  assert.equal((await r.binding.checkSessions()).pending, 'some');
  await refused(r.binding.apply({ ...want, acknowledgeSessionsUnverified: true }), /preflight_failed:.*current_sessions/);
});

test('sessions that cannot be verified need an explicit acknowledgement', async (t) => {
  const r = rig(t);
  await login(r);
  const want = await target(r);
  r.backend.devices.get(f.DEVICE_OLD).status = 'suspended';
  await refused(r.binding.apply(want), /preflight_failed:.*current_sessions/);
  await r.binding.apply({ ...want, acknowledgeSessionsUnverified: true });
  assert.equal(r.binding.current().binding.robotId, f.ROBOT_NEW);
});

test('suspending the old device needs explicit confirmation and never revokes', async (t) => {
  const r = rig(t);
  await login(r);
  await refused(r.binding.suspendCurrentDevice({}), /confirmation_required/);
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'active');
  await r.binding.suspendCurrentDevice({ confirm: true });
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'suspended');
  assert.equal(r.backend.calls.some((c) => /revoke|^DELETE/.test(c)), false);
});

test('switch: backup is created, the new binding is active, physical execution is off, calibration and limits are untouched; restore is exact', async (t) => {
  const r = rig(t);
  const want = await ready(r);
  const before = r.station.bytes(), calibration = r.station.calibrationBytes();
  const result = await r.binding.apply(want);
  const backup = path.join(r.station.configDir, 'profiles', result.previousProfile);
  assert.equal(fs.readFileSync(path.join(backup, 'execution.json'), 'utf8'), before['execution.json']);
  assert.equal(fs.readFileSync(path.join(backup, 'so101-pair.json'), 'utf8'), before['so101-pair.json']);
  assert.equal(fs.readFileSync(path.join(backup, 'commissioning.snapshot.json'), 'utf8'), before['commissioning.json']);

  const now = r.binding.current();
  assert.deepEqual([now.binding.robotId, now.binding.organizationId, now.binding.deviceId, now.binding.physicalEnabled], [f.ROBOT_NEW, f.ORG_NEW, want.deviceId, false]);
  const execution = JSON.parse(r.station.bytes()['execution.json']);
  assert.equal('commissioning' in execution, false);
  assert.equal(execution.agentDir, JSON.parse(before['execution.json']).agentDir, 'the runtime is not replaced');
  const record = JSON.parse(fs.readFileSync(path.join(r.station.configDir, 'profiles', result.profile, 'commissioning.json'), 'utf8'));
  const original = JSON.parse(before['commissioning.json']);
  for (const key of ['schema', 'followerSerial', 'calibrationFile', 'calibrationSha256', 'jointLimitsDeg']) assert.deepEqual(record[key], original[key]);
  assert.deepEqual([record.robotId, record.ownerApprovedBy], [f.ROBOT_NEW, 'Owner Test']);
  assert.equal(r.station.bytes()['commissioning.json'], before['commissioning.json']);
  assert.equal(r.station.calibrationBytes(), calibration);

  assert.equal(r.binding.allows(f.ROBOT_OLD), false, 'previous resource blocked');
  assert.equal(r.binding.allows(f.ROBOT_NEW), true, 'new resource accepted');

  await refused(r.binding.restore({ profile: result.previousProfile, confirmSerial: f.FOLLOWER }), /new_device_still_active/);
  r.backend.devices.get(want.deviceId).status = 'suspended';
  await r.binding.restore({ profile: result.previousProfile, confirmSerial: f.FOLLOWER });
  assert.deepEqual(r.station.bytes(), before);
  assert.equal(r.binding.current().binding.profile, result.previousProfile);
  assert.equal(r.binding.allows(f.ROBOT_OLD), true);
  assert.equal(r.binding.allows(f.ROBOT_NEW), false);
  assert.equal(r.station.calibrationBytes(), calibration);
});

test('a profile saved by station_profile.py is reused as the backup and can be restored', async (t) => {
  const r = rig(t);
  const folder = path.join(r.station.configDir, 'profiles', 'original');
  fs.mkdirSync(folder, { recursive: true });
  for (const name of ['execution.json', 'so101-pair.json']) fs.copyFileSync(path.join(r.station.configDir, name), path.join(folder, name));
  fs.copyFileSync(r.station.commissioning, path.join(folder, 'commissioning.snapshot.json'));
  const want = await ready(r);
  assert.equal((await r.binding.apply(want)).previousProfile, 'original');
});

test('restore refuses a wrong serial, an unknown profile and a changed commissioning file', async (t) => {
  const r = rig(t);
  const want = await ready(r);
  const { previousProfile } = await r.binding.apply(want);
  r.backend.devices.get(want.deviceId).status = 'suspended';
  await refused(r.binding.restore({ profile: previousProfile, confirmSerial: f.LEADER }), /serial_confirmation_mismatch/);
  await refused(r.binding.restore({ profile: '../x', confirmSerial: f.FOLLOWER }), /profile_invalid/);
  await refused(r.binding.restore({ profile: 'nothing', confirmSerial: f.FOLLOWER }), /profile_missing/);
  fs.appendFileSync(r.station.commissioning, ' ');
  await refused(r.binding.restore({ profile: previousProfile, confirmSerial: f.FOLLOWER }), /commissioning_changed/);
  assert.equal(r.binding.current().binding.robotId, f.ROBOT_NEW);
});

test('offline restore needs an explicit acknowledgement', async (t) => {
  const r = rig(t);
  const want = await ready(r);
  const before = r.station.bytes();
  const { previousProfile } = await r.binding.apply(want);
  r.backend.offline = true;
  await refused(r.binding.restore({ profile: previousProfile, confirmSerial: f.FOLLOWER }), /new_device_unverified/);
  await r.binding.restore({ profile: previousProfile, confirmSerial: f.FOLLOWER, acknowledgeUnverified: true });
  assert.deepEqual(r.station.bytes(), before);
});

test('a write failing half way rolls the station back to the previous configuration', async (t) => {
  let fail = false;
  const { atomicWrite } = require('../station-binding');
  const r = rig(t, { writeFile: (file, data) => { if (fail && file.endsWith(`userData${path.sep}so101-pair.json`)) { fail = false; throw new Error('ENOSPC'); } atomicWrite(file, data); } });
  const want = await ready(r);
  const before = r.station.bytes();
  fail = true;
  await refused(r.binding.apply(want), /switch_failed_rolled_back/);
  assert.deepEqual(r.station.bytes(), before);
  assert.equal(r.binding.current().interrupted, null);
});

test('a switch interrupted by a crash is rolled back at the next start', async (t) => {
  let fail = false;
  const { atomicWrite } = require('../station-binding');
  const r = rig(t, { writeFile: (file, data) => { if (fail && file.endsWith(`userData${path.sep}so101-pair.json`)) throw new Error('power lost'); atomicWrite(file, data); } });
  const want = await ready(r);
  const before = r.station.bytes();
  fail = true;                                                          // the rollback write fails too, as in a crash
  await refused(r.binding.apply(want), /switch_failed_rollback_incomplete/);
  assert.notEqual(r.binding.current().interrupted, null);
  await refused(r.binding.apply(want), /interrupted/);
  const next = r.make({ writeFile: atomicWrite });
  assert.equal(next.recover().recovered, true);
  assert.deepEqual(r.station.bytes(), before);
  assert.equal(next.current().interrupted, null);
  assert.equal(next.recover().recovered, false);
});

test('environment overrides block switching because the station would not read the files being changed', async (t) => {
  const r = rig(t, { env: { VISTA_EXECUTION_IDENTITY: '/x' } });
  const want = await ready(r);
  await refused(r.binding.apply(want), /preflight_failed:.*env_override/);
});

test('the owner enables physical execution with one confirmed action, without any STOP test', async (t) => {
  const r = rig(t);
  const want = await ready(r);
  await r.binding.apply(want);
  const calibration = r.station.calibrationBytes();
  await refused(r.binding.enablePhysical({ confirmSerial: 'x' }), /serial_confirmation_mismatch/);
  r.world.adapters = [f.LEADER];
  await refused(r.binding.enablePhysical({ confirmSerial: f.FOLLOWER }), /follower_not_detected/);
  r.world.adapters = [f.FOLLOWER, f.LEADER];
  r.world.busy = 'program_running';
  await refused(r.binding.enablePhysical({ confirmSerial: f.FOLLOWER }), /station_busy/);
  r.world.busy = null;
  r.api.logout();
  await refused(r.binding.enablePhysical({ confirmSerial: f.FOLLOWER }), /setup_sign_in_required|school_not_authorized/);
  assert.equal(r.binding.current().binding.physicalEnabled, false);
  await login(r);
  await r.binding.enablePhysical({ confirmSerial: f.FOLLOWER });
  const now = r.binding.current().binding;
  assert.deepEqual([now.physicalEnabled, now.robotId], [true, f.ROBOT_NEW]);
  assert.notEqual(now.profile, null, 'the profile follows, so restore still works');
  assert.equal(r.station.calibrationBytes(), calibration);
  const report = await r.binding.acceptance();
  assert.equal(report.stop.state, 'UNVERIFIED', 'enabling never claims STOP was observed');
  assert.deepEqual(codes(report).filter((c) => c !== 'binding_not_ready'), []);
});

test('a STOP really observed on the bound resource is still recorded, for information', async (t) => {
  const r = rig(t);
  await r.binding.apply(await ready(r));
  r.binding.recordRun({ state: 'STOPPED', physical: false, program: { robotId: f.ROBOT_OLD } });
  r.binding.recordRun({ state: 'COMPLETED', physical: false, program: { robotId: f.ROBOT_NEW } });
  assert.equal((await r.binding.acceptance()).stop.state, 'UNVERIFIED');
  r.binding.recordRun({ state: 'STOPPED', physical: false, program: { robotId: f.ROBOT_NEW } });
  assert.equal((await r.binding.acceptance()).stop.state, 'PASS');
});

test('binding code has no motor, serial-port or shell access', () => {
  for (const name of ['station-binding.js', 'station-api.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
    assert.doesNotMatch(source, /child_process|serialport|lerobot|\/dev\/tty|move-arm|start-calibration|robot_execution/, name);
  }
});

// ---- SEC-1 / F-A: the Edge Identity's school, the Station's pinned school, the Operator's school and the bound Resource must agree (asked of the backend) ------------
const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function reconcileRig(t) {
  const logs = [];
  const r = rig(t, {});
  const binding = r.make({ log: (e) => logs.push(e) });
  const pin = (organizationId) => { const file = path.join(r.station.configDir, 'so101-pair.json'); const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (organizationId === null) delete j.operatorOrganizationId; else j.operatorOrganizationId = organizationId; fs.writeFileSync(file, JSON.stringify(j)); };
  return { ...r, binding, logs, pin, device: () => r.backend.devices.get(f.DEVICE_OLD) };
}
const reason = async (r, org) => (await r.binding.reconcile({ operatorOrganizationId: org })).reason;

test('F-A: device, pinned school, Operator school and bound Resource agree: allowed', async (t) => {
  const r = reconcileRig(t);
  assert.deepEqual(await r.binding.reconcile({ operatorOrganizationId: f.ORG_OLD }), { ok: true, organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD });
});

test('F-A: Device of school A with an Operator of school B is denied', async (t) => {
  const r = reconcileRig(t);
  assert.equal(await reason(r, f.ORG_NEW), 'operator_wrong_school');
});

test('F-A: Device of school A with a Station pinned to school B is denied (the school comes from the backend, not from the local pin)', async (t) => {
  const r = reconcileRig(t);
  r.pin(f.ORG_NEW);
  assert.equal(await reason(r, f.ORG_NEW), 'edge_identity_wrong_school');
});

test('F-A: a revoked / suspended Edge Identity is denied', async (t) => {
  const r = reconcileRig(t);
  for (const status of ['suspended', 'revoked']) { r.device().status = status; assert.equal(await reason(r, f.ORG_OLD), 'edge_identity_rejected', status); }
});

test('F-A: an identity the backend cannot be asked about fails closed, and so does a missing identity or an API that is down', async (t) => {
  const r = reconcileRig(t);
  const down = r.make({ api: { deviceSession: async () => ({ state: 'unreachable' }) } });
  assert.equal((await down.reconcile({ operatorOrganizationId: f.ORG_OLD })).reason, 'edge_identity_unverifiable');
  const throws = r.make({ api: { deviceSession: async () => { throw new Error('boom'); } } });
  assert.equal((await throws.reconcile({ operatorOrganizationId: f.ORG_OLD })).reason, 'edge_identity_unverifiable');
  fs.rmSync(path.join(r.station.configDir, 'edge-identity.json'), { force: true });
  const execution = JSON.parse(fs.readFileSync(path.join(r.station.configDir, 'execution.json'), 'utf8'));
  fs.rmSync(execution.identity, { force: true });
  assert.equal(await reason(r, f.ORG_OLD), 'edge_identity_missing');
});

test('F-A: a Station with no pinned school never picks one for itself, and an Operator with no verified school is denied', async (t) => {
  const r = reconcileRig(t);
  assert.equal(await reason(r, null), 'operator_school_unknown');
  assert.equal(await reason(r, undefined), 'operator_school_unknown');
  r.pin(null);
  for (const org of [f.ORG_OLD, f.ORG_NEW, null]) assert.equal(await reason(r, org), 'station_school_not_pinned');
});

test('F-A: a device not bound to any Robot Resource, or bound to a different one, is denied', async (t) => {
  const r = reconcileRig(t);
  r.device().robotId = null;
  assert.equal(await reason(r, f.ORG_OLD), 'edge_identity_not_bound_to_resource');
  r.device().robotId = f.ROBOT_NEW;
  assert.equal(await reason(r, f.ORG_OLD), 'edge_identity_wrong_resource');
});

test('F-A: nothing is cached between calls (a device revoked after one good check is refused at the next) and the log never carries a secret', async (t) => {
  const r = reconcileRig(t);
  assert.equal((await r.binding.reconcile({ operatorOrganizationId: f.ORG_OLD })).ok, true);
  r.device().status = 'revoked';
  assert.equal((await r.binding.reconcile({ operatorOrganizationId: f.ORG_OLD })).ok, false);
  await reason(r, f.ORG_NEW);
  const text = JSON.stringify(r.logs);
  assert.match(text, /station_reconcile_denied/);
  assert.doesNotMatch(text, /PRIVATE KEY|privateKey|token|vd1\./i);
});

test('F-A: the Operator-facing program channels reconcile AFTER the Operator gate; there is no other way to list, check or start a program', () => {
  for (const ch of ['program:list', 'program:preflight', 'program:start', 'program:rerun', 'program:readiness-check']) {
    const i = mainSource.indexOf(`registerHandle('${ch}'`); assert.ok(i > 0, ch);
    const body = mainSource.slice(i, mainSource.indexOf('\n  registerHandle(', i + 10));
    assert.ok(body.indexOf('operatorAuth.assertAuthorized()') > -1 && body.indexOf('requireStationConsistent()') > body.indexOf('operatorAuth.assertAuthorized()'), `${ch}: Operator gate, then reconcile`);
    if (ch === 'program:start' || ch === 'program:rerun') assert.ok(body.indexOf('requireStationConsistent()') < body.indexOf('startApproved('), `${ch}: reconcile before start`);
  }
  // one place starts a program, and only those two channels reach it
  assert.equal(mainSource.split('programs.start(').length - 1, 1);
  assert.equal(mainSource.split('startApproved(').length - 1, 2);
  // switching the Station's school drops the Operator, so no old school carries over
  assert.match(mainSource, /afterSwitch:[^\n]*\n?[^\n]*operatorAuth\.logout\(\)/);
});

// ---- Desktop acceptance closure: P2-3 (one source for the pinned school) and P2-4 (reconcile no longer spends the device's authentications) -------------------------
test('P2-3: the school comes from the same source as the Operator login; a just-onboarded Station (devices file only) is reconciled, nothing is assumed when there is no pin', async (t) => {
  const r = reconcileRig(t);
  r.pin(null);                                                                              // no so101-pair.json pin (a Station that has only so101-devices.json)
  const fromDevices = (value) => r.make({ pinnedOrganization: value });
  assert.equal((await fromDevices(() => f.ORG_OLD).reconcile({ operatorOrganizationId: f.ORG_OLD })).ok, true);
  assert.equal((await fromDevices(() => null).reconcile({ operatorOrganizationId: f.ORG_OLD })).reason, 'station_school_not_pinned');
  assert.equal((await fromDevices(() => { throw new Error('devices_config_corrupt'); }).reconcile({ operatorOrganizationId: f.ORG_OLD })).reason, 'station_school_not_pinned');
  assert.equal((await fromDevices(() => f.ORG_NEW).reconcile({ operatorOrganizationId: f.ORG_NEW })).reason, 'edge_identity_wrong_school');     // the backend still decides the device's school
  assert.equal((await fromDevices(() => f.ORG_OLD).reconcile({ operatorOrganizationId: f.ORG_NEW })).reason, 'operator_wrong_school');
  assert.match(mainSource, /pinnedOrganization: \(\) => loadStationPair\(\)\.operatorOrganizationId/);   // main.js wires the Operator login's own source
});

function countingApi(r, over = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(`${init?.method || 'GET'} ${url.replace(f.API, '')}`); return over.fetch ? over.fetch(url, init, r.station.backend.fetchImpl) : r.station.backend.fetchImpl(url, init); };
  let clock = Date.parse('2026-12-09T08:00:00Z');
  const api = new StationApi({ getConfig: () => ({ educationApi: f.API, supabaseUrl: f.SUPABASE, supabaseAnonKey: 'anon' }), fetchImpl, now: () => clock });
  return { api, calls, advance: (ms) => { clock += ms; }, identity: JSON.parse(fs.readFileSync(JSON.parse(fs.readFileSync(path.join(r.station.configDir, 'execution.json'), 'utf8')).identity, 'utf8')) };
}
const authCalls = (calls) => calls.filter((c) => /auth\/(challenge|token)/.test(c)).length;

test('P2-4: thirty guarded calls authenticate the device once; /devices/me is still asked every time, so a revoked device is refused at the very next call', async (t) => {
  const r = reconcileRig(t); const c = countingApi(r);
  for (let i = 0; i < 30; i += 1) assert.equal((await c.api.deviceSession(c.identity)).state, 'active');
  assert.equal(authCalls(c.calls), 2, 'one challenge + one token');
  assert.equal(c.calls.filter((x) => x.endsWith('/devices/me')).length, 30);
  r.device().status = 'revoked';
  assert.equal((await c.api.deviceSession(c.identity)).state, 'inactive');
  r.device().status = 'active';
  c.advance(16 * 60 * 1000);                                                                // the access token expired: a new one is obtained, not reused
  const before = authCalls(c.calls); assert.equal((await c.api.deviceSession(c.identity)).state, 'active'); assert.equal(authCalls(c.calls) - before, 2);
});

test('P2-4: a rate-limit refusal is reported as such (fail closed, no retry); an unreachable server is reported as unreachable', async (t) => {
  const r = reconcileRig(t);
  const limited = countingApi(r, { fetch: async (url, init, real) => (/auth\/challenge/.test(url) ? { ok: false, status: 429, json: async () => ({}) } : real(url, init)) });
  const session = await limited.api.deviceSession(limited.identity);
  assert.deepEqual([session.state, session.reason], ['unreachable', 'rate_limited']);
  assert.equal(limited.calls.length, 1, 'no retry loop');
  assert.equal((await r.make({ api: limited.api }).reconcile({ operatorOrganizationId: f.ORG_OLD })).reason, 'edge_identity_rate_limited');
  const down = countingApi(r, { fetch: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal((await r.make({ api: down.api }).reconcile({ operatorOrganizationId: f.ORG_OLD })).reason, 'edge_identity_unverifiable');
});

// The station found on 2026-12-14: its identity is the one the Simulation Edge also uses, bound to no Resource, so Robot Programs answered
// edge_identity_not_bound_to_resource and Robot Setup refused every way out (same Resource, old device still active).
test('a station whose identity is bound to no Resource is repaired on the same Resource, and that identity keeps running', async (t) => {
  const r = rig(t);
  await login(r);
  r.backend.devices.get(f.DEVICE_OLD).robotId = null;
  assert.deepEqual(await r.binding.reconcile({ operatorOrganizationId: f.ORG_OLD }), { ok: false, reason: 'edge_identity_not_bound_to_resource' });
  assert.equal(states(await r.binding.acceptance()).resource_match, 'FAIL', 'never READY with an identity that cannot list programs');
  r.backend.executions.push({ id: f.uuid(51), robotId: f.ROBOT_OLD, organizationId: f.ORG_OLD, state: 'APPROVED' });   // waiting on the same Resource
  r.backend.robots[f.ORG_OLD][0].usage = 'executing';   // what the server answers while an approved program waits
  const { deviceId } = await r.binding.enrollIdentity({ organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD });
  const want = { organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD, deviceId, confirmSerial: f.FOLLOWER, approvedBy: 'Owner Test' };
  const report = await r.binding.preflight(want, { forApply: true });
  assert.deepEqual(report.checks.filter((c) => c.state !== 'PASS'), []);
  assert.equal(report.needsAcknowledgement, false);
  await r.binding.apply(want);
  const now = r.binding.current().binding;
  assert.deepEqual([now.robotId, now.organizationId, now.deviceId, now.physicalEnabled], [f.ROBOT_OLD, f.ORG_OLD, deviceId, false]);
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'active', 'the shared identity is not suspended');
  assert.equal(r.backend.calls.some((c) => /suspend|revoke|^DELETE/.test(c)), false);
  assert.deepEqual(await r.binding.reconcile({ operatorOrganizationId: f.ORG_OLD }), { ok: true, organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD });
});

test('same Resource: a station whose Edge identity file is gone is rebound to a new identity of that Resource', async (t) => {
  const r = rig(t);
  await login(r);
  const exec = JSON.parse(fs.readFileSync(path.join(r.station.configDir, 'execution.json'), 'utf8'));
  fs.rmSync(exec.identity, { force: true });
  const { deviceId } = await r.binding.enrollIdentity({ organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD });
  const want = { organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD, deviceId, confirmSerial: f.FOLLOWER, approvedBy: 'Owner Test' };
  const report = await r.binding.preflight(want, { forApply: true });
  assert.deepEqual(report.checks.filter((c) => c.state !== 'PASS'), []);
  await r.binding.apply(want);
  assert.equal(r.binding.current().binding.deviceId, deviceId);
});

test('enrolling a code for a device whose identity file exists never deletes that file', async (t) => {
  const r = rig(t);
  await login(r);
  const { deviceId } = await r.binding.enrollIdentity({ organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD });
  const file = path.join(r.station.configDir, 'edge-identities', `${deviceId}.json`);
  const before = fs.readFileSync(file, 'utf8');
  const origEnroll = r.binding.api.enroll.bind(r.binding.api);
  r.binding.api.enroll = (code, save) => origEnroll(code, (value) => save({ ...value, deviceId }));
  await assert.rejects(r.binding.enrollIdentity({ organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD }), /edge_identity_already_exists/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('a bound identity is never replaced on the same Resource without suspending it', async (t) => {
  const r = rig(t);
  await login(r);
  const { deviceId } = await r.binding.enrollIdentity({ organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD });
  await refused(r.binding.apply({ organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD, deviceId, confirmSerial: f.FOLLOWER, approvedBy: 'Owner Test' }),
    /preflight_failed:.*target_differs.*old_device|preflight_failed:.*old_device/);
});
