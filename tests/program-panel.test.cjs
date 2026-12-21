'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const program = { id: 'abcdef12', valid: true, physical: false, startBefore: new Date(Date.now() + 60000).toISOString(), planSha256: 'a'.repeat(64),
  context: { studentName: 'An', studentCode: 'S1', courseTitle: 'Robotics', classroomName: '10A', assignmentTitle: 'Reach', versionNumber: 2, sourceSha256: 'b'.repeat(64),
    robot: { name: 'Rig', serialNo: 'X1', model: 'SO-101' }, approvedBy: 'Teacher', simulation: { ok: true, engine: 'mujoco', collisions: 0 } } };

test('the Operator sees student, class, assignment, version, robot, simulation, approval and mode', async () => {
  const { programFacts } = await import('../renderer/program-panel-model.mjs');
  const text = programFacts(program).map((row) => row.join(' ')).join('\n');
  for (const part of ['Mã lệnh abcdef12', 'An · S1', 'Robotics / 10A', 'Reach', 'phiên bản 2', 'Rig · X1 · SO-101', 'ĐẠT (mujoco, va chạm 0)', 'Teacher', 'Follower giả']) assert.ok(text.includes(part), part);
  assert.ok(programFacts({ ...program, physical: true, context: { ...program.context, simulation: null } }).map((r) => r.join(' ')).join('\n').includes('KHÔNG CÓ bằng chứng'));
});

test('the pose check tells the Operator which joints to move by hand', async () => {
  const { preflightText } = await import('../renderer/program-panel-model.mjs');
  assert.match(preflightText({ ok: false, away: { shoulder_lift: -102 } }), /shoulder_lift -102.*không tự di chuyển/);
  assert.match(preflightText({ ok: true, tolerance: 3 }), /ĐẠT/);
});

test('Start is blocked for an invalid, unexplained, expired, busy or uncommissioned program', async () => {
  const { startBlocker } = await import('../renderer/program-panel-model.mjs');
  assert.equal(startBlocker(program, {}), '');
  for (const [item, options] of [[{ ...program, valid: false }, {}], [{ ...program, context: null }, {}], [program, { running: 'x' }],
    [{ ...program, startBefore: new Date(Date.now() - 1000).toISOString() }, {}], [{ ...program, physical: true }, { commissioned: false }]]) assert.notEqual(startBlocker(item, options), '');
  assert.equal(startBlocker({ ...program, physical: true }, { commissioned: true, readiness: { state: 'ready' } }), '');
  for (const missing of [{}, { readiness: { state: 'recheck' } }, { readiness: { state: 'expired' } }]) assert.notEqual(startBlocker({ ...program, physical: true }, { commissioned: true, ...missing }), '');
});
