const test = require('node:test');
const assert = require('node:assert/strict');
const { readApprovedQueue } = require('../station-api.js');

const row = (n) => ({ id: `e${n}`, submissionId: `s${n}` });

test('reads every page of the approved-programs queue, once each, in order', async () => {
  const calls = [];
  const pages = { '': { executions: [row(1), row(2)], nextCursor: 'c1' }, c1: { executions: [row(3), row(2)], nextCursor: 'c2' }, c2: { executions: [row(4)], nextCursor: null } };
  const queue = await readApprovedQueue(async (url) => { calls.push(url); const cursor = new URL(url).searchParams.get('cursor') || ''; return pages[cursor]; }, 'https://api.test/devices/me/robot-executions');
  assert.deepEqual(queue.map((e) => e.id), ['e1', 'e2', 'e3', 'e4']);   // the row repeated across pages is kept once
  assert.equal(calls.length, 3);
  assert.ok(calls.every((u) => u.includes('limit=50')));
});

test('an empty queue is an empty list, and a server answer without rows is tolerated', async () => {
  assert.deepEqual(await readApprovedQueue(async () => ({ executions: [], nextCursor: null }), 'https://api.test/x'), []);
  assert.deepEqual(await readApprovedQueue(async () => ({}), 'https://api.test/x'), []);
});

test('a server that never stops paging is cut off instead of looping forever', async () => {
  let n = 0;
  const queue = await readApprovedQueue(async () => { n += 1; return { executions: [row(n)], nextCursor: `c${n}` }; }, 'https://api.test/x');
  assert.equal(n, 40); assert.equal(queue.length, 40);
});

test('an error on a later page is raised, never a silently shorter queue', async () => {
  let n = 0;
  await assert.rejects(readApprovedQueue(async () => { n += 1; if (n === 2) throw new Error('503'); return { executions: [row(n)], nextCursor: 'more' }; }, 'https://api.test/x'), /503/);
});
