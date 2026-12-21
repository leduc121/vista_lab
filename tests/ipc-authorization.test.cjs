'use strict';
// DSK-1: an inventory of EVERY Electron IPC channel, and proof that the ones that can connect, arm, move, start a program or reconfigure the robot need a
// CURRENTLY verified Operator at the handler (not only a hidden button), while every stop path stays open. No Electron, no serial port, no robot: the real
// handler source of main.js is executed against a real OperatorAuth and a fake Education API.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { OperatorAuth } = require('../operator-auth');
const { ProgramExecution } = require('../program-execution');
const { HardwareArbiter, OWNERS } = require('../lelab-policy');
const { StationApi } = require('../station-api');

const ROOT = path.join(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const SETUP = fs.readFileSync(path.join(ROOT, 'robot-setup.js'), 'utf8');
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const cfg = { supabaseUrl: 'https://auth.example.test', supabaseAnonKey: 'anon', educationApi: 'https://api.example.test/api/v1' };

// ---- the classification: a NEW channel fails this test until somebody decides which class it belongs to ------------------------------------------------
const OPERATOR = ['edge:connect', 'edge:calibration-start', 'edge:calibration-complete-step', 'edge:physical-arm', 'edge:safety-reset', 'edge:teleop-configure', 'edge:teleop-enable',
  'edge:teleop-deadman', 'edge:teleop-step', 'edge:teleop-reset', 'lelab:start', 'lelab:prewarm', 'lelab:arm', 'lelab:show', 'program:list', 'program:preflight', 'program:start', 'program:rerun', 'program:readiness-check', 'program:source', 'program:history', 'program:session', 'operator:models', 'vla:status', 'vla:import', 'vla:run', 'vla:cancel', 'ai:status', 'ai:offsets-get', 'ai:offsets-save', 'ai:detect', 'ai:models', 'ai:model-download', 'ai:model-download-cancel', 'ai:model-verify', 'ai:detect-stop', 'ai:verify', 'ai:plan', 'ai:cancel', 'ai:pose', 'ai:calibration-begin', 'ai:calibration-point', 'ai:calibration-undo', 'ai:calibration-reset', 'ai:calibration-save', 'ai:start',
  'iot:runtime-connect', 'runtime:select-python', 'runtime:select-source', 'runtime:profile', 'iot:select-file', 'onboarding:save-devices', 'onboarding:import-calibration', 'onboarding:finalize'];
// SEC-1 (F-D): the five edge stop/disconnect channels need NO session at all (before, they asked for a Student/local session, so an Operator-only station could not call them).
const OPERATOR_STOPS = ['edge:disconnect', 'edge:calibration-stop', 'edge:teleop-disable', 'edge:teleop-estop', 'edge:teleop-disconnect'];
const EMERGENCY_OPEN = ['edge:safety-estop', 'edge:physical-disarm', 'lelab:disarm', 'lelab:stop', 'lelab:hide', 'program:stop', 'ai:stop', 'operator:logout', ...OPERATOR_STOPS];
const STOP_LOCAL_SESSION = ['iot:runtime-disconnect'];   // MQTT only, not a robot stop: unchanged
const OPERATOR_SESSION_CHECK = ['lelab:bounds', 'operator:login', 'operator:restore'];   // own check inside the handler
// Reading, simulation-only (MuJoCo / fake:// ports), Student LMS, local data, provisioning. None of them reaches a motor; see HARDWARE_CALLS below.
const NO_MOTOR = ['app:quit', 'cfg:get', 'cfg:set', 'edge:status', 'edge:diagnostics', 'edge:ports', 'edge:joint-state', 'edge:calibration-status', 'edge:calibration-profiles', 'edge:teleop-status',
  'edge:safety-status', 'edge:physical-status', 'edge:simulate', 'edge:cartesian-move', 'edge:cancel-simulation', 'edge:pause-simulation', 'edge:resume-simulation', 'simulation:select-model',
  'policy:list', 'policy:inspect', 'policy:import', 'policy:load', 'policy:unload', 'policy:stop', 'policy:run', 'operator:models', 'program:history', 'recording:list', 'recording:get', 'recording:start', 'recording:stop',
  'recording:cancel', 'recording:upload', 'onboarding:status', 'lelab:status', 'operator:status', 'program:status', 'program:recording', 'ai:run-status', 'ai:rollout-frames', 'program:telemetry', 'program:readiness', 'provisioning:status',
  'provisioning:create-key', 'provisioning:enroll', 'provisioning:refresh', 'iot:status', 'evidence:open', 'session:restore', 'api', 'draft:load', 'draft:save', 'asset:twin-urdf', 'asset:twin-mesh', 'setup:resume-session', 'setup:open-dashboard'];
// Robot Setup (robot-setup.js) has its OWN server-verified account (StationApi: staff role + robot.control in an active membership); tested below.
const SETUP_ACCOUNT = ['setup:status', 'setup:login', 'setup:logout', 'setup:resources', 'setup:enroll', 'setup:acceptance', 'setup:check-sessions', 'setup:suspend-current', 'setup:resume-current',
  'setup:preflight', 'setup:apply', 'setup:restore', 'setup:enable-physical', 'setup:worker-start', 'setup:worker-stop', 'setup:auto-prepare', 'setup:auto-start', 'setup:auto-status', 'setup:auto-cancel', 'setup:auto-diagnostics', 'setup:auto-station', 'setup:auto-unbind', 'setup:auto-resume'];
// Calls that arm, connect, move or start something that can move. Outside OPERATOR they must not appear in any handler.
const HARDWARE_CALLS = [/request\('(connect|physical_arm|calibration_start|calibration_complete_step|safety_reset|teleop_configure|teleop_enable|teleop_deadman|teleop_step|teleop_reset|mqtt_connect)'/,
  /programs\??\.(start|preflight)\(/, /aiTask\.(start|readPose|addCalibrationPoint)\(/, /robotStation\.(start|armHardware)\(/, /\.armHardware\(/];

function registrations(source, fn) {
  const found = new Map(); const re = new RegExp(`\\b${fn}\\('([^']+)'`, 'g'); let m;
  while ((m = re.exec(source))) {
    const i = m.index; const eol = source.indexOf('\n', i); const first = source.slice(i, eol);
    found.set(m[1], /\{$/.test(first) ? source.slice(i, source.indexOf('\n  });', i) + 6) : first);
  }
  return found;
}
const handlers = registrations(MAIN, 'registerHandle');
const GATE = /await\s+(requireOperator\(\)|operatorAuth\.assertAuthorized\(\))/;

test('every IPC channel of main.js and robot-setup.js is classified (a new channel must be decided on)', () => {
  const known = new Set([...OPERATOR, ...EMERGENCY_OPEN, ...STOP_LOCAL_SESSION, ...OPERATOR_SESSION_CHECK, ...NO_MOTOR]);
  const unclassified = [...handlers.keys()].filter((ch) => !known.has(ch));
  assert.deepEqual(unclassified, [], 'unclassified main.js channels');
  const missing = [...known].filter((ch) => !handlers.has(ch));
  assert.deepEqual(missing, [], 'classified but no longer registered (stale table)');
  const setup = registrations(SETUP, 'register');
  assert.deepEqual([...setup.keys()].filter((ch) => !SETUP_ACCOUNT.includes(ch)), [], 'unclassified robot-setup channels');
  assert.deepEqual(SETUP_ACCOUNT.filter((ch) => !setup.has(ch)), []);
});

test('every OPERATOR channel verifies the Operator BEFORE anything else happens in the handler', () => {
  for (const ch of OPERATOR) {
    const body = handlers.get(ch); assert.ok(body, ch);
    const gate = body.search(GATE); assert.ok(gate > 0, `${ch} has no Operator gate`);
    // nothing with an effect precedes the gate: no other call, dialog or write between "registerHandle(" and the gate
    const before = body.slice(0, gate).replace(/^registerHandle\('[^']+',\s*(async\s*)?\([^)]*\)\s*=>\s*\{?/, '');
    assert.doesNotMatch(before, /\b(edgeSupervisor|robotStation|programs|dialog|fs\.|onboarding\.|config\.|iotOptIn)\b/, `${ch}: effect before the gate`);
  }
});

test('stop and disarm paths are not Operator-gated and never ask for a sign-in first', () => {
  for (const ch of [...EMERGENCY_OPEN, ...STOP_LOCAL_SESSION]) {
    const body = handlers.get(ch); assert.ok(body, ch);
    assert.doesNotMatch(body, GATE, `${ch} must stay available without an Operator`);
    assert.doesNotMatch(body, /isAuthorized\(\)/, `${ch}`);
  }
  for (const ch of ['edge:safety-estop', 'edge:physical-disarm', 'lelab:disarm', 'lelab:stop', 'lelab:hide', 'program:stop', 'operator:logout', ...OPERATOR_STOPS]) assert.doesNotMatch(handlers.get(ch), /requireLocalSession\(\)/, `${ch}: not even a local session is needed`);
});

test('outside the OPERATOR channels no handler can connect, arm, move or start a program', () => {
  for (const [ch, body] of handlers) {
    if (OPERATOR.includes(ch) || ch === 'operator:login') continue;   // operator:login starts LeLab's service (no port, no motor permission) only AFTER the Operator was verified
    for (const pattern of HARDWARE_CALLS) assert.doesNotMatch(body, pattern, `${ch} reaches hardware without the Operator gate`);
  }
});

test('Robot Setup channels never arm or move anything; the ones that change the station need the Setup account (staff role + robot.control, server-verified)', () => {
  const setup = registrations(SETUP, 'register');
  for (const [ch, body] of setup) for (const pattern of HARDWARE_CALLS) assert.doesNotMatch(body, pattern, ch);
  const station = fs.readFileSync(path.join(ROOT, 'station-binding.js'), 'utf8');
  assert.match(station, /enablePhysical[\s\S]{0,400}this\.api\.requireSchool\(now\.organizationId\)/, 'enable-physical needs the Setup account of the bound school');
  assert.match(SETUP, /setup_sign_in_required/);
});

// ---- behaviour: real handler source, real OperatorAuth, fake API --------------------------------------------------------------------------------------
const member = (roleCode, codes = ['robot.control'], status = 'active', org = ORG) => ({ memberships: [{ membershipId: 'm', organizationId: org, roleCode, status, permissionCodes: codes }] });
function station({ localSession = true, perms, mock = false, expiresIn = 3600, now = () => Date.now(), api = 'up', record = false } = {}) {
  const state = { perms, api, calls: [], token: 'jwt' };
  const fetchImpl = async (url, init = {}) => {
    const res = (status, b) => ({ ok: status < 300, status, json: async () => b });
    if (url.includes('grant_type=password')) return res(200, { access_token: state.token, expires_in: expiresIn });
    if (url.endsWith('/me/permissions')) { if (state.api === 'down') throw new Error('offline'); return init.headers.Authorization === `Bearer ${state.token}` ? res(200, state.perms) : res(401, {}); }
    throw new Error(`unexpected ${url}`);
  };
  const operatorAuth = new OperatorAuth({ getConfig: () => cfg, getOrganizationId: () => ORG, fetchImpl, recheckMs: 1000, now });
  const reached = [];
  const trap = (name) => new Proxy({}, { get: (_t, prop) => (...args) => { reached.push(`${name}.${String(prop)}`); throw new Error(`REACHED:${name}.${String(prop)}`); } });
  const scope = { registerHandle: (channel, fn) => scope.map.set(channel, fn), map: new Map(), operatorAuth, config: { mock }, reached,
    client: { getSession: () => (localSession ? { user: { id: 'student' } } : null) },
    robotStation: Object.assign(trap('robotStation'), { assertEdgeMayUseHardware() {} }), edgeSupervisor: record ? { request: async (method, params) => { state.calls.push({ method, params }); return { ok: true }; } } : trap('edgeSupervisor'), programs: trap('programs'),
    dialog: trap('dialog'), onboarding: trap('onboarding'), fs: trap('fs'), calls: state.calls };
  const defs = (name) => { const i = MAIN.indexOf(`const ${name} =`); assert.ok(i > 0, name); const first = MAIN.indexOf('\n', i); return /\{$/.test(MAIN.slice(i, first)) ? MAIN.slice(i, MAIN.indexOf('\n  };', i) + 5) : MAIN.slice(i, first); };
  const names = Object.keys(scope);
  const body = [defs('requireLocalSession'), defs('requireOperator'), ...OPERATOR.filter((c) => !['lelab:show'].includes(c)).map((c) => handlers.get(c)), ...OPERATOR_STOPS.map((c) => handlers.get(c))].join('\n');
  // The handlers close over names that only exist inside Electron's ready callback; anything not injected is a ReferenceError, which also proves the gate came first.
  new Function(...names, body)(...names.map((n) => scope[n]));
  return { map: scope.map, operatorAuth, state, reached };
}
const ARGS = { 'edge:connect': [{ port: '/dev/fake', deviceId: 'f1', slot: 'follower-a', role: 'follower', confirmed: true }], 'edge:physical-arm': [30, true], 'edge:safety-reset': [true],
  'edge:teleop-configure': ['pair-a', true], 'edge:teleop-enable': ['pair-a', true], 'edge:teleop-deadman': ['pair-a', true, true], 'edge:teleop-step': [{ pairId: 'pair-a' }], 'edge:teleop-reset': ['pair-a', true],
  'edge:calibration-start': [{ role: 'follower', slot: 'follower-a', port: '/dev/fake', confirmed: true }], 'program:start': ['id', true], 'program:rerun': ['id', true], 'program:readiness-check': [true], 'program:source': ['id'], 'lelab:arm': [true], 'lelab:start': [true], 'iot:runtime-connect': [{ confirmed: true }], 'iot:select-file': ['ca'], 'onboarding:finalize': [{ confirmed: true }] };
const invoke = (s, ch) => s.map.get(ch)(...(ARGS[ch] || []));
const TESTED = OPERATOR.filter((c) => !['lelab:show'].includes(c));

test('Student session, Demo mode, nobody signed in, a Student who tries Operator login: every OPERATOR channel is refused and nothing behind the gate runs', async () => {
  for (const variant of [{ localSession: true }, { localSession: false, mock: true }, { localSession: false }]) {
    const s = station({ ...variant, perms: member('student') });
    for (const ch of TESTED) await assert.rejects(invoke(s, ch), /operator_required/, `${ch} ${JSON.stringify(variant)}`);
    assert.deepEqual(s.reached, [], 'a refused call must not reach the edge, the station, the dialogs or the files');
  }
  const s = station({ perms: member('student') });
  await assert.rejects(s.operatorAuth.login({ email: 'kid@school.test', password: 'pw' }), /operator_access_denied/);
  for (const ch of TESTED) await assert.rejects(invoke(s, ch), /operator_required/, ch);
});

test('the Operator of ANOTHER school, a role that is not staff, a missing permission and an inactive membership are refused', async () => {
  for (const perms of [member('instructor', ['robot.control'], 'active', OTHER_ORG), member('student'), member('instructor', ['robot.manage']), member('instructor', ['robot.control'], 'suspended')]) {
    const s = station({ perms });
    await assert.rejects(s.operatorAuth.login({ email: 'x@school.test', password: 'pw' }), /operator_access_denied/);
    for (const ch of TESTED) await assert.rejects(invoke(s, ch), /operator_required/, `${ch} ${JSON.stringify(perms.memberships[0])}`);
    assert.deepEqual(s.reached, []);
  }
});

test('an authorised Instructor passes the gate on every OPERATOR channel (the call then proceeds to the fake edge / station and stops there)', async () => {
  const s = station({ localSession: false, perms: member('instructor') });
  await s.operatorAuth.login({ email: 'teacher@school.test', password: 'pw' });
  for (const ch of TESTED) {
    await assert.rejects(invoke(s, ch), (error) => !/operator_required/.test(String(error.message)), `${ch} was refused for a valid Operator`);
  }
  assert.ok(s.reached.length > 0, 'the calls proceeded past the gate');
});

test('revoked permission, expired token, unreachable API and logout each end the authority at the very next call (fail closed)', async () => {
  // revoked membership
  let s = station({ perms: member('instructor') }); await s.operatorAuth.login({ email: 'a@s.test', password: 'pw' });
  s.state.perms = member('instructor', []);
  await assert.rejects(invoke(s, 'edge:physical-arm'), /operator_required/);
  // API unreachable
  s = station({ perms: member('instructor') }); await s.operatorAuth.login({ email: 'a@s.test', password: 'pw' });
  s.state.api = 'down';
  await assert.rejects(invoke(s, 'program:start'), /operator_required/);
  // token expiry (clock moves past it; no refresh token is given)
  let clock = 1_000_000; s = station({ perms: member('instructor'), expiresIn: 60, now: () => clock }); await s.operatorAuth.login({ email: 'a@s.test', password: 'pw' });
  clock += 61_000;
  await assert.rejects(invoke(s, 'lelab:arm'), /operator_required/);
  // logout
  s = station({ perms: member('instructor') }); await s.operatorAuth.login({ email: 'a@s.test', password: 'pw' });
  s.operatorAuth.logout();
  await assert.rejects(invoke(s, 'edge:connect'), /operator_required/);
  assert.deepEqual(s.reached, []);
});

test('account switching refuses Student operator login; the Student API IPC cannot create a Student session', async () => {
  const s = station({ perms: member('instructor') });
  await s.operatorAuth.login({ email: 'teacher@school.test', password: 'pw' });
  assert.equal(s.operatorAuth.isAuthorized(), true);
  s.state.perms = member('student');                                                   // the next account that signs in is a Student
  await assert.rejects(s.operatorAuth.login({ email: 'kid@school.test', password: 'pw' }), /operator_access_denied/);
  assert.equal(s.operatorAuth.isAuthorized(), false, 'the previous Operator authority must not survive the switch');
  await assert.rejects(invoke(s, 'edge:physical-arm'), /operator_required/);
  const api = MAIN.slice(MAIN.indexOf("registerHandle('api'"), MAIN.indexOf("registerHandle('draft:load'"));
  assert.match(api, /registerHandle\('api', async \(method\) => \(\{ ok: false, error: allowed\.has\(method\) \? 'Student learning workflows are not available in Operator Desktop\.'/);
  assert.match(MAIN, /registerHandle\('session:restore', async \(\) => \{ clearPersistedSession\(\); activeDraftOwner = null; return \{ user: null/);
  assert.match(MAIN, /registerHandle\('operator:login'[\s\S]{0,260}client\.logout\?\.\(\)/, 'an Operator sign-in ends the Student session');
});

test('the vista-lab:// deep link can only name an assignment: it reaches no hardware, program or Operator code', () => {
  const link = fs.readFileSync(path.join(ROOT, 'assignment-deep-link.js'), 'utf8');
  assert.doesNotMatch(link, /operator|edge|lelab|program|robotStation|physical|serial/i);
  const section = (name) => { const i = MAIN.indexOf(name); assert.ok(i > 0, name); return MAIN.slice(i, MAIN.indexOf('\n});', i) + 5); };
  for (const name of ["app.on('second-instance'", "app.on('open-url'"]) assert.doesNotMatch(section(name), /operatorAuth|edgeSupervisor|robotStation|programs|requireOperator/, name);
});

// ---- Robot Setup account ------------------------------------------------------------------------------------------------------------------------------
test('the Setup account: students, other roles and staff without robot.control are refused; a staff member with robot.control is accepted; logout clears it', async () => {
  const run = async (perms) => {
    const fetchImpl = async (url) => ({ ok: true, status: 200, json: async () => (url.includes('grant_type=password') ? { access_token: 't', expires_in: 3600 } : perms) });
    return new StationApi({ getConfig: () => ({ ...cfg }), fetchImpl });
  };
  for (const perms of [member('student'), member('instructor', ['robot.manage']), member('instructor', ['robot.control'], 'inactive')]) {
    await assert.rejects((await run(perms)).login({ email: 'a@s.test', password: 'pw' }), /setup_access_denied/);
  }
  const api = await run(member('instructor'));
  assert.equal((await api.login({ email: 'a@s.test', password: 'pw' })).signedIn, true);
  assert.equal(api.logout().signedIn, false);
  assert.throws(() => api.requireSchool(ORG), /setup_sign_in_required/);
});

// ---- Approved program execution (mock: no process, no port) ------------------------------------------------------------------------------------------
const ID = 'abcdef12-0000-4000-8000-000000000000'; const ID2 = 'abcdef12-0000-4000-8000-000000000001';
function rig({ lists, allows } = {}) {
  const arbiter = new HardwareArbiter(), spawned = []; let n = 0;
  const spawn = (cmd, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.written = [];
    child.stdin = { write: (t) => child.written.push(t), end: () => {} }; child.args = args; spawned.push(child);
    child.say = (o) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(o)}\n`));
    if (args.includes('--list')) { const executions = lists[Math.min(n++, lists.length - 1)]; setImmediate(() => { child.say({ type: 'list', executions }); child.emit('exit', 0); }); }
    return child;
  };
  return { arbiter, spawned, run: new ProgramExecution({ python: 'py', agentDir: '/agent', identity: '/id.json', arbiter, spawn, ...(allows ? { allows } : {}) }) };
}
const item = (id, extra = {}) => ({ id, robotId: 'robot-1', planSha256: `sha-${id}`, steps: [{ op: 'home' }], valid: true, physical: false, ...extra });

test('program execution: an approval that is no longer listed (expired or revoked on the server) cannot be started', async () => {
  const { run, spawned } = rig({ lists: [[item(ID)], []] });
  await run.list(); await run.list();                                             // the Edge no longer reports it
  assert.throws(() => run.start(ID), /program_not_listed/);
  assert.equal(spawned.filter((c) => c.args.includes('--run')).length, 0);
});

test('program execution: no double start, and a finished program cannot be started again from the old listing', async () => {
  const { run, spawned, arbiter } = rig({ lists: [[item(ID)]] });
  await run.list(); run.start(ID);
  assert.throws(() => run.start(ID), /program_already_running/);
  const child = spawned.at(-1); child.say({ type: 'result', state: 'COMPLETED', engine: 'fake-follower', physical: false }); child.emit('exit', 0);
  assert.equal(arbiter.owner, OWNERS.NONE);
  assert.throws(() => run.start(ID), /program_not_listed/);
  assert.equal(spawned.filter((c) => c.args.includes('--run')).length, 1, 'only one process was ever started');
});

test('program execution: two approvals for the same robot never run at once; the second waits for the first', async () => {
  const { run, arbiter } = rig({ lists: [[item(ID), item(ID2)]] });
  await run.list(); run.start(ID);
  assert.throws(() => run.start(ID2), /program_already_running/);
  assert.equal(arbiter.owner, OWNERS.APPROVED_PROGRAM);
});

test('program execution: an approval for another Robot Resource than the one this station serves is listed as unusable and refused', async () => {
  const { run } = rig({ lists: [[item(ID, { robotId: 'other-robot' })]], allows: (robotId) => robotId === 'robot-1' });
  const shown = await run.list();
  assert.equal(shown[0].valid, false); assert.equal(shown[0].otherResource, true);
  assert.throws(() => run.start(ID), /resource_not_bound|program_not_listed/);
});

test('program execution: the Desktop never changes the plan or its hash; it starts exactly the id it listed and passes nothing else to the Edge', async () => {
  const { run, spawned } = rig({ lists: [[item(ID, { steps: [{ op: 'move_joint', joint: 'shoulder_pan', angle_deg: 30, duration_s: 2 }] })]] });
  const shown = await run.list();
  assert.equal(shown[0].planSha256, `sha-${ID}`); assert.deepEqual(shown[0].steps, [{ op: 'move_joint', joint: 'shoulder_pan', angle_deg: 30, duration_s: 2 }]);
  run.start(ID);
  assert.equal(run.status().program.planSha256, `sha-${ID}`);
  const args = spawned.at(-1).args; assert.deepEqual(args.slice(args.indexOf('--run')), ['--run', ID], 'only the execution id is handed over; the Edge re-fetches and re-verifies the plan against its hash');
});

test('program execution: a plan the Edge marked invalid (hash mismatch / refused) is never started', async () => {
  const { run } = rig({ lists: [[item(ID, { valid: false })]] });
  await run.list();
  assert.throws(() => run.start(ID), /program_not_listed/);
});

test('program execution: a physical run needs a fresh pose preflight, the commissioning file and the separate confirmation', async () => {
  const arbiter = new HardwareArbiter(); let clock = 0; const spawned = [];
  const spawn = (cmd, args) => { const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { write() {}, end() {} }; child.args = args; spawned.push(child);
    child.say = (o) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(o)}\n`));
    if (args.includes('--list')) setImmediate(() => { child.say({ type: 'list', executions: [item(ID, { physical: true })] }); child.emit('exit', 0); });
    if (args.includes('--preflight')) setImmediate(() => { child.say({ type: 'preflight', ok: true }); child.emit('exit', 0); });
    return child; };
  const run = new ProgramExecution({ python: 'py', agentDir: '/agent', identity: '/id.json', commissioning: '/c.json', arbiter, spawn, now: () => clock });
  await run.list();
  assert.throws(() => run.start(ID, { supported: true }), /preflight_required/);
  await run.preflight(); clock += 61_000;
  assert.throws(() => run.start(ID, { supported: true }), /preflight_required/, 'an old preflight is not enough');
  await run.preflight();
  assert.throws(() => run.start(ID), /support_not_confirmed/);
  run.start(ID, { supported: true });
  assert.ok(spawned.at(-1).args.includes('--confirm-physical'));
});

// ---- SEC-1 / F-D: the stop channels are callable by an Operator-only station, with no session, with an expired token, with the API down -------------------------
const STOP_ARGS = { 'edge:disconnect': [{ slot: 'follower-a' }], 'edge:calibration-stop': [], 'edge:teleop-disable': ['pair-a'], 'edge:teleop-estop': ['pair-a'], 'edge:teleop-disconnect': ['pair-a'] };
const STOP_METHODS = { 'edge:disconnect': 'disconnect', 'edge:calibration-stop': 'calibration_stop', 'edge:teleop-disable': 'teleop_disable', 'edge:teleop-estop': 'teleop_estop', 'edge:teleop-disconnect': 'teleop_disconnect' };

test('F-D: every edge stop/disconnect channel works with no session at all, for an Operator-only station, after the Operator token expired, with the API down and after revocation', async () => {
  const scenarios = [
    ['nobody signed in', () => station({ localSession: false, perms: member('student'), record: true })],
    ['Demo mode', () => station({ localSession: false, mock: true, perms: member('student'), record: true })],
    ['Student session only', () => station({ localSession: true, perms: member('student'), record: true })],
    ['Operator only (no Student/local session)', async () => { const s = station({ localSession: false, perms: member('instructor'), record: true }); await s.operatorAuth.login({ email: 'o@s.test', password: 'pw' }); return s; }],
    ['Operator whose token expired', async () => { let clock = 1_000_000; const s = station({ localSession: false, perms: member('instructor'), expiresIn: 60, now: () => clock, record: true }); await s.operatorAuth.login({ email: 'o@s.test', password: 'pw' }); clock += 61_000; return s; }],
    ['Operator, API unreachable', async () => { const s = station({ localSession: false, perms: member('instructor'), record: true }); await s.operatorAuth.login({ email: 'o@s.test', password: 'pw' }); s.state.api = 'down'; return s; }],
    ['Operator revoked', async () => { const s = station({ localSession: false, perms: member('instructor'), record: true }); await s.operatorAuth.login({ email: 'o@s.test', password: 'pw' }); s.state.perms = member('instructor', []); return s; }],
  ];
  for (const [label, make] of scenarios) {
    const s = await make();
    for (const ch of OPERATOR_STOPS) {
      s.state.calls.length = 0;
      await assert.doesNotReject(s.map.get(ch)(...STOP_ARGS[ch]), `${ch} blocked: ${label}`);
      // exactly one call to the edge, and it is the stop/disconnect method itself: nothing that connects, arms, starts or moves rides along
      assert.deepEqual(s.state.calls.map((c) => c.method), [STOP_METHODS[ch]], `${ch}: ${label}`);
    }
    // the same station still cannot connect / arm / start: opening the stops did not open anything else
    if (label !== 'Operator only (no Student/local session)') for (const ch of ['edge:connect', 'edge:physical-arm', 'program:start', 'lelab:arm']) await assert.rejects(s.map.get(ch)(...(ARGS[ch] || [])), /operator_required|not defined|ReferenceError/, `${ch}: ${label}`);
  }
});

test('F-D: the stop channels carry no gate in the source and call only the stop/disconnect method', () => {
  for (const ch of OPERATOR_STOPS) {
    const body = handlers.get(ch);
    assert.doesNotMatch(body, /requireLocalSession|requireOperator|assertAuthorized|isAuthorized|client\.getSession/, ch);
    const calls = [...body.matchAll(/request\('([a-z_]+)'/g)].map((m) => m[1]);
    assert.deepEqual(calls, [STOP_METHODS[ch]], `${ch} may only request its own stop method`);
  }
});
