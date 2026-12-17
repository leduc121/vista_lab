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
function rig({ blockers = [], checkFails = false, commissioned = true } = {}) {
  const calls = []; let clock = 1_000_000; const arbiter = new HardwareArbiter();
  const spawn = (python, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.written = '';
    child.stdin = { on() {}, write(t) { child.written += t; }, end(t) { child.input = JSON.parse(t); } };
    child.kill = () => queueMicrotask(() => child.emit('close', null));
    const mode = args[1];
    calls.push({ python, mode, args, child });
    const reply = (message, code = 0) => queueMicrotask(() => { child.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`)); child.emit('close', code); });
    if (mode === 'pose') reply({ type: 'result', pose: { shoulder_pan: 1, shoulder_lift: 2, elbow_flex: 3, wrist_flex: 4, wrist_roll: 5, gripper: 20 } });
    if (mode === 'plan') reply({ type: 'result', trajectory, tableZ: 0, physicalBlockers: blockers });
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

test('Start needs a fresh pose, a passing plan, the support confirmation and the bound robot; then STOP reaches the runner', async () => {
  const r = rig();
  await r.task.readPose();
  const { planId } = await r.task.makePlan(r.request);
  assert.throws(() => r.task.start('another', { supported: true }), /PLAN_STALE/);
  assert.throws(() => r.task.start(planId, { supported: false }), /SUPPORT_NOT_CONFIRMED/);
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
