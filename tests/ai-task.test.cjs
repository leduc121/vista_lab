'use strict';
// AI Task main-process gates: what may start the robot, and that STOP always reaches the runner. Fake Python children; no robot, no serial port.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AiTask, PLAN_VALID_MS } = require('../ai-task');
const { HardwareArbiter, OWNERS } = require('../lelab-policy');

const trajectory = [{ t: 0, joints: [0, 0, 0, 0, 0], gripper: 10, phase: 'start' }, { t: 0.05, joints: [1, 0, 0, 0, 0], gripper: 10, phase: 'home' }];
function rig({ blockers = [], checkFails = false, foldFails = false, commissioned = true, poseOf = null, poseDelayMs = 0 } = {}) {
  let poseCount = 0;
  const calls = []; let clock = 1_000_000; const arbiter = new HardwareArbiter();
  const servePose = (child) => {
    const at = poseCount++, base = { shoulder_pan: 1, shoulder_lift: 2, elbow_flex: 3, wrist_flex: 4, wrist_roll: 5, gripper: 20 };
    const answer = () => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'result', pose: poseOf ? { ...base, shoulder_pan: poseOf(at) } : base })}\n`));
    poseDelayMs ? setTimeout(answer, poseDelayMs) : queueMicrotask(answer);
  };
  const spawn = (python, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.written = '';
    child.stdin = { on() {}, write(t) { child.written += t; if (child.mode === 'pose-server' && /READ/.test(t)) servePose(child); }, end(t) { if (t) child.input = JSON.parse(t); } };
    child.kill = () => queueMicrotask(() => child.emit('close', null));
    const mode = args[1]; child.mode = mode;
    calls.push({ python, mode, args, child });
    const reply = (message, code = 0) => queueMicrotask(() => { child.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`)); child.emit('close', code); });
    if (mode === 'pose-server') queueMicrotask(() => child.stdout.emit('data', Buffer.from('{"type":"ready"}\n')));
    if (mode === 'pose') {
      const at = poseCount++, base = { shoulder_pan: 1, shoulder_lift: 2, elbow_flex: 3, wrist_flex: 4, wrist_roll: 5, gripper: 20 };
      const answer = () => reply({ type: 'result', pose: poseOf ? { ...base, shoulder_pan: poseOf(at) } : base });
      poseDelayMs ? setTimeout(answer, poseDelayMs) : answer();
    }
    if (mode === 'calibrate') reply({ type: 'result', calibration: { rmsMm: 1, checkMm: 2 } });
    if (mode === 'plan') reply({ type: 'result', trajectory, tableZ: 0, physicalBlockers: blockers });
    if (mode === 'fold-path') reply(foldFails ? { type: 'error', code: 'NO_UNFOLD_PATH', message: 'không tìm được đường mở' } : { type: 'result', path: [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]], qUp: [0, 0, 0, 0, 0] }, foldFails ? 1 : 0);
    if (mode === 'check') reply(checkFails ? { type: 'error', code: 'BELOW_TABLE', message: 'under the table' } : { type: 'result', ok: true, robotId: 'robot-1' }, checkFails ? 1 : 0);
    return child;
  };
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-task-'));
  const task = new AiTask({ python: '/vla/python', dir: '/app/vla', workDir, arbiter, spawn, exists: () => true, now: () => clock, env: { PATH: '/bin', HOME: '/h', SECRET: 'x' },
    station: () => (commissioned ? { python: '/station/python', agentDir: '/agent', commissioning: '/c.json', modelDir: '/m' } : null) });
  const request = { method: 'hybrid', prompt: 'pick up the red block', images: { top: 'data:image/png;base64,AA==' }, imageSource: 'camera', state: [9, 9, 9, 9, 9, 9], stateSource: 'robot' };
  return { task, calls, arbiter, request, advance: (ms) => { clock += ms; } };
}

test('the robot state comes from the station read, never from the renderer', async () => {
  const r = rig();
  await r.task.makePlan(r.request);
  assert.equal(r.calls.find((c) => c.mode === 'plan').child.input.state, undefined);
  await r.task.readPose();
  await r.task.makePlan(r.request);
  assert.deepEqual(r.calls.filter((c) => c.mode === 'plan').pop().child.input.state, [1, 2, 3, 4, 5, 20]);
});

test('Start needs a fresh pose, a passing plan and the bound robot (no tick box: limits, table check and STOP protect the arm); then STOP reaches the runner', async () => {
  const r = rig();
  await r.task.readPose();
  const { planId } = await r.task.makePlan(r.request);
  assert.throws(() => r.task.start('another', { supported: true }), /PLAN_STALE/);
  assert.throws(() => r.task.start(planId, { supported: true, allows: () => false }), /RESOURCE_NOT_BOUND/);
  r.arbiter.acquire(OWNERS.LELAB_TELEOP);
  assert.throws(() => r.task.start(planId, { supported: true }), /hardware_busy/);
  r.arbiter.release(OWNERS.LELAB_TELEOP);
  assert.equal(r.task.start(planId, { supported: true }).running, true);
  const run = r.calls.find((c) => c.mode === 'run');
  assert.ok(run.args.includes('--confirm-physical'));
  assert.equal(run.python, '/station/python');
  assert.equal(r.arbiter.owner, OWNERS.AI_TASK);
  assert.throws(() => r.task.start(planId, { supported: true }), /RUNNING/);
  assert.equal(r.task.stop(), true);
  assert.equal(run.child.written, 'STOP\n');
  run.child.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'result', state: 'STOPPED', code: 'STOP_REQUESTED', commands: 3 })}\n`));
  run.child.emit('close', 0);
  assert.equal(r.task.runStatus().last.state, 'STOPPED');
  assert.equal(r.arbiter.owner, OWNERS.NONE);
  assert.throws(() => r.task.start(planId, { supported: true }), /PLAN_STALE/);      // one plan, one run
});

test('a sample or uncommissioned or failed-check plan can never start', async () => {
  for (const options of [{ blockers: ['sample image'] }, { checkFails: true }, { commissioned: false }]) {
    const r = rig(options);
    if (options.commissioned !== false) await r.task.readPose();
    const result = await r.task.makePlan(r.request);
    assert.ok(result.physicalBlockers.length, JSON.stringify(options));
    assert.throws(() => r.task.start(result.planId, { supported: true }), /NOT_READY|PLAN_EXPIRED/);
    assert.equal(r.calls.filter((c) => c.mode === 'run').length, 0);
  }
});

test('an old plan expires', async () => {
  const r = rig();
  await r.task.readPose();
  const { planId } = await r.task.makePlan(r.request);
  r.advance(PLAN_VALID_MS + 1);
  assert.throws(() => r.task.start(planId, { supported: true }), /PLAN_EXPIRED/);
});

function detectorRig({ now = () => 1 } = {}) {
  const spawned = []; const arbiter = new HardwareArbiter();
  const spawn = (python, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.written = []; child.killed = false;
    child.stdin = { on() {}, write(text) { child.written.push(JSON.parse(text)); }, end() {} };
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', null)); };
    spawned.push({ python, args, child });
    return child;
  };
  const task = new AiTask({ python: '/vla/python', dir: '/app/vla', workDir: os.tmpdir(), arbiter, spawn, exists: () => true, now, env: { PATH: '/bin', SECRET: 'x' }, station: () => { throw new Error('station must not be read'); } });
  const reply = (index, message) => spawned[index].child.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
  return { task, spawned, reply, arbiter };
}
const frame = (id) => ({ id, image: 'data:image/jpeg;base64,AA==' });

test('live detection: one read-only child, the answer belongs to its own frame, a second frame while one is pending is refused', async () => {
  const r = detectorRig();
  const first = r.task.detect(frame('f1'));
  assert.equal(r.spawned.length, 1);
  assert.deepEqual(r.spawned[0].args, [path.join('/app/vla', 'ai_worker.py'), 'detect-stream']);      // the VLA python, never the station python or ai_execute.py
  assert.equal(r.spawned[0].python, '/vla/python');
  await assert.rejects(r.task.detect(frame('f2')), /BUSY/);
  r.reply(0, { type: 'detections', id: 'other', detections: [] });                       // an answer for another frame is ignored
  r.reply(0, { type: 'detections', id: 'f1', detections: [{ label: 'red block', bbox: [1, 2, 3, 4], center: [2, 3], confidence: 0.9 }], imageSize: [640, 480], seconds: 0.03 });
  assert.deepEqual((await first).detections.map((d) => d.label), ['red block']);
  const second = r.task.detect({ ...frame('f2'), detector: 'yolo' });
  assert.equal(r.spawned.length, 1);                                                     // the child is reused
  assert.equal(r.spawned[0].child.written.at(-1).detector, 'yolo');
  r.reply(0, { type: 'error', id: 'f2', code: 'BAD_IMAGE', message: 'x' });
  await assert.rejects(second, /BAD_IMAGE/);
  assert.equal(r.arbiter.owner, OWNERS.NONE);                                           // never takes the hardware arbiter
  assert.equal(r.task.stopDetect(), true);
  assert.equal(r.spawned[0].child.killed, true);
  assert.equal(r.task.stopDetect(), false);
});

test('live detection: bad input is refused before anything is spawned; leaving the page ends the child and the pending frame', async () => {
  const r = detectorRig();
  for (const bad of [{}, { id: 'x y', image: 'data:image/jpeg;base64,AA==' }, { id: 'a', image: 'file:///etc/passwd' }, { id: 'a', image: `data:image/jpeg;base64,${'A'.repeat(2_100_000)}` }]) await assert.rejects(r.task.detect(bad), /BAD_/);
  assert.equal(r.spawned.length, 0);
  const pending = r.task.detect(frame('f1'));
  r.task.stopDetect();
  await assert.rejects(pending, /CANCELLED/);
  await r.task.detect(frame('f2')).catch(() => {});
  assert.equal(r.spawned.length, 2);
  r.task.stopDetect();
});

test('live detection does not disturb planning or a run: Start and STOP gates are unchanged', async () => {
  const r = rig();
  r.task.detect({ id: 'f1', image: 'data:image/jpeg;base64,AA==' }).catch(() => {});
  assert.ok(r.calls.some((c) => c.args[1] === 'detect-stream'));
  assert.equal(r.task.stop(), false);
  r.task.stopDetect();
});

test('measured heights reach the planner only as plausible numbers; anything else is dropped', async () => {
  const r = rig();
  await r.task.makePlan({ ...r.request, settings: { graspHeight: 0.043, placeHeight: 0.07, gripperClosed: 0, tableZ: -1, approachHeight: 9 } });
  assert.deepEqual(r.calls.filter((c) => c.mode === 'plan').pop().child.input.settings, { graspHeight: 0.043, placeHeight: 0.07 });   // no other planner setting can be set from the screen
  await r.task.makePlan({ ...r.request, settings: { graspHeight: 5, placeHeight: -1 } });
  assert.equal(r.calls.filter((c) => c.mode === 'plan').pop().child.input.settings, undefined);
  await r.task.makePlan({ ...r.request, settings: { graspHeight: NaN, placeHeight: null } });
  assert.equal(r.calls.filter((c) => c.mode === 'plan').pop().child.input.settings, undefined);
});

test('a halogen plan without measured heights previews but can never reach the robot', async () => {
  const r = rig();
  await r.task.readPose();
  const plain = await r.task.makePlan({ ...r.request, prompt: 'Pick up the halogen bulb and place it in the egg tray.' });
  assert.ok(plain.physicalBlockers.some((b) => /Chiều cao/.test(b)));
  assert.throws(() => r.task.start(plain.planId, { supported: true }), /NOT_READY/);
  await r.task.readPose();
  const measured = await r.task.makePlan({ ...r.request, prompt: 'Pick up the halogen bulb.', settings: { graspHeight: 0.03, placeHeight: 0.07 } });
  assert.ok(!measured.physicalBlockers.some((b) => /Chiều cao/.test(b)));
});

test('calibration: one point at a time, duplicates refused, undo, and 4 points + an independent check go to the worker', async () => {
  const r = rig({ poseOf: (i) => i * 10, poseDelayMs: 30 });
  const first = r.task.addCalibrationPoint([100, 100]);
  await assert.rejects(r.task.addCalibrationPoint([300, 200]), /POINT_BUSY/);            // a second click while one is being read is refused, never queued
  assert.equal((await first).points, 1);
  await assert.rejects(r.task.addCalibrationPoint([105, 104]), /DUPLICATE_POINT/);       // same place on the image
  assert.equal(r.task.points.length, 1);
  const server = r.calls.filter((c) => c.mode === 'pose-server');
  assert.equal(server.length, 1);                                                          // one warm reader for the whole calibration, not one process per click
  assert.equal(server[0].child.written.split('READ').length - 1, 1);                      // and the duplicate never touched the robot
  assert.equal((await r.task.addCalibrationPoint([400, 100])).points, 2);
  assert.equal(r.task.undoCalibrationPoint().points, 1);
  for (const px of [[400, 100], [400, 300], [100, 300], [250, 200]]) await r.task.addCalibrationPoint(px);
  assert.equal(r.task.points.length, 5);
  await assert.rejects(r.task.addCalibrationPoint([500, 400]), /Đã đủ điểm/);
  await r.task.saveCalibration({ imageSize: [640, 480], trayPixel: [500, 300] });
  const call = r.calls.filter((c) => c.mode === 'calibrate').pop();
  assert.equal(call.child.input.points.length, 4);
  assert.deepEqual(call.child.input.check.pixel, [250, 200]);
});

test('calibration: the arm that did not move since the previous point is a duplicate', async () => {
  const r = rig();                                    // the fake arm always answers the same joints
  await r.task.addCalibrationPoint([100, 100]);
  await assert.rejects(r.task.addCalibrationPoint([400, 300]), /DUPLICATE_POINT/);
  assert.equal(r.task.points.length, 1);
});

test('calibration: one point can be replaced without touching the others', async () => {
  const r = rig({ poseOf: (i) => i * 10 });
  await r.task.addCalibrationPoint([100, 100]); await r.task.addCalibrationPoint([400, 100]); await r.task.addCalibrationPoint([400, 300]);
  const before = r.task.points.map((p) => p.joints.join());
  const result = await r.task.addCalibrationPoint([250, 150], 1);
  assert.equal(result.points, 3);
  assert.deepEqual(r.task.points[1].pixel, [250, 150]);
  assert.equal(r.task.points[0].joints.join(), before[0]); assert.equal(r.task.points[2].joints.join(), before[2]);
  await assert.rejects(r.task.addCalibrationPoint([105, 100], 1), /DUPLICATE_POINT/);   // still not on top of point 0
  await assert.rejects(r.task.addCalibrationPoint([10, 10], 9), /BAD_POINT/);
});

test('the planner gets the arm\'s verified range and a collision-free way out of the folded pose; if none exists the run is blocked with the reason, the plan still previews', async () => {
  const r = rig();
  await r.task.readPose();
  await r.task.makePlan(r.request);
  const input = r.calls.filter((c) => c.mode === 'plan').pop().child.input;
  assert.equal(input.commissioning, '/c.json');
  assert.deepEqual(input.fold, { path: [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]], qUp: [0, 0, 0, 0, 0] });
  assert.deepEqual(r.calls.find((c) => c.mode === 'fold-path').args.slice(-2), ['--state', '[1,2,3,4,5]']);
  const bad = rig({ foldFails: true });
  await bad.task.readPose();
  const plan = await bad.task.makePlan(bad.request);
  assert.ok(plan.trajectory.length > 0, 'the preview is still made');
  assert.match(plan.physicalBlockers.join(' '), /không tìm được đường mở/);
  assert.equal(bad.calls.filter((c) => c.mode === 'plan').pop().child.input.fold, undefined);
});
