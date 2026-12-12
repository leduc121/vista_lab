'use strict';
// Operator Physical Execution view: telemetry is display only, and a pose that is not current is never presented as live.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ProgramExecution, telemetrySample } = require('../program-execution');
const { HardwareArbiter, OWNERS } = require('../lelab-policy');

const ID = 'abcdef12-0000-4000-8000-000000000000';
const message = (over = {}) => ({ type: 'telemetry', schema: 'vista.so101.telemetry.v1', seq: 1, t: 0.1, source: 'so101-follower', phase: 'program', step: 0,
  measured: { shoulder_pan: 10, gripper: 50 }, commanded: { shoulder_pan: 11 }, ...over });

function rig() {
  let clock = 1000; const spawned = [];
  const spawn = (cmd, args, options) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.written = [];
    child.stdin = { write: (t) => child.written.push(t), end: () => {} }; child.args = args; child.env = options.env; spawned.push(child);
    child.say = (o) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(o)}\n`));
    if (args.includes('--list')) setImmediate(() => { child.say({ type: 'list', executions: [{ id: ID, steps: [{ op: 'home' }], valid: true }] }); child.emit('exit', 0); });
    return child;
  };
  const arbiter = new HardwareArbiter();
  return { spawned, arbiter, tick: (ms) => { clock += ms; }, run: new ProgramExecution({ python: 'py', agentDir: '/a', identity: '/i', arbiter, spawn, now: () => clock }) };
}

test('only the run asks the agent for telemetry; the latest sample and its age are readable without touching status', async () => {
  const { run, spawned, tick } = rig();
  await run.list(); assert.equal(spawned[0].env.VISTA_EXECUTION_TELEMETRY, undefined);
  run.start(ID); const child = spawned.at(-1);
  assert.equal(child.env.VISTA_EXECUTION_TELEMETRY, '1');
  assert.deepEqual(child.args.slice(-2), ['--run', ID], 'no new flag: an older agent still runs');
  const before = JSON.stringify(run.status());
  child.say(message()); tick(400);
  assert.equal(JSON.stringify(run.status()), before);
  assert.deepEqual([run.telemetry().sample.measured.shoulder_pan, run.telemetry().ageMs], [10, 400]);
  child.say(message({ schema: 'other', seq: 2, measured: { shoulder_pan: 99 } }));
  assert.equal(run.telemetry().sample.measured.shoulder_pan, 10, 'an unknown message changes nothing');
});

test('garbage in telemetry never breaks Stop or the result', async () => {
  const { run, spawned, arbiter } = rig();
  await run.list(); run.start(ID); const child = spawned.at(-1);
  for (const bad of [null, 7, { type: 'telemetry' }, message({ measured: null, commanded: 'x', source: 'camera' })]) child.say(bad ?? { type: 'telemetry', schema: null });
  assert.equal(run.stop(), true); assert.deepEqual(child.written, ['STOP\n']); assert.equal(run.status().stopping, true);
  child.say({ type: 'result', state: 'STOPPED', code: 'STOP_REQUESTED' }); child.emit('exit', 0);
  assert.equal(run.status().last.state, 'STOPPED'); assert.equal(run.status().stopping, false); assert.equal(arbiter.owner, OWNERS.NONE);
});

test('unknown joints and non-numbers are dropped', () => {
  const sample = telemetrySample(message({ measured: { shoulder_pan: 'ten', elbow_flex: 3, rogue: 1 } }), 5);
  assert.deepEqual(sample.measured, { elbow_flex: 3 });
  assert.equal(telemetrySample(message({ source: 'mock' }), 5), null);
});

test('states: connecting, running, disconnected, then a terminal state that is never live', async () => {
  const { executionState, dataSource } = await import('../renderer/execution-model.mjs');
  const sample = telemetrySample(message(), 0);
  const code = (status, telemetry) => executionState(status, telemetry).code;
  assert.equal(code({ running: true }, {}), 'CONNECTING');
  assert.equal(code({ running: true }, { sample, ageMs: 100 }), 'RUNNING');
  assert.equal(code({ running: true }, { sample, ageMs: 5000 }), 'DISCONNECTED');
  assert.equal(code({ running: true, stopping: true }, { sample, ageMs: 100 }), 'STOPPING');
  for (const state of ['COMPLETED', 'STOPPED', 'FAILED']) {
    const done = executionState({ running: false, last: { state } }, { sample, ageMs: 100 });
    assert.equal(done.code, state); assert.equal(dataSource(done, { sample }).live, false);
  }
  assert.equal(dataSource(executionState({ running: true }, { sample, ageMs: 5000 }), { sample }).live, false);
  assert.equal(dataSource(executionState({ running: true }, { sample, ageMs: 10 }), { sample }).live, true);
  const fake = { ...sample, source: 'fake-follower' };
  assert.match(dataSource(executionState({ running: true }, { sample: fake, ageMs: 10 }), { sample: fake }).label, /FOLLOWER GIẢ/);
});

test('joint rows show commanded beside measured and never invent a value', async () => {
  const { jointRows, progressText } = await import('../renderer/execution-model.mjs');
  const rows = jointRows(telemetrySample(message(), 0));
  assert.deepEqual([rows[0].commanded, rows[0].measured, rows[1].measured, rows[5].measured], ['11.0°', '10.0°', '—', '50.0 %']);
  assert.equal(progressText(telemetrySample(message({ step: 1 }), 0), [{}, {}, {}]), 'Lệnh 2/3');
});

test('an agent that never sends motion data is shown as running without data, not as still connecting', async () => {
  const { executionState, dataSource } = await import('../renderer/execution-model.mjs');
  const at = (elapsed) => executionState({ running: ID }, { sample: null, startedAt: 1000 }, 1000 + elapsed);
  assert.equal(at(2000).code, 'CONNECTING');
  assert.deepEqual([at(15000).code, at(15000).label], ['RUNNING', 'Đang chạy · không có dữ liệu chuyển động']);
  assert.equal(dataSource(at(15000), { sample: null }).live, false);
  assert.equal(executionState({ running: ID, stopping: true }, { sample: null, startedAt: 1000 }, 16000).code, 'STOPPING');
});

// ---- recording and replay: what happened after the run is shown from data, and planned motion is never passed off as robot telemetry ----------------
const PROGRAM = [{ op: 'home' }, { op: 'move_joint', joint: 'shoulder_lift', degrees: 20, duration_s: 2 }, { op: 'move_joint', joint: 'elbow_flex', degrees: -20, duration_s: 2 },
  { op: 'gripper', percent: 100, duration_s: 1 }, { op: 'gripper', percent: 0, duration_s: 1 }, { op: 'home' }];

test('every telemetry sample of a run is recorded and stays available after COMPLETED and FAILED, until the next run', async () => {
  for (const state of ['COMPLETED', 'FAILED']) {
    const { run, spawned } = rig();
    await run.list(); assert.deepEqual(run.recording(), { id: null, samples: [], truncated: false });
    run.start(ID); const child = spawned.at(-1);
    child.say(message({ seq: 1, t: 0.1, measured: { shoulder_lift: 1 } })); child.say(message({ seq: 2, t: 0.2, measured: { shoulder_lift: 2 } }));
    child.say({ type: 'telemetry', schema: 'other', t: 0.3 }); child.say(message({ seq: 3, t: 0.3, source: 'camera' }));
    child.say({ type: 'result', state }); child.emit('exit', 0);
    const rec = run.recording();
    assert.equal(rec.id, ID); assert.deepEqual(rec.samples.map((s) => [s.t, s.measured.shoulder_lift]), [[0.1, 1], [0.2, 2]]); assert.equal(rec.truncated, false);
    assert.equal(run.status().last.state, state);
    await run.list(); run.start(ID);
    assert.deepEqual(run.recording().samples, [], 'a new run starts a new recording');
  }
});

test('the recording is bounded and says when it was cut', async () => {
  const { run, spawned } = rig();
  await run.list(); run.start(ID); const child = spawned.at(-1);
  for (let i = 1; i <= 6100; i += 1) child.say(message({ seq: i, t: i / 10 }));
  const rec = run.recording();
  assert.equal(rec.samples.length, 6000); assert.equal(rec.truncated, true); assert.equal(rec.samples[0].t, 0.1);
});

test('without telemetry the replay is the approved plan, labelled as a plan; with telemetry it is the recorded measurement', async () => {
  const { replaySource } = await import('../renderer/execution-model.mjs');
  const planned = replaySource({ recording: { samples: [] }, steps: PROGRAM, state: 'COMPLETED' });
  assert.equal(planned.kind, 'planned'); assert.match(planned.label, /KẾ HOẠCH/); assert.match(planned.label, /không phải dữ liệu đo/);
  assert.equal(planned.duration, 3 + 2 + 2 + 1 + 1 + 3);
  const at = (t) => planned.at(t);
  assert.equal(at(0).measured, null, 'a plan has no measured values');
  assert.deepEqual([at(0).commanded.shoulder_lift, at(3).commanded.shoulder_lift, at(4).commanded.shoulder_lift, at(5).commanded.shoulder_lift], [0, 0, 10, 20]);
  assert.deepEqual([at(7).commanded.elbow_flex, at(7.5).commanded.gripper, at(8).commanded.gripper, at(9).commanded.gripper], [-20, 50, 100, 0]);
  assert.deepEqual([at(12).commanded.shoulder_lift, at(12).commanded.elbow_flex, at(99).commanded.gripper], [0, 0, 0]);
  assert.equal(at(4).step, 1); assert.equal(at(99).step, 5);

  const samples = [0, 1, 2].map((t) => ({ t, source: 'so101-follower', phase: 'program', step: 1, measured: { shoulder_lift: t * 10 }, commanded: { shoulder_lift: t * 10 + 1 } }));
  const measured = replaySource({ recording: { id: ID, samples }, steps: PROGRAM, state: 'FAILED' });
  assert.equal(measured.kind, 'measured'); assert.match(measured.label, /ENCODER FOLLOWER SO-101/); assert.doesNotMatch(measured.label, /KẾ HOẠCH/); assert.equal(measured.duration, 2);
  assert.deepEqual([measured.at(0.5).measured.shoulder_lift, measured.at(0.5).commanded.shoulder_lift, measured.at(9).measured.shoulder_lift], [5, 6, 20]);
  const fake = replaySource({ recording: { samples: samples.map((s) => ({ ...s, source: 'fake-follower' })) }, steps: PROGRAM, state: 'COMPLETED' });
  assert.match(fake.label, /FOLLOWER GIẢ/);
  assert.equal(replaySource({ recording: null, steps: [], state: 'COMPLETED' }), null);
});

test('a failed run with no data is replayed as a plan and says the robot may not have done all of it', async () => {
  const { replaySource } = await import('../renderer/execution-model.mjs');
  const failed = replaySource({ recording: null, steps: PROGRAM, state: 'FAILED' });
  assert.equal(failed.kind, 'planned'); assert.match(failed.label, /FAILED/); assert.match(failed.label, /chưa chắc/);
});

test('the empty-data message tells the Operator what is missing and what the replay is', async () => {
  const { executionState, dataSource } = await import('../renderer/execution-model.mjs');
  const done = executionState({ running: false, last: { state: 'COMPLETED' } }, {});
  assert.match(dataSource(done, {}).label, /Edge runtime/);
});
