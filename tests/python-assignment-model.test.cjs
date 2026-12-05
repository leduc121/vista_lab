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
