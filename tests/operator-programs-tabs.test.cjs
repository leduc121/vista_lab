'use strict';
// Robot Programs: three tabs, counts that follow the filters, and "never ran" kept apart from a failed execution. Rendered in jsdom against a fake bridge.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const esbuild = require('esbuild');

const STUB = { name: 'twin-stub', setup: (b) => b.onResolve({ filter: /twin-viewer\.js$/ }, () => ({ path: path.join(__dirname, 'fixtures-twin-stub.cjs') })) };
const build = async (file) => {
  const out = (await esbuild.build({ entryPoints: [path.join(__dirname, '../renderer', file)], bundle: true, format: 'cjs', write: false, platform: 'node', logLevel: 'silent', plugins: [STUB] })).outputFiles[0].text;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, require);
  return mod.exports;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const later = new Date(Date.now() + 3600e3).toISOString();
const context = (n, classroomName, extra = {}) => ({ studentName: `Student ${n}`, studentCode: `SE${n}`, classroomName, assignmentTitle: `Assignment ${n}`, ...extra });
const run = (id, state, classroomName, patch = {}) => ({ id, state, physical: true, started: true, resultCode: null, plan: { steps: [] }, createdAt: '2026-12-19T01:00:00Z', finishedAt: '2026-12-19T02:00:00Z', context: context(id, classroomName), ...patch });

test('which tab a run belongs to', async () => {
  const { runBucket, mergeRuns } = await build('program-panel-model.mjs');
  assert.equal(runBucket({ state: 'RUNNING' }), 'waiting');
  assert.equal(runBucket({ state: 'COMPLETED' }), 'completed');
  for (const state of ['FAILED', 'STOPPED', 'TIMED_OUT', 'CANCELLED']) assert.equal(runBucket({ state, started: true }), 'failed');
  assert.equal(runBucket({ state: 'TIMED_OUT', code: 'NOT_STARTED_IN_TIME' }), 'skipped');
  assert.equal(runBucket({ state: 'CANCELLED', code: 'REVIEW_REVOKED', started: false }), 'skipped');
  assert.equal(runBucket({ state: 'CANCELLED' }), 'skipped');
  // the history row wins over the open-session row of the same execution, and nothing is listed twice
  const merged = mergeRuns({ session: { available: true, executions: [run('a', 'COMPLETED', 'C1', { started: undefined })], history: [run('a', 'COMPLETED', 'C1')] } });
  assert.deepEqual(merged.map((r) => [r.id, r.started]), [['a', true]]);
});

test('three tabs, real counts per class, history after the Lab Session ended', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true, url: 'http://localhost/' });
  const { window } = dom;
  for (const [k, v] of Object.entries({ window, document: window.document, Node: window.Node })) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  const { programsView } = await build('operator-programs.js');
  const h = (tag, attrs = {}, ...kids) => { const el = window.document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (v === true) el.setAttribute(k, ''); else if (v !== false && v != null) el.setAttribute(k, v); }
    for (const k of kids.flat()) if (k !== false && k != null) el.append(k instanceof window.Node ? k : window.document.createTextNode(k)); return el; };
  const pending = [{ id: 'p1', valid: true, physical: false, steps: [], startBefore: later, context: context(1, 'C1') }, { id: 'p2', valid: true, physical: true, steps: [], startBefore: later, sourceType: 'CODING_STUDIO', context: context(2, 'C2', { programTitle: 'My program' }) }];
  const bridge = {
    programStatus: async () => ({ enabled: true, commissioned: false, running: null, last: null, lines: [] }), programList: async () => pending, programHistory: async () => [],
    programSession: async () => ({ available: true, sessions: [], executions: [], truncated: false, history: [run('h1', 'COMPLETED', 'C1'), run('h2', 'FAILED', 'C2', { resultCode: 'TRACKING_ERROR' }), run('h3', 'TIMED_OUT', 'C1', { started: false, resultCode: 'NOT_STARTED_IN_TIME' })] }),
  };
  const sheet = window.document.getElementById('host'), timers = [], disposers = [];
  programsView({ h, bridge, sheet, every: (fn) => { fn(); timers.push(fn); }, onDispose: (fn) => disposers.push(fn) });
  await wait(100);
  const tabs = () => [...sheet.querySelectorAll('[role=tab]')];
  const labels = () => tabs().map((b) => b.textContent);
  assert.deepEqual(labels(), ['Chờ chạy (2)', 'Hoàn thành (1)', 'Thất bại (1)']);
  assert.equal(tabs()[0].getAttribute('aria-selected'), 'true');
  assert.equal(sheet.querySelectorAll('article').length, 2);
  assert.equal(sheet.querySelectorAll('article.state-pending').length, 2);

  tabs()[2].click();
  assert.equal(sheet.querySelectorAll('.program-list article.state-failed').length, 1);
  const skipped = sheet.querySelector('[data-testid=program-skipped]');
  assert.equal(skipped.querySelectorAll('article.state-skipped').length, 1);
  assert.equal(skipped.querySelectorAll('button').length, 0);

  const select = sheet.querySelector('[aria-label="Lọc theo lớp"]');
  select.value = 'C1';
  select.dispatchEvent(new window.Event('change'));
  assert.deepEqual(labels(), ['Chờ chạy (1)', 'Hoàn thành (1)', 'Thất bại (0)']);
  assert.equal(sheet.querySelector('[data-testid=program-state-none-failed]').textContent, 'Không có lượt chạy khớp bộ lọc.');
  disposers.forEach((fn) => fn());
});
