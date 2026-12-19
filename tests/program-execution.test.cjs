'use strict';
// Approved Program Execution: off unless configured; one motor owner at a time with Teleoperation; Stop is always possible.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ProgramExecution, fromEnvironment } = require('../program-execution');
const { HardwareArbiter, OWNERS } = require('../lelab-policy');

const ID = 'abcdef12-0000-4000-8000-000000000000';
function rig({ list = [{ id: ID, robotId: 'r', steps: [{ op: 'home' }], valid: true }], log = () => {}, now = Date.now } = {}) {
  const arbiter = new HardwareArbiter(), spawned = [];
  const spawn = (cmd, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.written = [];
    child.stdin = { write: (t) => child.written.push(t), end: () => {} }; child.args = args; spawned.push(child);
    child.say = (o) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(o)}\n`));
    if (args.includes('--list')) setImmediate(() => { child.say({ type: 'list', executions: list }); child.emit('exit', 0); });
    return child;
  };
  return { arbiter, spawned, run: new ProgramExecution({ python: 'py', agentDir: '/agent', identity: '/id.json', arbiter, spawn, log, now }) };
}

test('disabled unless the agent directory, python and identity are all configured', () => {
  const arbiter = new HardwareArbiter();
  assert.equal(fromEnvironment({}, { arbiter, exists: () => true }), null);
  assert.equal(fromEnvironment({ VISTA_EXECUTION_AGENT_DIR: '/a' }, { arbiter, exists: () => true }), null);
  assert.equal(fromEnvironment({ VISTA_EXECUTION_AGENT_DIR: '/a', VISTA_EXECUTION_PYTHON: '/p', VISTA_EXECUTION_IDENTITY: '/i' }, { arbiter, exists: () => false }), null);
  assert.ok(fromEnvironment({ VISTA_EXECUTION_AGENT_DIR: '/a', VISTA_EXECUTION_PYTHON: '/p', VISTA_EXECUTION_IDENTITY: '/i' }, { arbiter, exists: () => true }));
});

test('start takes the motor lease, so Teleoperation cannot start; the result releases it', async () => {
  const { run, arbiter, spawned } = rig();
  await run.list(); run.start(ID);
  assert.equal(arbiter.owner, OWNERS.APPROVED_PROGRAM);
  assert.throws(() => arbiter.acquire(OWNERS.LELAB_TELEOP), /hardware_busy/);
  assert.throws(() => run.start(ID), /already_running/);
  const child = spawned.at(-1); assert.deepEqual(child.args.slice(-2), ['--run', ID]);
  child.say({ type: 'log', text: 'FAKE follower only' }); child.say({ type: 'result', state: 'COMPLETED', engine: 'fake-follower', physical: false });
  child.emit('exit', 0);
  assert.equal(arbiter.owner, OWNERS.NONE);
  assert.equal(run.status().last.state, 'COMPLETED'); assert.equal(run.status().running, null);
});

test('completion history records approved submission identity, hashes, duration, and result without source text', async () => {
  const events = [], startAt = 1000;
  const program = { id: ID, robotId: 'r', sourceSha256: 'a'.repeat(64), planSha256: 'b'.repeat(64), source: 'print(secret)', steps: [{ op: 'home' }], valid: true, context: { studentName: 'Student', assignmentTitle: 'Pick and place', courseTitle: 'Robotics', className: '8A', robot: { name: 'SO-101', serialNo: 'SERIAL' } } };
  const { run, spawned } = rig({ list: [program], log: (event) => events.push(event), now: () => startAt });
  await run.list(); run.start(ID); const child = spawned.at(-1);
  child.say({ type: 'result', state: 'FAILED', code: 'edge_failed' }); child.emit('exit', 1);
  const event = events.find((entry) => entry.event === 'program_finished');
  assert.equal(event.program.id, ID); assert.equal(event.program.sourceSha256, 'a'.repeat(64)); assert.equal(event.program.planSha256, 'b'.repeat(64));
  assert.equal(event.program.context.studentName, 'Student'); assert.equal(event.program.context.robot.name, 'SO-101');
  assert.equal(event.state, 'FAILED'); assert.equal(event.code, 'edge_failed'); assert.equal(event.durationMs, 0);
  assert.equal(JSON.stringify(event).includes('print(secret)'), false);
});

test('completion history keeps the source and the title of a Coding Studio program (no Course or Assignment)', async () => {
  const events = [];
  const program = { id: ID, robotId: 'r', sourceType: 'CODING_STUDIO', submissionId: null, sourceSha256: 'a'.repeat(64), planSha256: 'b'.repeat(64), steps: [{ op: 'home' }], valid: true, context: { studentName: 'Student', programTitle: 'Wave the arm', assignmentTitle: null, courseTitle: null, robot: { name: 'SO-101' } } };
  const { run, spawned } = rig({ list: [program], log: (event) => events.push(event), now: () => 1000 });
  await run.list(); run.start(ID); const child = spawned.at(-1);
  child.say({ type: 'result', state: 'COMPLETED', engine: 'fake-follower', physical: false }); child.emit('exit', 0);
  const event = events.find((entry) => entry.event === 'program_finished');
  assert.equal(event.program.sourceType, 'CODING_STUDIO'); assert.equal(event.program.context.programTitle, 'Wave the arm'); assert.equal(event.program.submissionId, null);
});

test('start is refused while Teleoperation holds the motors, and for anything that was not listed as a valid approved program', async () => {
  const { run, arbiter, spawned } = rig({ list: [{ id: ID, steps: [], valid: false }] });
  assert.throws(() => run.start(ID), /not_listed/);
  await run.list(); assert.throws(() => run.start(ID), /not_listed/);
  const ok = rig(); await ok.run.list(); ok.arbiter.acquire(OWNERS.LELAB_TELEOP);
  assert.throws(() => ok.run.start(ID), /hardware_busy:MANUAL_TELEOPERATION/);
  assert.equal(ok.spawned.length, 1, 'nothing but the listing was spawned');
  assert.equal(arbiter.owner, OWNERS.NONE); assert.equal(spawned.length, 1);
});

test('Stop writes STOP to the running program; a crash still releases the lease and is reported', async () => {
  const { run, arbiter, spawned } = rig();
  assert.equal(run.stop(), false);
  await run.list(); run.start(ID);
  assert.equal(run.stop(), true); assert.deepEqual(spawned.at(-1).written, ['STOP\n']);
  spawned.at(-1).emit('exit', 1);
  assert.equal(arbiter.owner, OWNERS.NONE); assert.equal(run.status().last.state, 'FAILED');
});

test('a physical program needs a commissioning file and the separate physical confirmation flag', async () => {
  const list = [{ id: ID, steps: [{ op: 'home' }], valid: true, physical: true }];
  const none = rig({ list }); await none.run.list();
  assert.throws(() => none.run.start(ID), /physical_not_commissioned/); assert.equal(none.arbiter.owner, OWNERS.NONE);
  const ready = rig({ list }); ready.run.commissioning = '/c.json'; await ready.run.list();
  assert.throws(() => ready.run.start(ID), /support_not_confirmed/);
  assert.throws(() => ready.run.start(ID, { supported: true }), /preflight_required/);
  const posing = ready.run.preflight();
  assert.equal(ready.arbiter.owner, OWNERS.APPROVED_PROGRAM, 'the pose check holds the motor lease');
  assert.deepEqual(ready.spawned.at(-1).args.slice(-1), ['--preflight']);
  ready.spawned.at(-1).say({ type: 'preflight', ok: true }); ready.spawned.at(-1).emit('exit', 0);
  assert.equal((await posing).ok, true); assert.equal(ready.arbiter.owner, OWNERS.NONE);
  ready.run.start(ID, { supported: true });
  assert.deepEqual(ready.spawned.at(-1).args.slice(-5), ['--commissioning', '/c.json', '--run', ID, '--confirm-physical']);
  ready.spawned.at(-1).stderr.emit('data', Buffer.from('boom\n')); ready.spawned.at(-1).emit('exit', 1);
  assert.equal(ready.run.status().last.detail, 'boom'); assert.equal(ready.run.status().last.program.id, ID);
});

test('an installed app reads its execution settings from execution.json', () => {
  const arbiter = new HardwareArbiter();
  const readFile = () => JSON.stringify({ agentDir: '/a', python: '/p', identity: '/i' });
  assert.ok(fromEnvironment({}, { arbiter, exists: () => true, configFile: '/u/execution.json', readFile }));
  assert.equal(fromEnvironment({}, { arbiter, exists: () => true, configFile: '/u/execution.json', readFile: () => 'not json' }), null);
});

test('the executor is told where the SO-101 model is: configured path first, else the one the Edge installer put beside the agent', () => {
  const arbiter = new HardwareArbiter();
  const base = { agentDir: '/app/agent', python: '/p', identity: '/i' };
  const built = (saved, exists, env = {}) => fromEnvironment(env, { arbiter, exists, configFile: '/u/execution.json', readFile: () => JSON.stringify(saved) });
  assert.equal(built(base, () => true).modelDir, require('node:path').join('/app', 'model', 'so101'));
  assert.equal(built({ ...base, modelDir: '/m/so101' }, () => true).modelDir, '/m/so101');
  assert.equal(built(base, () => true, { VISTA_SO101_MODEL_DIR: '/env/so101' }).modelDir, '/env/so101');
  assert.equal(built(base, (p) => !p.includes('model')).modelDir, '');
  let env;
  const spawn = (cmd, args, options) => { env = options.env; return { stdout: { on() {} }, stderr: { on() {} }, on() {} }; };
  const program = built(base, () => true); program.spawn = spawn; program._spawn(['--list'], () => {});
  assert.equal(env.VISTA_SO101_MODEL_DIR, program.modelDir);
  const bare = built(base, (p) => !p.includes('model')); bare.spawn = spawn; bare._spawn(['--list'], () => {});
  assert.equal('VISTA_SO101_MODEL_DIR' in env, false);
});

test('a claim the server refuses is shown in words, never as a traceback', async () => {
  const { resultText } = await import('../renderer/program-panel-model.mjs');
  for (const code of ['SUBMISSION_CHANGED', 'STUDENT_NOT_ACTIVE', 'SUBMISSION_SUPERSEDED', 'ROBOT_BUSY', 'NOT_CLAIMABLE', 'LAB_SESSION_REQUIRED']) assert.notEqual(resultText(code), code, code);
  // a current agent reports the code itself
  const current = rig(); await current.run.list(); current.run.start(ID);
  current.spawned.at(-1).say({ type: 'result', state: 'NOT_STARTED', code: 'SUBMISSION_CHANGED' }); current.spawned.at(-1).emit('exit', 0);
  assert.deepEqual([current.run.status().last.state, current.run.status().last.code], ['NOT_STARTED', 'SUBMISSION_CHANGED']);
  // an older installed agent ends with a traceback
  const older = rig(); await older.run.list(); older.run.start(ID);
  older.spawned.at(-1).stderr.emit('data', Buffer.from('Traceback ...\nvista_edge.agent.ApiError: HTTP 409\n')); older.spawned.at(-1).emit('exit', 1);
  const last = older.run.status().last;
  assert.deepEqual([last.state, last.code, last.detail], ['NOT_STARTED', 'CLAIM_REFUSED', '']);
  assert.equal(older.arbiter.owner, OWNERS.NONE);
});

test('a failed queue listing is an error with its cause, never an empty list, and it is logged', async () => {
  const cases = [
    [{ say: { type: 'list_error', status: 401 } }, 'program_list_auth'],
    [{ say: { type: 'list_error', status: 429 } }, 'program_list_rate_limited'],
    [{ say: { type: 'list_error', status: 503 } }, 'program_list_http_503'],
    [{ err: 'Traceback…\nurllib.error.URLError: <urlopen error [Errno 111] Connection refused>\n' }, 'program_list_offline'],
    [{ err: 'RuntimeError: the approved queue has more pages than this station reads\n' }, 'program_list_pagination'],
    [{ err: 'vista_edge.agent.ApiError: HTTP 403\n' }, 'program_list_auth'],
    [{ err: 'boom\n' }, 'program_list_failed'],
    [{ code: 0 }, 'program_list_failed'],                                   // exited cleanly without a list: not "nothing waiting"
  ];
  for (const [behaviour, expected] of cases) {
    const events = [];
    const spawn = () => {
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => {
        if (behaviour.say) child.stdout.emit('data', Buffer.from(`${JSON.stringify(behaviour.say)}\n`));
        if (behaviour.err) child.stderr.emit('data', Buffer.from(behaviour.err));
        child.emit('exit', behaviour.code ?? 1);
      });
      return child;
    };
    const run = new ProgramExecution({ python: 'py', agentDir: '/a', identity: '/i', arbiter: new HardwareArbiter(), spawn, log: (e) => events.push(e) });
    await assert.rejects(run.list(), { message: expected });
    assert.deepEqual([events.at(-1).event, events.at(-1).code], ['program_list_failed', expected]);
  }
});

test('a hung Edge agent times out and is killed; a later successful listing logs the count', async () => {
  const events = []; let killed = 0;
  const spawn = () => { const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => { killed += 1; }; return child; };
  const run = new ProgramExecution({ python: 'py', agentDir: '/a', identity: '/i', arbiter: new HardwareArbiter(), spawn, log: (e) => events.push(e), listTimeoutMs: 20 });
  const keepAlive = setTimeout(() => {}, 1000);
  await assert.rejects(run.list(), { message: 'program_list_timeout' });
  clearTimeout(keepAlive);
  assert.equal(killed, 1);
  const ok = rig({ log: (e) => events.push(e) });
  await ok.run.list();
  assert.deepEqual([events.at(-1).event, events.at(-1).count], ['program_list', 1]);
});

test('the Operator is told which problem it is', async () => {
  const { listProblem } = await import('../renderer/program-panel-model.mjs');
  const kind = (message) => listProblem(new Error(`Error invoking remote method 'program:list': Error: ${message}`)).kind;
  assert.match(kind('operator_required'), /Operator đã hết hạn/);
  assert.match(kind('program_list_offline'), /Không kết nối được/);
  assert.match(kind('station_inconsistent:edge_identity_unverifiable'), /Không kết nối được/);
  assert.match(kind('program_list_auth'), /bị từ chối/);
  assert.match(kind('program_list_http_500'), /Máy chủ trả lỗi/);
  assert.match(kind('program_list_pagination'), /nhiều trang/);
  assert.match(kind('program_list_timeout'), /Quá thời gian/);
  assert.match(kind('station_inconsistent:edge_identity_wrong_school'), /Cấu hình trạm/);
  assert.match(kind('program_list_failed'), /Không tải được/);
});
