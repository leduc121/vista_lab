'use strict';
// One-click Robot Setup orchestration (robot-setup-auto.js) against the copy-style fake station and the in-memory Education API. No port, no motor, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const f = require('./support/fake-station.cjs');
const { StationApi } = require('../station-api');
const { StationBinding, atomicWrite } = require('../station-binding');
const { AutoSetup } = require('../robot-setup-auto');

const ROBOT_B = f.uuid(14);
function rig(t, { adapters = [f.FOLLOWER, f.LEADER], writeFile, shared } = {}) {
  const station = f.fakeStation(shared);
  t.after(station.cleanup);
  const logs = [];
  const world = { adapters };
  let clock = Date.parse('2026-12-13T08:00:00Z');
  const api = new StationApi({ getConfig: () => ({ educationApi: f.API, supabaseUrl: f.SUPABASE, supabaseAnonKey: 'anon' }), fetchImpl: station.backend.fetchImpl, now: () => clock });
  const binding = new StationBinding({ configDir: station.configDir, api, env: {}, now: () => (clock += 1000), busyReason: () => null, log: (e) => logs.push(e),
    discover: () => ({ adapters: world.adapters.map((serial) => ({ serial })) }), ...(writeFile ? { writeFile } : {}) });
  const auto = new AutoSetup({ binding, api, applyBinding: (want) => binding.apply(want), suspendOld: () => binding.suspendCurrentDevice({ confirm: true }), log: (e) => logs.push(e) });
  const backend = station.backend.state;
  backend.robots[f.ORG_NEW].push({ id: ROBOT_B, name: 'SO101 B', serialNo: 'NEW-003', ownership: 'assigned', adminState: 'available', usage: 'allocated' });
  return { station, backend, api, binding, auto, logs, world };
}
const login = (r, email) => r.api.login({ email, password: f.PASSWORD });
const finish = async (auto) => { for (let i = 0; i < 400 && auto.status().running; i += 1) await new Promise((x) => setImmediate(x)); return auto.status(); };
const run = async (r, over = {}) => { r.auto.start({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW, ...over }); return finish(r.auto); };
const devices = (r) => r.backend.devices.size;
/** The previous Edge Device was already suspended (by the School Admin on the Web), so only the unverifiable-sessions acknowledgement remains. */
const quiet = { confirm: { acknowledgeSessions: true } };
const suspendedOld = (r) => { r.backend.devices.get(f.DEVICE_OLD).status = 'suspended'; };
const stepStates = (status) => Object.fromEntries(status.steps.map((s) => [s.id, s.state]));

test('one authorized Resource is selected for the person; success reports the verified connection and leaves physical execution off', async (t) => {
  const r = rig(t); suspendedOld(r);
  r.backend.robots[f.ORG_NEW].pop();                                   // this school has exactly one Resource
  await login(r, 'admin-new@example.test');
  const prepared = await r.auto.prepare();
  assert.deepEqual(prepared.selected, { organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW });
  const before = devices(r);
  const status = await run(r, quiet);
  assert.equal(status.outcome.state, 'success', JSON.stringify(status.outcome));
  assert.deepEqual(Object.values(stepStates(status)).filter((x) => x !== 'ok'), []);
  assert.equal(status.outcome.summary.model, 'SO-101 Follower');
  assert.equal(status.outcome.summary.stationStatus, 'Connected');
  assert.equal(status.outcome.summary.configuration, 'Verified');
  assert.equal(status.outcome.summary.physicalEnabled, false);
  assert.equal(devices(r), before + 1, 'a new Edge identity was provisioned');
  assert.equal(r.binding.current().binding.robotId, f.ROBOT_NEW);
  assert.equal('commissioning' in JSON.parse(fs.readFileSync(path.join(r.station.configDir, 'execution.json'), 'utf8')), false);
});

test('exactly one usable Resource is auto-selected; several are left for the person to choose and nothing is guessed', async (t) => {
  const r = rig(t);
  await login(r, 'admin-both@example.test');
  const prepared = await r.auto.prepare();
  assert.equal(prepared.resources.filter((x) => x.usable).length, 3);
  assert.equal(prepared.selected, null);
  r.backend.robots[f.ORG_OLD][0].adminState = 'maintenance'; r.backend.robots[f.ORG_NEW].pop(); r.backend.robots[f.ORG_NEW][0].ownership = 'unassigned';
  const one = await r.auto.prepare();
  assert.equal(one.resources.filter((x) => x.usable).length, 0);
  assert.equal(one.selected, null);
  assert.deepEqual(one.resources.map((x) => x.reason).sort(), ['resource_not_authorized', 'resource_not_available']);
});

test('no authorized Resource: the run stops at the Resource step and provisions nothing', async (t) => {
  const r = rig(t);
  r.backend.robots[f.ORG_NEW][0].ownership = 'unassigned';
  await login(r, 'teacher-new@example.test');
  const before = devices(r);
  const status = await run(r);
  assert.deepEqual([status.outcome.state, status.outcome.step, status.outcome.code], ['failed', 'resource', 'resource_not_authorized']);
  assert.equal(stepStates(status).identity, 'pending');
  assert.equal(devices(r), before);
});

test('hardware not connected or not the configured Follower: nothing after the first step runs', async (t) => {
  for (const [adapters, code] of [[[], 'follower_not_detected'], [[f.LEADER], 'follower_serial_mismatch']]) {
    const r = rig(t, { adapters }); await login(r, 'admin-new@example.test');
    const before = r.backend.calls.length;
    const status = await run(r);
    assert.deepEqual([status.outcome.state, status.outcome.step, status.outcome.code], ['failed', 'hardware', code]);
    assert.deepEqual(Object.values(stepStates(status)).slice(1), Array(6).fill('pending'));
    assert.equal(r.backend.calls.length, before, 'the server was not even asked');
    assert.equal(r.binding.current().binding.robotId, f.ROBOT_OLD);
  }
});

test('Edge offline: reported as a server problem at the step that needed it; online again, a retry succeeds', async (t) => {
  const r = rig(t); suspendedOld(r); await login(r, 'admin-new@example.test');
  r.backend.offline = true;
  const down = await run(r, quiet);
  assert.deepEqual([down.outcome.state, down.outcome.code], ['failed', 'server_unreachable']);
  assert.equal(r.binding.current().binding.robotId, f.ROBOT_OLD, 'configuration untouched');
  r.backend.offline = false;
  const up = await run(r, quiet);
  assert.equal(up.outcome.state, 'success', JSON.stringify(up.outcome));
});

test('identity reuse: a second run for the same Resource provisions nothing and leaves the binding as it is', async (t) => {
  const r = rig(t); suspendedOld(r); await login(r, 'admin-new@example.test');
  assert.equal((await run(r, quiet)).outcome.state, 'success');
  const devicesAfter = devices(r), files = fs.readFileSync(path.join(r.station.configDir, 'execution.json'), 'utf8'), profiles = r.binding.current().profiles.length;
  const again = await run(r, quiet);
  assert.equal(again.outcome.state, 'success');
  assert.equal(again.outcome.reused, true);
  assert.equal(devices(r), devicesAfter);
  assert.equal(fs.readFileSync(path.join(r.station.configDir, 'execution.json'), 'utf8'), files);
  assert.equal(r.binding.current().profiles.length, profiles, 'no extra backup or profile');
});

test('an identity enrolled earlier for this Resource is reused; an identity of another Resource is never reused or touched', async (t) => {
  const r = rig(t); suspendedOld(r); await login(r, 'admin-new@example.test');
  const other = await r.binding.enrollIdentity({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW });
  const otherFile = path.join(r.station.configDir, 'edge-identities', `${other.deviceId}.json`), otherBytes = fs.readFileSync(otherFile);
  const simulation = path.join(r.station.root, 'simulation-identity.json'); fs.writeFileSync(simulation, '{"deviceId":"sim"}');
  const count = devices(r);
  const forB = await run(r, { ...quiet, robotId: ROBOT_B });
  assert.equal(forB.outcome.state, 'success', JSON.stringify(forB));
  assert.equal(forB.outcome.reused, false);
  assert.notEqual(forB.outcome.summary.deviceId, other.deviceId);
  assert.equal(devices(r), count + 1);
  assert.deepEqual(fs.readFileSync(otherFile), otherBytes, 'the other Resource identity is byte-identical');
  assert.equal(fs.readFileSync(simulation, 'utf8'), '{"deviceId":"sim"}', 'the Simulation identity is not read or written');
  // now the Resource that identity belongs to: reused, nothing new
  const count2 = devices(r);
  const forA = await run(r, { confirm: { suspendOld: true, acknowledgeSessions: true } });   // B's Edge Device is the one in use now
  assert.equal(forA.outcome.state, 'success', JSON.stringify(forA.outcome));
  assert.equal(forA.outcome.reused, true);
  assert.equal(forA.outcome.summary.deviceId, other.deviceId);
  assert.equal(devices(r), count2);
});

test('a second start while one is running is refused; a finished run can be started again', async (t) => {
  const r = rig(t); suspendedOld(r); await login(r, 'admin-new@example.test');
  r.auto.start({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW, ...quiet });
  assert.throws(() => r.auto.start({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW }), /setup_operation_running/);
  await finish(r.auto);
  assert.doesNotThrow(() => r.auto.start({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW, ...quiet }));
  await finish(r.auto);
});

test('replacing a binding needs the person to confirm suspending the old Edge Device; nothing is suspended or revoked before that', async (t) => {
  const r = rig(t); await login(r, 'admin-both@example.test');
  const asked = await run(r);
  assert.deepEqual([asked.outcome.state, asked.outcome.step, asked.outcome.actions], ['needs_confirmation', 'binding', ['suspend_old_device']]);
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'active');
  assert.equal(r.binding.current().binding.robotId, f.ROBOT_OLD);
  const done = await run(r, { confirm: { suspendOld: true } });
  assert.equal(done.outcome.state, 'success', JSON.stringify(done.outcome));
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'suspended', 'suspended, never revoked');
});

test('an account that cannot manage the old school Edge Device is refused with a clear reason, not a silent skip', async (t) => {
  const r = rig(t); await login(r, 'admin-new@example.test');
  const status = await run(r, { confirm: { suspendOld: true, acknowledgeSessions: true } });
  assert.equal(status.outcome.state, 'failed');
  assert.equal(status.outcome.step, 'binding');
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'active');
});

test('wrong organization: the account is not authorized for that school and nothing is read or written', async (t) => {
  const r = rig(t); await login(r, 'admin-new@example.test');
  const before = devices(r);
  const status = await run(r, { organizationId: f.ORG_OTHER });
  assert.deepEqual([status.outcome.step, status.outcome.code], ['auth', 'school_not_authorized']);
  assert.equal(devices(r), before);
  assert.throws(() => r.auto.start({ organizationId: 'x', robotId: 'y' }), /setup_target_invalid/);
});

test('signed out: the run stops at the auth step', async (t) => {
  const r = rig(t);
  const status = await run(r);
  assert.deepEqual([status.outcome.step, status.outcome.code], ['auth', 'setup_sign_in_required']);
  await assert.rejects(r.auto.prepare(), /setup_sign_in_required/);
});

test('a write that fails half way rolls the station back, is reported at the binding step, and a retry works', async (t) => {
  let fail = true;
  const r = rig(t, { writeFile: (file, data) => { if (fail && file.endsWith(`userData${path.sep}so101-pair.json`)) { fail = false; throw new Error('ENOSPC'); } atomicWrite(file, data); } });
  suspendedOld(r); await login(r, 'admin-new@example.test');
  const before = r.station.bytes();
  const failed = await run(r, quiet);
  assert.deepEqual([failed.outcome.state, failed.outcome.step, failed.outcome.code], ['failed', 'binding', 'switch_failed_rolled_back']);
  assert.deepEqual(r.station.bytes(), before);
  assert.ok(r.binding.current().profiles.length >= 1, 'a backup exists');
  const retry = await run(r, quiet);
  assert.equal(retry.outcome.state, 'success', JSON.stringify(retry.outcome));
});

test('success is never reported when the verification does not pass', async (t) => {
  const r = rig(t); suspendedOld(r); await login(r, 'admin-new@example.test');
  r.binding.acceptance = async () => ({ overall: 'FAIL', checks: [{ id: 'station_auth', state: 'FAIL' }] });
  const status = await run(r, quiet);
  assert.deepEqual([status.outcome.state, status.outcome.step, status.outcome.code], ['failed', 'verify', 'verification_failed']);
  assert.equal(status.outcome.summary, undefined);
  r.binding.acceptance = async () => ({ overall: 'BLOCKED', checks: [{ id: 'station_auth', state: 'BLOCKED' }] });
  assert.equal((await run(r, quiet)).outcome.code, 'verification_blocked');
});

test('cancel: refused when nothing runs; a request before the binding is replaced stops the run with the configuration untouched', async (t) => {
  const r = rig(t); suspendedOld(r); await login(r, 'admin-new@example.test');
  assert.deepEqual(r.auto.cancel(), { cancelled: false, reason: 'not_running' });
  r.auto.start({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW, ...quiet });
  assert.equal(r.auto.cancel().cancelled, true);
  const status = await finish(r.auto);
  assert.equal(status.outcome.state, 'cancelled');
  assert.equal(r.binding.current().binding.robotId, f.ROBOT_OLD);
});

test('diagnostics are read only and carry no key, token or password; the password is never kept or logged', async (t) => {
  const r = rig(t); suspendedOld(r); await login(r, 'admin-new@example.test');
  const status = await run(r, quiet);
  const d = await r.auto.diagnostics();
  const everything = JSON.stringify([status, d, r.logs, await r.auto.prepare()]);
  assert.doesNotMatch(everything, /PRIVATE KEY|privateKeyPem|fake-password|user:admin-new|access_token/);
  assert.deepEqual(Object.keys(d).sort(), ['apiEndpoint', 'binding', 'calibration', 'checks', 'edgeDeviceId', 'organizationId', 'physicalExecution', 'robotId', 'runtimePath', 'stop', 'usbSerial']);
  assert.equal(d.physicalExecution, 'disabled');
  assert.equal(d.stop, 'UNVERIFIED');
});

test('the orchestration has no motor, serial-port, shell or file-delete access', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'robot-setup-auto.js'), 'utf8');
  assert.doesNotMatch(source, /child_process|serialport|\bspawn\b|\bexec\(|rmSync|unlinkSync|revoke|moveTo|torque/);
});

test('one click repairs a station whose identity is bound to no Resource: same Resource, nothing suspended, no confirmation asked', async (t) => {
  const r = rig(t);
  r.backend.devices.get(f.DEVICE_OLD).robotId = null;                  // e.g. the identity the Simulation Edge uses
  r.backend.robots[f.ORG_OLD][0].usage = 'executing';                  // an approved program is waiting for this Resource
  await login(r, 'admin-both@example.test');
  r.auto.start({ organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD });
  const status = await finish(r.auto);
  assert.equal(status.outcome.state, 'success', JSON.stringify(status.outcome));
  assert.notEqual(status.outcome.summary.deviceId, f.DEVICE_OLD);
  assert.equal(status.outcome.summary.robotId, f.ROBOT_OLD);
  assert.equal(status.outcome.summary.physicalEnabled, false);
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'active');
  assert.deepEqual(await r.binding.reconcile({ operatorOrganizationId: f.ORG_OLD }), { ok: true, organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD });
});

// ---- Station reconfiguration: show the binding, unbind (suspend), resume, enrollment code, recovery ----------------------------------------------------
const bytesOf = (r) => ['execution.json', 'so101-pair.json'].map((n) => fs.readFileSync(path.join(r.station.configDir, n)).toString('base64'));

test('station(): shows the school, the robot and whether the server still accepts the binding; offline is "unverified", never "valid"', async (t) => {
  const r = rig(t);
  const valid = await r.auto.station();
  assert.equal(valid.state, 'valid');
  assert.equal(valid.robotId, f.ROBOT_OLD);
  assert.equal(valid.organizationId, f.ORG_OLD);
  assert.equal(valid.follower.present, true);
  assert.equal(JSON.stringify(valid).includes('privateKey'), false, 'no key material');
  r.backend.offline = true;
  assert.equal((await r.auto.station()).state, 'unverified');
  r.backend.offline = false;
  r.backend.devices.get(f.DEVICE_OLD).status = 'revoked';
  const invalid = await r.auto.station();
  assert.deepEqual([invalid.state, invalid.reason], ['invalid', 'edge_identity_rejected']);
});

test('unbind: needs a confirmation and a School Admin, suspends only this station\'s Edge Device and leaves configuration, calibration and every other device untouched; resume undoes it', async (t) => {
  const r = rig(t);
  const other = r.station.backend.addDevice({ organizationId: f.ORG_OLD, robotId: null, status: 'active', name: 'simulation-edge' });   // the Simulation Edge stand-in: bound to no robot
  const files = bytesOf(r), count = devices(r);
  await assert.rejects(r.auto.unbind({ confirm: true }), /setup_sign_in_required/);
  await login(r, 'admin-both@example.test');
  await assert.rejects(r.auto.unbind({}), /confirmation_required/);
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'active');
  const after = await r.auto.unbind({ confirm: true });
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'suspended', 'suspended, never revoked');
  assert.equal(after.state, 'invalid');
  assert.deepEqual(bytesOf(r), files, 'execution.json and so101-pair.json (calibration pin, limits) are byte identical');
  assert.equal(devices(r), count);
  assert.equal(r.backend.devices.get(other.id).status, 'active', 'another Edge identity is not touched');
  const back = await r.auto.resume({ confirm: true });
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'active');
  assert.equal(back.state, 'valid');
});

test('unbind is refused, with nothing changed, for an account that cannot manage devices and while a program waits for the robot', async (t) => {
  const r = rig(t);
  await login(r, 'teacher-new@example.test');
  await assert.rejects(r.auto.unbind({ confirm: true }), /device_permission_required|school_not_authorized/);
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'active');
  await r.api.logout(); await login(r, 'admin-both@example.test');
  r.backend.executions.push({ id: f.uuid(60), robotId: f.ROBOT_OLD, organizationId: f.ORG_OLD, state: 'APPROVED' });
  await assert.rejects(r.auto.unbind({ confirm: true }), /current_sessions_open/);
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'active', 'work in flight is never cancelled or cut off');
});

test('Change robot made on the Web (old Edge Device withdrawn): a School Admin configures the station for the new robot in one run, with no code typed', async (t) => {
  const r = rig(t);
  r.backend.devices.get(f.DEVICE_OLD).status = 'revoked';
  await login(r, 'admin-new@example.test');
  assert.equal((await r.auto.station()).state, 'invalid');
  const files = bytesOf(r);
  const done = await run(r, quiet);
  assert.equal(done.outcome.state, 'success', JSON.stringify(done.outcome));
  assert.equal(r.binding.current().binding.robotId, f.ROBOT_NEW);
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'revoked', 'the withdrawn device is never touched or resumed');
  assert.notDeepEqual(bytesOf(r), files, 'binding replaced');
  assert.equal(r.binding.current().calibration.ok, true, 'calibration pin intact');
  assert.equal((await r.auto.station()).state, 'valid');
});

test('enrollment code from the Web: an account that cannot register devices finishes the setup with the code; a bad or foreign code changes nothing', async (t) => {
  const r = rig(t); suspendedOld(r);
  await login(r, 'admin-new@example.test');
  const made = await r.api.registerDevice(f.ORG_NEW, { name: 'Change robot', robotId: f.ROBOT_NEW });
  await r.api.logout(); await login(r, 'teacher-new@example.test');
  const noCode = await run(r, quiet);
  assert.deepEqual([noCode.outcome.step, noCode.outcome.code], ['identity', 'enrollment_code_required']);
  assert.throws(() => r.auto.start({ organizationId: f.ORG_NEW, robotId: f.ROBOT_NEW, enrollmentCode: 'short' }), /enrollment_code_invalid/);
  const before = bytesOf(r);
  await r.api.logout(); await login(r, 'admin-new@example.test');
  const foreign = await r.api.registerDevice(f.ORG_NEW, { name: 'Other robot', robotId: ROBOT_B });
  await r.api.logout(); await login(r, 'teacher-new@example.test');
  {
    const wrong = await run(r, { ...quiet, enrollmentCode: foreign.enrollmentCode });
    assert.deepEqual([wrong.outcome.step, wrong.outcome.code], ['identity', 'edge_identity_wrong_resource']);
    assert.deepEqual(bytesOf(r), before, 'a code of another robot changes nothing');
    assert.deepEqual(r.binding.identities(), [], 'and leaves no key behind');
  }
  const ok = await run(r, { ...quiet, enrollmentCode: made.enrollmentCode });
  assert.equal(ok.outcome.state, 'success', JSON.stringify(ok.outcome));
  assert.equal(r.binding.current().binding.robotId, f.ROBOT_NEW);
  const used = await run(r, { ...quiet, robotId: f.ROBOT_NEW, enrollmentCode: made.enrollmentCode });
  assert.equal(used.outcome.state, 'success', 'running again with the already-used code reuses the identity and does not enrol twice');
});

test('a failed apply after a withdrawn device is retried safely: the station is rolled back, then the retry succeeds', async (t) => {
  let fail = true;
  const r = rig(t, { writeFile: (file, data) => { if (fail && path.basename(file) === 'so101-pair.json' && !file.includes('profiles')) { fail = false; throw new Error('disk_full'); } return atomicWrite(file, data); } });
  r.backend.devices.get(f.DEVICE_OLD).status = 'revoked';
  await login(r, 'admin-new@example.test');
  const files = bytesOf(r);
  const first = await run(r, quiet);
  assert.equal(first.outcome.state, 'failed');
  assert.deepEqual(bytesOf(r), files, 'rolled back byte for byte');
  assert.equal((await run(r, quiet)).outcome.state, 'success');
});

test('re-enrolment of the SAME robot after its Edge Device was withdrawn: the new identity replaces it, calibration and every other file of the pair stay', async (t) => {
  const r = rig(t);
  const robotId = r.binding.current().binding.robotId, organizationId = r.binding.current().binding.organizationId;
  r.backend.devices.get(f.DEVICE_OLD).status = 'revoked';
  await login(r, 'admin-both@example.test');
  const made = await r.api.registerDevice(organizationId, { name: 'Re-enrol', robotId });
  const pinned = () => { const c = r.binding.current().calibration; return [c.ok, c.sha256 || null]; };
  const before = pinned();
  r.auto.start({ organizationId, robotId, enrollmentCode: made.enrollmentCode });
  const done = await finish(r.auto);
  assert.equal(done.outcome.state, 'success', JSON.stringify(done.outcome));
  const now = r.binding.current().binding;
  assert.deepEqual([now.robotId, now.organizationId, now.deviceId === f.DEVICE_OLD], [robotId, organizationId, false]);
  assert.deepEqual(pinned(), before);
  assert.equal(r.backend.devices.get(f.DEVICE_OLD).status, 'revoked');
  assert.equal((await r.auto.station()).state, 'valid');
  assert.equal((await r.auto.prepare()).resources.find((x) => x.robotId === robotId).registered, true);
});

test('the new station operations have no motor, serial-port, shell or file-delete access', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'robot-setup-auto.js'), 'utf8');
  assert.match(source, /async unbind/);
  assert.doesNotMatch(source, /child_process|serialport|\bspawn\b|\bexec\(|rmSync|unlinkSync|revoke|moveTo|torque/);
});

test('hand-over from machine A to machine B: A is unbound, the Web withdraws the old device, B (a fresh machine) takes the robot in one run; A can no longer use it', async (t) => {
  // A: configured for the old robot, suspended by the unbind
  const a = rig(t);
  await login(a, 'admin-both@example.test');
  const afterUnbind = await a.auto.unbind({ confirm: true });
  assert.equal(a.backend.devices.get(f.DEVICE_OLD).status, 'suspended');
  assert.equal(afterUnbind.state, 'invalid');                           // A no longer holds a usable binding
  const aBytes = a.station.bytes();
  // Web: the School Admin withdraws the device (what Change robot does) - the robot is now free
  a.backend.devices.get(f.DEVICE_OLD).status = 'revoked';
  // B: a different computer with its own Follower and calibration, sharing the same school backend, with no device of its own yet
  const aDevice = { ...a.backend.devices.get(f.DEVICE_OLD) };
  const b = rig(t, { shared: a.station.backend });
  a.backend.devices.set(f.DEVICE_OLD, aDevice);                         // building B's fixture re-added the old id; A's record is the withdrawn one
  const exec = JSON.parse(fs.readFileSync(path.join(b.station.configDir, 'execution.json'), 'utf8'));
  delete exec.identity; fs.writeFileSync(path.join(b.station.configDir, 'execution.json'), JSON.stringify(exec));
  const com = JSON.parse(fs.readFileSync(b.station.commissioning, 'utf8')); com.robotId = f.uuid(77); fs.writeFileSync(b.station.commissioning, JSON.stringify(com));   // B served some other robot before
  await login(b, 'admin-both@example.test');
  const status = await run(b, { organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD, ...quiet });
  assert.equal(status.outcome?.state, 'success', JSON.stringify(status.outcome));
  const now = await b.auto.station();
  assert.equal(now.state, 'valid'); assert.equal(now.robotId, f.ROBOT_OLD); assert.equal(now.organizationId, f.ORG_OLD);
  assert.equal(now.schoolName, 'Trường Cũ'); assert.equal(now.robotName, 'SO101 Old');   // names come from the school, not guessed
  // A is untouched on disk and its (withdrawn) device stays withdrawn; the school sees exactly one active device for the robot
  assert.deepEqual(a.station.bytes(), aBytes);
  assert.equal(a.backend.devices.get(f.DEVICE_OLD).status, 'revoked');
  const active = [...a.backend.devices.values()].filter((d) => d.robotId === f.ROBOT_OLD && d.status === 'active');
  assert.equal(active.length, 1);
  assert.equal((await a.auto.station()).state, 'invalid');
});


test('B takes the robot while A is only suspended: allowed by the backend, so both devices exist - A must be withdrawn on the Web (Change robot / revoke) to be final', async (t) => {
  const a = rig(t);
  await login(a, 'admin-both@example.test');
  await a.auto.unbind({ confirm: true });
  const aDevice = { ...a.backend.devices.get(f.DEVICE_OLD) };
  const b = rig(t, { shared: a.station.backend });
  a.backend.devices.set(f.DEVICE_OLD, aDevice);
  const exec = JSON.parse(fs.readFileSync(path.join(b.station.configDir, 'execution.json'), 'utf8'));
  delete exec.identity; fs.writeFileSync(path.join(b.station.configDir, 'execution.json'), JSON.stringify(exec));
  const com = JSON.parse(fs.readFileSync(b.station.commissioning, 'utf8')); com.robotId = f.uuid(77); fs.writeFileSync(b.station.commissioning, JSON.stringify(com));   // B served some other robot before
  await login(b, 'admin-both@example.test');
  const status = await run(b, { organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD, ...quiet });
  assert.equal(status.outcome?.state, 'success', JSON.stringify(status.outcome));
  const states = [...a.backend.devices.values()].filter((d) => d.robotId === f.ROBOT_OLD).map((d) => d.status).sort();
  assert.deepEqual(states, ['active', 'suspended']);                    // A is resumable until the Web withdraws it
});
