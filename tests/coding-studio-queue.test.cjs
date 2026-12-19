'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readApprovedQueue } = require('../station-api.js');

const assignment = { id: 'e1', sourceType: 'ASSIGNMENT', submissionId: 's1', valid: true, physical: false, planSha256: 'a'.repeat(64),
  context: { studentName: 'An', studentCode: 'S1', courseTitle: 'Robotics', classroomName: '10A', assignmentTitle: 'Reach', versionNumber: 2, sourceSha256: 'b'.repeat(64), simulation: { ok: true, engine: 'mujoco' } } };
const coding = { id: 'e2abcdef', sourceType: 'CODING_STUDIO', codingStudioRequestId: 'q1xxxxxx', submissionId: null, valid: true, physical: true, planSha256: 'c'.repeat(64), startBefore: new Date(Date.now() + 60000).toISOString(),
  context: { sourceType: 'CODING_STUDIO', studentName: 'Binh', studentCode: 'S2', classroomName: '10A', programTitle: 'Wave the arm', programDescription: 'my demo', language: 'blockly', sourceSha256: 'd'.repeat(64),
    assignmentTitle: null, courseTitle: null, instructorReview: { status: 'REVIEWED', score: 88, scoreMax: 100, revisionNumber: 2 }, robot: { name: 'Rig', serialNo: 'X1' }, approvedBy: 'Ms Lan', simulation: { ok: true, engine: 'mujoco' } } };

test('the station asks the server for BOTH kinds of approved program, on every page of the queue', async () => {
  const calls = [];
  await readApprovedQueue(async (url) => { calls.push(url); return { executions: [], nextCursor: null }; }, 'https://api.test/devices/me/robot-executions');
  assert.ok(calls.length >= 1 && calls.every((u) => new URL(u).searchParams.get('sources') === 'ASSIGNMENT,CODING_STUDIO'));
});

test('an Assignment item reads as before and a Coding Studio item has its own fields, never undefined or null text', async () => {
  const m = await import('../renderer/program-panel-model.mjs');
  assert.equal(m.sourceOf(assignment), 'ASSIGNMENT'); assert.equal(m.sourceOf(coding), 'CODING_STUDIO'); assert.equal(m.sourceOf({ id: 'old' }), 'ASSIGNMENT');   // an older server's row stays an Assignment
  assert.equal(m.titleOf(assignment), 'Reach'); assert.equal(m.titleOf(coding), 'Wave the arm'); assert.equal(m.titleOf({ id: 'x', context: {} }), 'Chương trình');
  const a = m.programFacts(assignment).map((r) => r.join(' ')).join('\n');
  assert.ok(a.includes('Reach') && a.includes('Robotics / 10A'));
  const c = m.programFacts(coding).map((r) => r.join(' ')).join('\n');
  for (const part of ['Coding Studio', 'Wave the arm', 'my demo', 'Blockly', 'Binh · S2', '10A', 'Đã nhận xét · 88/100', 'ROBOT THẬT', 'ĐẠT (mujoco)', 'Ms Lan', 'dddddddddddd']) assert.ok(c.includes(part), part);
  assert.ok(!/undefined|null|NaN/.test(c) && !c.includes('Bài tập'));
});

test('the source filter splits the queue and the history', async () => {
  const m = await import('../renderer/program-panel-model.mjs');
  const all = [assignment, coding];
  assert.deepEqual(all.filter((p) => m.matchesSource(p, 'all')).map((p) => p.id), ['e1', 'e2abcdef']);
  assert.deepEqual(all.filter((p) => m.matchesSource(p, 'assignment')).map((p) => p.id), ['e1']);
  assert.deepEqual(all.filter((p) => m.matchesSource(p, 'coding_studio')).map((p) => p.id), ['e2abcdef']);
  const run = m.sessionRun({ id: 'e2abcdef', state: 'COMPLETED', physical: false, sourceType: 'CODING_STUDIO', context: coding.context, plan: { steps: [] } });
  assert.equal(run.sourceType, 'CODING_STUDIO'); assert.equal(run.programTitle, 'Wave the arm'); assert.equal(m.titleOf(run), 'Wave the arm');
});

test('a Coding Studio program is started under the same gates as any other', async () => {
  const { startBlocker } = await import('../renderer/program-panel-model.mjs');
  assert.notEqual(startBlocker(coding, { commissioned: true, posed: false, supported: true }), '');
  assert.notEqual(startBlocker(coding, { commissioned: false, posed: true, supported: true }), '');
  assert.equal(startBlocker(coding, { commissioned: true, posed: true, supported: true }), '');
  assert.notEqual(startBlocker({ ...coding, context: null }, { commissioned: true, posed: true, supported: true }), '');
});

test('the Edge listing process is told which kinds this Desktop can show; an Edge that ignores it keeps listing assignments only', () => {
  const { ProgramExecution } = require('../program-execution.js');
  let env;
  const spawn = (cmd, args, options) => { env = options.env; return { stdout: { on() {} }, stderr: { on() {} }, on() {}, once() {} }; };
  const x = new ProgramExecution({ python: 'py', agentDir: '/a', identity: '/i', arbiter: {}, spawn });
  x._spawn(['--list'], () => {});
  assert.equal(env.VISTA_QUEUE_SOURCES, 'ASSIGNMENT,CODING_STUDIO');
});
