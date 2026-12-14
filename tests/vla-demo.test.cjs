'use strict';
// VLA model demo: the main-process wrapper around vla/vla_demo.py. The inference itself needs a GPU/model and is covered by scripts/vla-demo-e2e.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { VlaDemo, DEFAULT_MODEL } = require('../vla-demo');

const ROOT = path.join(__dirname, '..');
function worker(lines, { code = 0, hold = false } = {}) {
  const calls = [];
  const spawn = (python, args, options) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => { queueMicrotask(() => child.emit('close', null)); };
    calls.push({ python, args, env: options.env, child });
    if (!hold) queueMicrotask(() => { child.stdout.emit('data', Buffer.from(lines.map((l) => `${typeof l === 'string' ? l : JSON.stringify(l)}\n`).join(''))); child.emit('close', code); });
    return child;
  };
  return { calls, spawn };
}
const make = (w, extra = {}) => new VlaDemo({ python: '/venv/python', dir: path.join(ROOT, 'vla'), spawn: w.spawn, exists: () => true,
  env: { PATH: '/bin', HOME: '/h', SUPABASE_ANON_KEY: 'secret', VISTA_EDUCATION_API: 'x' }, ...extra });
const request = { model: DEFAULT_MODEL, sample: 's1', prompt: 'pick up the cube' };

test('a run returns the worker result, reports progress and never passes station secrets to Python', async () => {
  const w = worker([{ type: 'progress', stage: 'load' }, 'not json', { type: 'result', actions: [[1, 2, 3, 4, 5, 6]], device: 'cuda' }]);
  const stages = []; const logs = [];
  const out = await make(w, { log: (e) => logs.push(e) }).run(request, (p) => stages.push(p.stage));
  assert.deepEqual(out.actions, [[1, 2, 3, 4, 5, 6]]);
  assert.deepEqual(stages, ['load']);
  assert.deepEqual(w.calls[0].args.slice(1), ['run', '--model', DEFAULT_MODEL, '--sample', 's1', '--prompt=pick up the cube', '--seed', '0']);
  assert.equal(w.calls[0].env.SUPABASE_ANON_KEY, undefined);
  assert.equal(w.calls[0].env.VISTA_EDUCATION_API, undefined);
  assert.equal(logs[0].event, 'vla_run');
  assert.equal(logs[0].ok, true);
});

test('failures are errors, never a result: worker error, crash without output, missing runtime, bad input', async () => {
  await assert.rejects(make(worker([{ type: 'error', code: 'OUT_OF_MEMORY', message: 'hết bộ nhớ' }])).run(request), /vla:OUT_OF_MEMORY:hết bộ nhớ/);
  await assert.rejects(make(worker([], { code: 137 })).run(request), /vla:WORKER_FAILED:.*137/);
  const w = worker([]);
  await assert.rejects(make(w, { exists: () => false }).run(request), /vla_runtime_missing/);
  for (const bad of [{ ...request, model: '../x' }, { ...request, sample: '../s1' }, { ...request, prompt: '  ' }, { ...request, prompt: 'x'.repeat(301) }, { ...request, seed: -1 }]) await assert.rejects(make(w).run(bad), /vla:BAD_/);
  await assert.rejects(make(w).importModel('not-a-repo'), /BAD_REPOSITORY/);
  await assert.rejects(make(w).importModel(DEFAULT_MODEL, '../main'), /BAD_REPOSITORY/);
  assert.equal(w.calls.length, 0, 'nothing is started for a refused request');
});

test('one task at a time, and cancel kills the worker', async () => {
  const w = worker([], { hold: true });
  const demo = make(w);
  const first = demo.run(request);
  await assert.rejects(demo.run(request), /vla_busy/);
  assert.equal(demo.cancel(), true);
  await assert.rejects(first, /vla:CANCELLED/);
  assert.equal(demo.cancel(), false);
});

test('the demo has no path to a robot: no motor, serial, Edge or API access in the worker or the wrapper', () => {
  for (const file of ['vla-demo.js', 'vla/vla_demo.py', 'renderer/vla-panel.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(source, /pyserial|import serial|\/dev\/tty|feetech|FeetechMotorsBus|send_action|edgeSupervisor|robotStation|program:start|edge:|requests\.|fetch\(/i, file);
  }
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  for (const channel of ['status', 'import', 'run', 'cancel']) assert.match(main, new RegExp(`registerHandle\\('vla:${channel}', async \\([^)]*\\) => \\{ await requireOperator\\(\\);`));
});

test('the recorded sample observations are complete and say where they came from', () => {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'vla/samples/samples.json'), 'utf8'));
  assert.match(data.datasetRevision, /^[0-9a-f]{40}$/);
  assert.equal(data.jointNames.length, 6);
  for (const sample of data.samples) {
    assert.equal(sample.state.length, 6);
    for (const camera of data.cameras) assert.ok(fs.statSync(path.join(ROOT, 'vla/samples', sample.images[camera])).size > 1000);
  }
});
