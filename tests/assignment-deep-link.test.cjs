const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAssignmentDeepLink, findAssignedClassroomAssignment, createAssignmentDeepLinkQueue } = require('../assignment-deep-link');

const assignmentId = '4a8c9793-67ec-4c70-9348-9a7e8924823f';

test('accepts only the assignment UUID in the VISTA protocol URL', () => {
  assert.deepEqual(parseAssignmentDeepLink(`vista-lab://assignment/${assignmentId}`), { assignmentId });
  for (const url of [
    'https://example.test/assignment/' + assignmentId,
    `vista-lab://assignment/${assignmentId}?token=secret`,
    `vista-lab://assignment/${assignmentId}#secret`,
    `vista-lab://assignment/../${assignmentId}`,
    `vista-lab://other/${assignmentId}`,
    'vista-lab://assignment/not-a-uuid',
  ]) assert.equal(parseAssignmentDeepLink(url), null, url);
});

test('queues a link until the renderer is ready and coalesces duplicate launches', () => {
  const delivered = [];
  const queue = createAssignmentDeepLinkQueue((id) => delivered.push(id));
  assert.equal(queue.enqueue(`vista-lab://assignment/${assignmentId}`), true);
  assert.equal(queue.enqueue(`vista-lab://assignment/${assignmentId}`), false);
  assert.deepEqual(delivered, []);
  queue.setReady();
  assert.deepEqual(delivered, [assignmentId]);
  assert.equal(queue.enqueue('vista-lab://assignment/invalid'), false);
});

test('resolves only an assignment present in the authenticated learner response', () => {
  const assigned = { classroom_assignment_id: assignmentId, title: 'Pick and place' };
  assert.equal(findAssignedClassroomAssignment(assignmentId, { labs: [assigned] }), assigned);
  assert.equal(findAssignedClassroomAssignment(assignmentId, { labs: [] }), null);
  assert.equal(findAssignedClassroomAssignment('00000000-0000-4000-8000-000000000001', { labs: [assigned] }), null);
});
