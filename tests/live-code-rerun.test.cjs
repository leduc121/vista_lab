'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StationReadiness, stationFingerprint } = require('../station-readiness');
const { mapSource } = require('../source-map');

const ROOT = path.join(__dirname, '..');
// the Edge agent's sandbox is needed for the line mapping: the installed one, or VISTA_TEST_AGENT_DIR (a se checkout's edge/ubuntu-agent)
const agentDir = process.env.VISTA_TEST_AGENT_DIR || '';
const python = process.env.VISTA_TEST_AGENT_PYTHON || 'python3';
const canRun = agentDir && childProcess.spawnSync('bwrap', ['--version']).status === 0;

const world = () => {
  let clock = 1_000_000, facts = { usb: 'u1', calibration: 'c1' };
  const readiness = new StationReadiness({ now: () => clock, fingerprint: () => facts });
  const establish = () => readiness.establish({ sessionId: 's1', expiresAt: new Date(clock + 3600_000).toISOString(), operator: 'op' });
  return { readiness, establish, tick: (ms) => { clock += ms; }, set: (next) => { facts = next; }, at: () => clock };
};

test('readiness: one check serves the whole session, and every change of the setup ends it', () => {
  const w = world();
  assert.equal(w.readiness.status('op').state, 'none');
  w.establish();
  for (let run = 0; run < 3; run++) assert.equal(w.readiness.status('op').state, 'ready');
  const lost = (change, reason) => { w.set({ usb: 'u1', calibration: 'c1' }); w.establish(); change(); const s = w.readiness.status(reason === 'operator_logout' ? null : reason === 'operator_changed' ? 'other' : 'op'); assert.equal(s.reason, reason); assert.notEqual(s.state, 'ready'); };
  lost(() => w.set({ usb: 'u2', calibration: 'c1' }), 'usb_changed');
  lost(() => w.set({ usb: null }), 'usb_changed');
  lost(() => w.set({ usb: 'u1', calibration: 'c2' }), 'calibration_changed');
  lost(() => {}, 'operator_logout');
  lost(() => {}, 'operator_changed');
  lost(() => w.tick(3600_001), 'session_expired');
  for (const reason of ['stop_pressed', 'run_not_completed', 'preflight_failed', 'motor_owner_changed']) lost(() => w.readiness.invalidate(reason), reason);
  lost(() => w.readiness.observeSessions({ available: false }), 'connection_lost');
  lost(() => w.readiness.observeSessions({ available: true, sessions: [] }), 'session_closed');
  lost(() => w.readiness.observeSessions({ available: true, sessions: [{ id: 's2', expiresAt: new Date(w.at() + 1000).toISOString() }] }), 'session_closed');
});

test('readiness: not established without the robot or a live session, and a restart forgets it', () => {
  const w = world();
  assert.throws(() => w.readiness.establish({ sessionId: 's1', expiresAt: new Date(w.at() - 1).toISOString(), operator: 'op' }), /readiness_session_required/);
  w.set({ usb: null });
  assert.throws(() => w.establish(), /readiness_robot_not_found/);
  assert.equal(world().readiness.status('op').state, 'none');
});

test('station fingerprint follows the calibration file and the USB node', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-fp-'));
  const byId = path.join(dir, 'by-id'); fs.mkdirSync(byId);
  const calibration = path.join(dir, 'cal.json'), commissioning = path.join(dir, 'com.json'), execution = path.join(dir, 'execution.json');
  fs.writeFileSync(calibration, '{}'); fs.writeFileSync(commissioning, JSON.stringify({ followerSerial: 'ABC123', calibrationFile: calibration, robotId: 'r' })); fs.writeFileSync(execution, JSON.stringify({ commissioning }));
  assert.equal(stationFingerprint(execution, { byId }).usb, null);
  const node = path.join(byId, 'usb-1a86_ABC123-if00'); fs.writeFileSync(node, '');
  const first = stationFingerprint(execution, { byId });
  fs.writeFileSync(path.join(dir, 'held'), '');
  fs.renameSync(node, path.join(dir, 'old-node')); fs.writeFileSync(node, '');
  assert.notEqual(stationFingerprint(execution, { byId }).usb, first.usb);
  fs.writeFileSync(calibration, '{"changed":true}');
  assert.notEqual(stationFingerprint(execution, { byId }).calibration, first.calibration);
  assert.equal(stationFingerprint(path.join(dir, 'missing.json'), { byId }), null);
});

test('command marks come from telemetry only: preparation and return run no line', async () => {
  const { commandMarks } = await import('../renderer/execution-model.mjs');
  const count = 3;
  assert.deepEqual(commandMarks({ running: true, sample: { phase: 'approach', step: null }, count }), { current: null, done: 0, failed: null });
  assert.deepEqual(commandMarks({ running: true, sample: { phase: 'program', step: 1 }, count }), { current: 1, done: 1, failed: null });
  assert.deepEqual(commandMarks({ running: true, sample: { phase: 'return', step: null }, count }), { current: null, done: 3, failed: null });
  assert.deepEqual(commandMarks({ running: true, sample: null, count }), { current: null, done: 0, failed: null });
  assert.deepEqual(commandMarks({ running: false, sample: { phase: 'program', step: 2 }, last: { state: 'FAILED', stepsDone: 2 }, count }), { current: null, done: 2, failed: 2 });
  assert.deepEqual(commandMarks({ running: false, sample: { phase: 'program', step: 1 }, last: { state: 'STOPPED', stepsDone: 1 }, count }), { current: null, done: 1, failed: null });
  assert.deepEqual(commandMarks({ running: false, sample: { phase: 'approach' }, last: { state: 'FAILED', stepsDone: 0 }, count }), { current: null, done: 0, failed: null });
  assert.equal(commandMarks({ running: false, sample: null, last: { state: 'COMPLETED' }, count }).done, 3);
});

test('run again is offered only when the server allows it and the station is ready', async () => {
  const { rerunBlocker, actionError } = await import('../renderer/program-panel-model.mjs');
  const station = { commissioned: true, readiness: { state: 'ready' } };
  assert.match(rerunBlocker({}, station), /chưa hỗ trợ/);
  assert.match(rerunBlocker({ rerunAllowed: false, rerunBlockedReason: 'RERUN_NOT_GRANTED' }, station), /chưa cho phép/);
  assert.match(rerunBlocker({ rerunAllowed: false, rerunBlockedReason: 'LAB_SESSION_REQUIRED' }, station), /đã kết thúc/);
  assert.match(rerunBlocker({ rerunAllowed: true, physical: true }, { commissioned: true, readiness: { state: 'recheck' } }), /chưa sẵn sàng/);
  assert.equal(rerunBlocker({ rerunAllowed: true, physical: true }, station), '');
  assert.match(actionError(new Error("Error invoking remote method 'program:rerun': Error: readiness_required")), /chưa sẵn sàng/);
});

test('the source mapping refuses a source that is not the approved one before running anything', async () => {
  let spawned = 0;
  const spawn = () => { spawned++; throw new Error('no'); };
  assert.deepEqual(await mapSource({ python, agentDir: '.', source: 'robot.home()', steps: [], sha256: 'f'.repeat(64), spawn }), { ok: false, reason: 'source_mismatch' });
  assert.deepEqual(await mapSource({ python, agentDir: '.', source: null, steps: [], spawn }), { ok: false, reason: 'no_source' });
  assert.equal(spawned, 0);
});

test('each command is mapped to the line that issued it: loops, wait, gripper, home', { skip: !canRun && 'set VISTA_TEST_AGENT_DIR and install bubblewrap' }, async () => {
  const source = ['# demo', 'robot.home()', 'for angle in (10, -10):', '    robot.move_joint("shoulder_pan", angle, 2)', '    robot.wait(0.5)', 'def grip():', '    robot.open_gripper()', '    robot.close_gripper()', 'grip()', 'print("x" * 100000)', 'robot.home()', ''].join('\n');
  const move = (degrees) => ({ op: 'move_joint', joint: 'shoulder_pan', degrees, duration_s: 2 }), wait = { op: 'wait', seconds: 0.5 };
  const steps = [{ op: 'home' }, move(10), wait, move(-10), wait, { op: 'gripper', percent: 100, duration_s: 1 }, { op: 'gripper', percent: 0, duration_s: 1 }, { op: 'home' }];
  const sha256 = crypto.createHash('sha256').update(source).digest('hex');
  assert.deepEqual(await mapSource({ python, agentDir, source, steps, sha256 }), { ok: true, lines: [2, 4, 5, 4, 5, 7, 8, 11] });
  assert.deepEqual(await mapSource({ python, agentDir, source, steps: steps.slice(1) }), { ok: false, reason: 'steps_differ' });
  const random = 'import random\nrobot.move_joint("shoulder_pan", random.uniform(-9, 9), 2)\n';
  assert.deepEqual(await mapSource({ python, agentDir, source: random, steps: [move(1)] }), { ok: false, reason: 'steps_differ' });
});

test('the packaged app ships the mapper where an external Python can read it', () => {
  const build = require(path.join(ROOT, 'package.json')).build;
  for (const list of [build.files, build.asarUnpack]) assert.ok(list.includes('edge/source_map.py'));
  for (const file of ['source-map.js', 'station-readiness.js']) assert.ok(build.files.includes(file), file);
});

// ---- the real handlers of main.js, with a fake station: nothing here opens a port ------------------------------------------------------------
function station() {
  const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const block = MAIN.slice(MAIN.indexOf('  let labCache = null;'), MAIN.indexOf("  registerHandle('program:stop'"));
  const calls = [], state = { sessions: [{ id: 's1', expiresAt: new Date(Date.now() + 3600_000).toISOString() }], available: true, preflightOk: true, running: null, rerunError: null, created: 0 };
  const facts = { usb: 'u1', calibration: 'c1' };
  const readiness = new StationReadiness({ fingerprint: () => facts });
  const listed = new Map([['a', { id: 'a', physical: true }], ['b', { id: 'b', physical: true }]]);
  const programs = { listed, python: 'p', agentDir: '.',
    status: () => ({ running: state.running }),
    torqueState: async () => { calls.push('torque'); return state.torque || { ok: true, on: [] }; },
    preflight: async () => { calls.push('preflight'); return state.preflightOk ? { ok: true } : { ok: false }; },
    start: (id) => { calls.push(`start:${id}`); state.running = id; },
    list: async () => { calls.push('list'); return []; } };
  const past = { id: 'old', physical: true, state: 'FAILED' };
  const binding = {
    reconcile: async () => ({ ok: true }),
    labSession: async () => (state.available ? { available: true, sessions: state.sessions, executions: [past], history: [] } : { available: false }),
    rerun: async (_token, id) => { if (state.rerunError) throw new Error(state.rerunError); const next = { id: `new${++state.created}`, physical: true }; listed.set(next.id, next); calls.push(`rerun:${id}`); return next; } };
  const handlers = new Map();
  const scope = { registerHandle: (name, fn) => handlers.set(name, fn), app: {}, binding, programs, readiness, operatorId: () => 'op',
    operatorAuth: { verified: {}, assertAuthorized: async () => {}, handover: () => ({ token: 't' }) }, robotStation: { disarmHardware: () => {} }, mapSource: async () => ({ ok: false, reason: 'x' }) };
  new Function(...Object.keys(scope), block)(...Object.values(scope));
  const call = (name, ...args) => handlers.get(name)(...args);
  return { call, calls, state, facts, readiness, finish: () => { state.running = null; } };
}

test('one manual check, then several programs of the session start without another one; every run still reads the pose', async () => {
  const s = station();
  await assert.rejects(s.call('program:start', 'a', true), /readiness_required/);
  assert.deepEqual(s.calls, []);
  await assert.rejects(s.call('program:readiness-check', false), /support_not_confirmed/);
  assert.equal((await s.call('program:readiness-check', true)).readiness.state, 'ready');
  for (const id of ['a', 'b']) { await s.call('program:start', id, true); s.finish(); }
  assert.deepEqual(s.calls, ['preflight', 'torque', 'preflight', 'start:a', 'torque', 'preflight', 'start:b']);   // torque read before the preflight that closes the bus
  await assert.rejects(s.call('program:start', 'a', false), /xác nhận/);
});

test('a failing pose read, a changed USB node, a lost server or another session stop the next run before anything starts', async () => {
  const cases = [[(s) => { s.state.preflightOk = false; }, /preflight_failed/], [(s) => { s.facts.usb = 'u2'; }, /readiness_required/],
    [(s) => { s.state.available = false; }, /readiness_connection_lost/], [(s) => { s.state.sessions = [{ id: 's2', expiresAt: s.state.sessions[0].expiresAt }]; }, /readiness_required/],
    [(s) => { s.state.sessions = []; }, /readiness_session_required/]];
  for (const [change, expected] of cases) {
    const s = station();
    await s.call('program:readiness-check', true);
    change(s);
    await assert.rejects(s.call('program:start', 'a', true), expected);
    assert.ok(!s.calls.some((c) => c.startsWith('start:')));
  }
});

test('run again makes a new execution and starts that one; a double click makes only one; a refusal starts nothing and is not retried', async () => {
  const s = station();
  await assert.rejects(s.call('program:rerun', 'old', true), /readiness_required/);
  await s.call('program:readiness-check', true);
  const results = await Promise.allSettled([s.call('program:rerun', 'old', true), s.call('program:rerun', 'old', true)]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.deepEqual(s.calls.slice(1), ['rerun:old', 'list', 'torque', 'preflight', 'start:new1']);
  await assert.rejects(s.call('program:rerun', 'old', true), /program_already_running/);
  s.finish(); s.calls.length = 0; s.state.rerunError = 'RERUN_NOT_GRANTED';
  await assert.rejects(s.call('program:rerun', 'old', true), /RERUN_NOT_GRANTED/);
  assert.deepEqual(s.calls, []);
});

test('the execution view follows telemetry on the right source line, keeps STOP, with one Python Code panel', async () => {
  const { JSDOM } = require('jsdom'), esbuild = require('esbuild');
  const { window } = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true, url: 'http://localhost/' });
  for (const [k, v] of Object.entries({ window, document: window.document, Node: window.Node })) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  const out = (await esbuild.build({ entryPoints: [path.join(ROOT, 'renderer/operator-programs.js')], bundle: true, format: 'cjs', write: false, platform: 'node', logLevel: 'silent',
    plugins: [{ name: 'twin-stub', setup: (b) => b.onResolve({ filter: /twin-viewer\.js$/ }, () => ({ path: path.join(__dirname, 'fixtures-twin-stub.cjs') })) }] })).outputFiles[0].text;
  const mod = { exports: {} }; new Function('module', 'exports', 'require', out)(mod, mod.exports, require);
  const h = (tag, attrs = {}, ...kids) => { const el = window.document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (v === true) el.setAttribute(k, ''); else if (v !== false && v != null) el.setAttribute(k, v); }
    for (const k of kids.flat()) if (k !== false && k != null) el.append(k instanceof window.Node ? k : window.document.createTextNode(k)); return el; };
  const program = { id: 'run1', physical: false, steps: [{ op: 'home' }, { op: 'wait', seconds: 1 }, { op: 'home' }], context: { studentName: 'S', assignmentTitle: 'A' } };
  let status = { enabled: true, running: 'run1', program, lines: [], last: null }, sample = { phase: 'approach', step: null, measured: {}, commanded: {} };
  const stops = [];
  const bridge = { programStatus: async () => status, programList: async () => [], programHistory: async () => [], programSession: async () => ({ available: false, reason: 'server_unreachable' }),
    programStop: async () => { stops.push(1); }, programTelemetry: async () => ({ running: status.running, sample, ageMs: 10 }),
    programSource: async () => ({ source: 'robot.home()\n# pause\nrobot.wait(1)\nrobot.home()\n', language: 'python', lines: [1, 3, 4], reason: null }) };
  const sheet = window.document.getElementById('host'), timers = [], disposers = [];
  mod.exports.programsView({ h, bridge, sheet, every: (fn) => { fn(); timers.push(fn); }, onDispose: (fn) => disposers.push(fn) });
  const settle = () => new Promise((r) => setTimeout(r, 450));
  await settle();
  const current = () => [...sheet.querySelectorAll('.code-line.current')].map((row) => row.dataset.line);
  assert.equal(sheet.querySelectorAll('.code-line').length, 4);
  assert.deepEqual(current(), [], 'preparation runs no line of the student');
  sample = { phase: 'program', step: 1, measured: {}, commanded: {} };
  await settle();
  assert.deepEqual(current(), ['3']);
  assert.equal(sheet.querySelector('.execution-view [role=tab]'), null, 'no second tab');
  assert.equal(sheet.querySelector('.execution-view .op-steps'), null, 'the plan is not shown; it is still what drives the marks');
  assert.equal(sheet.querySelector('.execution-side .code-title').textContent, 'Python Code');
  assert.equal(sheet.querySelector('[data-testid=student-code]').closest('[hidden]'), null);
  assert.equal(stops.length, 0);
  sheet.querySelector('.execution-stop').click();
  assert.equal(stops.length, 1);
  status = { enabled: true, running: null, program: null, lines: [], last: { state: 'FAILED', code: 'TRACKING_ERROR', stepsDone: 1, program } };
  for (const fn of timers) await fn();
  await settle();
  assert.deepEqual(current(), []);
  assert.deepEqual([...sheet.querySelectorAll('.code-line.failed')].map((row) => row.dataset.line), ['3']);
  disposers.forEach((fn) => fn());
});

test('the torque check asks the station python, takes the motor lease and reports only what it read', async () => {
  const { ProgramExecution } = require('../program-execution.js');
  const { EventEmitter } = require('node:events');
  const held = [];
  let answer, argv;
  const spawn = (python, args) => { argv = [python, ...args]; const child = new EventEmitter(); child.stdout = new EventEmitter(); setImmediate(() => { child.stdout.emit('data', Buffer.from(answer)); child.emit('close', 0); }); return child; };
  const programs = new ProgramExecution({ python: 'py', agentDir: '.', identity: 'i', commissioning: '/c.json', spawn, arbiter: { acquire: () => held.push('acquire'), release: () => held.push('release') } });
  answer = '{"ok": true, "on": []}\n';
  assert.deepEqual(await programs.torqueState(), { ok: true, on: [] });
  assert.equal(argv[0], 'py'); assert.match(argv[1], /edge[\\/]torque_state\.py$/); assert.equal(argv[2], '/c.json');
  answer = '{"ok": true, "on": ["gripper"]}\n';
  assert.deepEqual(await programs.torqueState(), { ok: true, on: ['gripper'] });
  answer = 'Traceback\n';
  assert.deepEqual(await programs.torqueState(), { ok: false, code: 'NO_ANSWER' });
  assert.deepEqual(held, ['acquire', 'release', 'acquire', 'release', 'acquire', 'release']);
});

test('a motor found holding torque, or a torque state that cannot be read, starts nothing and ends the readiness', async () => {
  for (const [torque, code] of [[{ ok: true, on: ['gripper'] }, /torque_unexpected/], [{ ok: false, code: 'TIMEOUT' }, /torque_unreadable/]]) {
    const s = station();
    await s.call('program:readiness-check', true);
    s.state.torque = torque; s.calls.length = 0;
    await assert.rejects(s.call('program:start', 'a', true), code);
    assert.deepEqual(s.calls, ['torque'], 'neither the preflight (which turns torque off) nor the program ran');
    assert.equal((await s.call('program:readiness')).state, 'recheck');
    await assert.rejects(s.call('program:start', 'a', true), /readiness_required/);
  }
});
