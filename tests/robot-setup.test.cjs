'use strict';
// Robot Setup glue: idle rule, confirmation on every change, reset order, resource lock on Approved Programs, fixed simulation worker command.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { registerRobotSetup, stationBusyReason } = require('../robot-setup');
const { SimWorker, installedPaths } = require('../sim-worker');
const { ProgramExecution } = require('../program-execution');
const { HardwareArbiter } = require('../lelab-policy');

function glue({ busy = null, fails = false } = {}) {
  const handlers = new Map(), events = [];
  const binding = { busyReason: async () => busy, current: () => ({ binding: {} }), identities: () => [],
    apply: async (v) => { events.push(['apply', v]); if (fails) throw new Error('switch_failed_rolled_back'); return {}; },
    restore: async (v) => { events.push(['restore', v]); return {}; }, enablePhysical: async () => { events.push(['physical']); return {}; },
    suspendCurrentDevice: async (v) => { events.push(['suspend', v]); return {}; } };
  registerRobotSetup({ register: (c, h) => handlers.set(c, h), binding, api: { status: () => ({ signedIn: false }) },
    worker: { status: () => ({}), stop: () => events.push(['worker-stop']), start: () => {} },
    beforeSwitch: async () => events.push(['before']), afterSwitch: async () => events.push(['after']) });
  return { handlers, events, call: async (name, value) => handlers.get(`setup:${name}`)(value) };
}

test('the station is busy while a program runs, a motor lease is held or the Edge holds the arm', async () => {
  const reason = (programs, owner, edge) => stationBusyReason({ programStatus: () => programs, arbiterOwner: () => owner, edgeBusy: async () => edge })();
  assert.equal(await reason({ running: 'x' }, 'NONE', null), 'program_running');
  assert.equal(await reason(null, 'CALIBRATION', null), 'motor_lease:CALIBRATION');
  assert.equal(await reason({ running: null }, 'NONE', 'follower_connected'), 'follower_connected');
  assert.equal(await reason({ running: null }, 'NONE', null), null);
});

test('there is no channel to revoke or delete, and every change needs explicit confirmation', async () => {
  const g = glue();
  assert.deepEqual([...g.handlers.keys()].filter((c) => /revoke|delete|remove/.test(c)), []);
  for (const name of ['apply', 'restore', 'enable-physical']) await assert.rejects(g.call(name, { confirmed: 'yes' }), /confirmation_required/);
  await assert.rejects(g.call('worker-start'), /setup_sign_in_required/);
  assert.deepEqual(g.events, []);
});

test('a switch stops what holds the old configuration first and reloads afterwards, also when it fails', async () => {
  const g = glue({ fails: true });
  await assert.rejects(g.call('apply', { confirmed: true, robotId: 'r', extra: '/etc/passwd' }), /rolled_back/);
  assert.deepEqual(g.events.map((e) => e[0]), ['before', 'apply', 'after']);
  assert.equal('extra' in g.events[1][1], false);
});

test('a busy station is not even asked to stop its services', async () => {
  const g = glue({ busy: 'program_running' });
  await assert.rejects(g.call('apply', { confirmed: true }), /station_busy/);
  assert.deepEqual(g.events, []);
});

test('Approved Programs of another resource are listed as blocked and cannot start', async () => {
  const items = ['mine', 'other'].map((robotId, i) => ({ id: `id-${i}`, robotId, valid: true, steps: [] }));
  const spawned = [];
  const spawn = (cmd, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { write() {} }; spawned.push(args);
    if (args.includes('--list')) setImmediate(() => { child.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'list', executions: items })}\n`)); child.emit('exit', 0); });
    return child;
  };
  const run = new ProgramExecution({ python: 'py', agentDir: '/a', identity: '/i', arbiter: new HardwareArbiter(), spawn, allows: (id) => id === 'mine' });
  const listed = await run.list();
  assert.deepEqual(listed.map((e) => [e.valid, Boolean(e.otherResource)]), [[true, false], [false, true]]);
  assert.throws(() => run.start('id-1'), /resource_not_bound/);
  assert.equal(spawned.length, 1);
  run.start('id-0');
  assert.equal(spawned.length, 2);
  const { startBlocker } = await import('../renderer/program-panel-model.mjs');
  assert.match(startBlocker(listed[1], {}), /Robot Resource khác/);
});

test('the simulation worker runs one fixed MuJoCo command for the bound identity, without a shell', () => {
  const calls = [];
  const spawn = (cmd, args, options) => { const child = new EventEmitter(); child.kill = (s) => calls.push(['kill', s]); calls.push([cmd, args, options]); return child; };
  const worker = new SimWorker({ ...installedPaths('/home/x'), identity: () => '/id.json', spawn, exists: () => true });
  assert.equal(worker.start().running, true);
  worker.start();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], ['-m', 'vista_edge.agent', 'run', '--identity', '/id.json', '--engine', 'mujoco', '--poll', '2', '--sandbox-timeout', '10']);
  assert.equal(calls[0][2].shell, false);
  assert.equal(worker.stop().running, false);
  assert.deepEqual(calls[1], ['kill', 'SIGTERM']);
  assert.throws(() => new SimWorker({ ...installedPaths('/home/x'), identity: () => '/id.json', spawn, exists: () => false }).start(), /not_installed/);
});
