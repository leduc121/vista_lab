const test = require('node:test');
const assert = require('node:assert/strict');

test('Python workspace restores the Backend draft before any local convenience copy', async () => {
  const { restorePythonSource } = await import('../renderer/python-assignment-model.mjs');
  assert.equal(restorePythonSource({ source: 'backend' }, { source: 'local' }, 'starter'), 'backend');
  assert.equal(restorePythonSource({}, { source: 'local' }, 'starter'), 'local');
  assert.equal(restorePythonSource({}, {}, 'starter'), 'starter');
});

test('only completed unsubmitted jobs can be submitted from an editable attempt', async () => {
  const { canSubmitPythonJob } = await import('../renderer/python-assignment-model.mjs');
  assert.equal(canSubmitPythonJob({ state: 'COMPLETED' }), true);
  assert.equal(canSubmitPythonJob({ state: 'COMPLETED', submission: { submissionId: 's1' } }), false);
  assert.equal(canSubmitPythonJob({ state: 'SIMULATING' }), false);
  assert.equal(canSubmitPythonJob({ state: 'COMPLETED' }, true), false);
});

test('a lab opened from a /me/learning row gets its organization and class from the Python assignment list', async () => {
  const { withClassContext, pythonJobRequest } = await import('../renderer/python-assignment-model.mjs');
  const fromMyLearning = { id: 'ca1', classroom_id: 'class1', courseTitle: 'Robotics' };
  const lab = withClassContext(fromMyLearning, [{ classroomAssignmentId: 'other', organizationId: 'x', classroomId: 'y' }, { classroomAssignmentId: 'ca1', organizationId: 'org1', classroomId: 'class1' }], 'ca1');
  assert.equal(pythonJobRequest(lab, {}, 'robot.home()', 'key-12345678', 'Lesson').organizationId, 'org1');
  assert.throws(() => pythonJobRequest(withClassContext(fromMyLearning, [], 'ca1'), {}, 'robot.home()', 'key-12345678', 'Lesson'), /missing its authorized class context/);
});

test('Simulation payload is bound to the opened classroom assignment and carries no credentials', async () => {
  const { pythonJobRequest } = await import('../renderer/python-assignment-model.mjs');
  const payload = pythonJobRequest({ id: 'ca1', classroomId: 'class1', organizationId: 'org1', courseTitle: 'Robotics' }, { title: 'Python Lab' }, 'robot.home()', 'key-12345678', 'Pick and Place');
  assert.deepEqual(payload, { organizationId: 'org1', classroomId: 'class1', classroomAssignmentId: 'ca1', lessonRef: 'Robotics / Pick and Place', source: 'robot.home()', idempotencyKey: 'key-12345678', mode: 'simulation' });
  assert.equal('accessToken' in payload, false);
  assert.throws(() => pythonJobRequest({ id: 'ca1' }, {}, 'robot.home()', 'key-12345678', 'Lesson'), /missing its authorized class context/);
});

test('a new attempt does not show the previous attempt run as its own', async () => {
  const { jobToRestore } = await import('../renderer/python-assignment-model.mjs');
  const jobs = [{ id: 'new-failed', assignmentContext: { classroomAssignmentId: 'a' } }, { id: 'old', assignmentContext: { classroomAssignmentId: 'a' }, submission: { submissionId: 's1' } }];
  const submittedOnly = jobs.slice(1);
  assert.equal(jobToRestore(submittedOnly, { classroomAssignmentId: 'a', editable: true }), null);
  assert.equal(jobToRestore(jobs, { classroomAssignmentId: 'a', editable: true }).id, 'new-failed');
  assert.equal(jobToRestore(submittedOnly, { classroomAssignmentId: 'a', editable: false }).id, 'old');
  assert.equal(jobToRestore(jobs, { jobId: 'old', classroomAssignmentId: 'a', editable: true }).id, 'old');
});

test('a new attempt does not restore an unsubmitted run made before it started', async () => {
  const { jobToRestore } = await import('../renderer/python-assignment-model.mjs');
  const old = { id: 'old-failed', createdAt: '2026-12-05T08:00:00.000Z', assignmentContext: { classroomAssignmentId: 'a' } };
  const mine = { id: 'mine', createdAt: '2026-12-05T09:05:00.000Z', assignmentContext: { classroomAssignmentId: 'a' } };
  const attemptStartedAt = '2026-12-05T09:00:00.000Z';
  assert.equal(jobToRestore([old], { classroomAssignmentId: 'a', editable: true, attemptStartedAt }), null);
  assert.equal(jobToRestore([mine, old], { classroomAssignmentId: 'a', editable: true, attemptStartedAt }).id, 'mine');
  assert.equal(jobToRestore([old], { classroomAssignmentId: 'a', editable: false, attemptStartedAt }).id, 'old-failed');
  assert.equal(jobToRestore([old], { jobId: 'old-failed', classroomAssignmentId: 'a', editable: true, attemptStartedAt }).id, 'old-failed');
  assert.equal(jobToRestore([old], { classroomAssignmentId: 'a', editable: true }).id, 'old-failed');
});

test('a Student sees only the robot runs of this assignment submissions, and a fake follower is never called a real robot', async () => {
  const { robotRunLines } = await import('../renderer/python-assignment-model.mjs');
  const jobs = [
    { assignmentContext: { classroomAssignmentId: 'ca1' }, submission: { submissionId: 's1' } },
    { assignmentContext: { classroomAssignmentId: 'other' }, submission: { submissionId: 's2' } },
    { assignmentContext: { classroomAssignmentId: 'ca1' } },
  ];
  const run = (over) => ({ id: 'abcdef123456', submissionId: 's1', state: 'COMPLETED', engine: 'fake-follower', physical: false, stepsDone: 2, resultCode: null, createdAt: '2026-12-06T01:00:00Z', ...over });
  const lines = robotRunLines([run(), run({ submissionId: 's2' }), run({ id: 'fedcba654321', state: 'APPROVED', engine: null, physical: true, stepsDone: null })], jobs, 'ca1');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /abcdef12 · COMPLETED · fake follower \(no real robot moved\) · 2 steps/);
  assert.match(lines[1], /fedcba65 · APPROVED · approved for the REAL robot/);
  assert.deepEqual(robotRunLines(null, jobs, 'ca1'), []);
});
