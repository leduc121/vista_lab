'use strict';
// The AI panel's one-control flow and the calibration panel, against a fake bridge in jsdom: no Electron, no robot. The panel source is bundled as it ships.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const esbuild = require('esbuild');

let bundle;
async function load() {
  if (!bundle) bundle = (await esbuild.build({ entryPoints: [path.join(__dirname, '../renderer/ai-panel.js')], bundle: true, format: 'cjs', write: false, platform: 'node', external: ['three', 'urdf-loader', 'three/addons/*'],
    logLevel: 'silent', plugins: [{ name: 'twin-stub', setup: (b) => b.onResolve({ filter: /twin-viewer\.js$/ }, () => ({ path: path.join(__dirname, 'fixtures-twin-stub.cjs') })) }] })).outputFiles[0].text;
  return bundle;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function mount({ calibration = null, commissioned = true, plan = { planId: 'plan-1', trajectory: [{ t: 0, joints: [0, 0, 0, 0, 0], gripper: 10, phase: 'start' }], physicalBlockers: [], detections: [] }, pointDelay = 30, pointFails = false, storage = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true, url: 'http://localhost/' });
  const { window } = dom;
  for (const [k, v] of Object.entries(storage)) window.localStorage.setItem(k, v);
  for (const [k, v] of Object.entries({ window, document: window.document, localStorage: window.localStorage, Node: window.Node, navigator: window.navigator })) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  window.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => ({ width: 10 }), set: () => true });
  window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,AA==';
  const calls = { point: 0, undo: 0, reset: 0, begin: 0, save: [], plan: 0, start: [], pose: 0 };
  const status = { runtime: { ready: true, lerobot: '0', torch: '0', gpu: 'x' }, models: [], samples: [], tasks: {}, calibration, yolo: false, robot: { commissioned } };
  const bridge = {
    aiStatus: async () => status, aiModels: async () => ({ models: [] }), onAiProgress: () => () => {}, aiRunStatus: async () => ({ running: false }), aiDetect: async () => ({ detections: [] }), aiDetectStop: async () => ({}),
    aiPose: async () => { calls.pose += 1; return { pose: [0, 0, 0, 0, 0, 0] }; },
    aiCalibrationBegin: async () => { calls.begin += 1; return {}; },
    aiCalibrationPoint: async (pixel, index) => { calls.point += 1; (calls.args ||= []).push([pixel, index]); await wait(pointDelay); if (pointFails) throw new Error('ai:DUPLICATE_POINT:Robot chưa di chuyển'); return { points: calls.point, timing: { checkMs: 10, readMs: 20 } }; },
    aiCalibrationUndo: async () => { calls.undo += 1; return {}; }, aiCalibrationReset: async () => { calls.reset += 1; return {}; },
    aiCalibrationSave: async (r) => { calls.save.push(r); status.calibration = { points: 5, rmsMm: 2.1, checkMm: 3.2, hasTray: true, zSpreadMm: 28, report: [{ label: '1', xyzMm: [200, 10, 5], tiltDeg: 10, errMm: 1 }, { label: '2', xyzMm: [210, -40, 30], tiltDeg: 40, errMm: 9 }, { label: '3', xyzMm: [180, 0, 8], tiltDeg: 12, errMm: 2 }, { label: '4', xyzMm: [190, 30, 7], tiltDeg: 11, errMm: 2 }, { label: 'K', xyzMm: [195, 5, 6], tiltDeg: 9, errMm: 3 }] }; return { calibration: { rmsMm: 2.1, checkMm: 3.2, zSpreadMm: 28 } }; },
    aiPlan: async () => { calls.plan += 1; await wait(20); return plan; }, aiStart: async (id, s) => { calls.start.push([id, s]); return {}; }, aiStop: async () => ({}), aiCancel: async () => ({}),
  };
  const { h } = (() => { const document = window.document, Node = window.Node;
    return { h(tag, attrs = {}, ...kids) { const el = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (v === true) el.setAttribute(k, ''); else if (v !== false && v != null) el.setAttribute(k, v); }
      for (const k of kids.flat()) if (k !== false && k != null) el.append(k instanceof Node ? k : document.createTextNode(k)); return el; } }; })();
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', await load())(mod, mod.exports, (id) => { if (id.includes('twin')) return {}; throw new Error(id); });
  const host = window.document.getElementById('host'), disposers = [];
  mod.exports.mountAiTask({ h, bridge, host, onDispose: (fn) => disposers.push(fn) });
  await wait(200);
  const $ = (id) => host.querySelector(`[data-testid="${id}"]`);
  return { window, host, calls, $, dispose: () => disposers.forEach((fn) => fn()) };
}
const click = (window, el, init = {}) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, ...init }));
const typeOf = (window, el, text) => { el.value = text; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
const canvas = (ui) => { const c = ui.$('ai-canvas-top'); c.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 480 }); return c; };
const flush = () => wait(120);

test('Run in simulation plans once and never starts the robot', async () => {
  const ui = await mount();
  typeOf(ui.window, ui.$('ai-prompt'), 'Pick up the red block.');
  assert.equal(ui.$('ai-run-button').disabled, false);
  click(ui.window, ui.$('ai-run-button')); click(ui.window, ui.$('ai-run-button'));
  await flush();
  assert.equal(ui.calls.plan, 1);
  assert.equal(ui.calls.start.length, 0);
  ui.dispose();
});

test('Run in real mode plans, then starts exactly once; a second click during the run is ignored', async () => {
  const ui = await mount({ calibration: { points: 5, rmsMm: 2, hasTray: true } });
  typeOf(ui.window, ui.$('ai-prompt'), 'Pick up the red block and place it in the tray.');
  click(ui.window, ui.$('ai-mode-real'));
  click(ui.window, ui.$('ai-run-button')); click(ui.window, ui.$('ai-run-button'));
  await flush();
  assert.equal(ui.calls.plan, 1);
  assert.deepEqual(ui.calls.start, [['plan-1', true]]);
  assert.equal(ui.calls.pose >= 1, true);            // the pose is read automatically before the plan
  click(ui.window, ui.$('ai-run-button')); await flush();
  assert.equal(ui.calls.start.length, 1);           // plan consumed, the run is in progress: nothing new starts
  ui.dispose();
});

test('Run in real mode with a blocker, no calibration, or no measured heights never starts and sends the user to the setup', async () => {
  let ui = await mount({ calibration: { points: 5, rmsMm: 2, hasTray: true }, plan: { planId: 'p', trajectory: [{ t: 0, joints: [0, 0, 0, 0, 0], gripper: 1, phase: 'start' }], physicalBlockers: ['Chưa đọc tư thế thật của robot.'], detections: [] } });
  typeOf(ui.window, ui.$('ai-prompt'), 'Pick up the red block.'); click(ui.window, ui.$('ai-mode-real')); click(ui.window, ui.$('ai-run-button')); await flush();
  assert.equal(ui.calls.start.length, 0); assert.match(ui.$('ai-error').textContent, /Chưa đọc tư thế/);
  ui.dispose();
  ui = await mount({ calibration: null });
  typeOf(ui.window, ui.$('ai-prompt'), 'Pick up the red block.'); click(ui.window, ui.$('ai-mode-real')); click(ui.window, ui.$('ai-run-button')); await flush();
  assert.equal(ui.calls.plan, 0); assert.equal(ui.$('ai-setup').open, true); assert.match(ui.$('ai-error').textContent, /calibration camera/);
  ui.dispose();
  ui = await mount({ calibration: { points: 5, rmsMm: 2, hasTray: true } });
  typeOf(ui.window, ui.$('ai-prompt'), 'Pick up the halogen bulb and place it in the egg tray.'); click(ui.window, ui.$('ai-mode-real')); click(ui.window, ui.$('ai-run-button')); await flush();
  assert.equal(ui.calls.plan, 0); assert.equal(ui.calls.start.length, 0); assert.match(ui.$('ai-error').textContent, /chiều cao/i);
  ui.dispose();
});

test('typing a prompt, Enter alone and opening the panel never run anything; Ctrl+Enter is an explicit send', async () => {
  const ui = await mount();
  const prompt = ui.$('ai-prompt');
  typeOf(ui.window, prompt, 'Pick up the red block.');
  prompt.dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await flush();
  assert.equal(ui.calls.plan, 0); assert.equal(ui.calls.start.length, 0);
  prompt.dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })); await flush();
  assert.equal(ui.calls.plan, 1); assert.equal(ui.calls.start.length, 0);       // simulation mode
  ui.dispose();
});

test('calibration: marker at once, one request at a time, a point counts only when recorded, then 4 + check + tray + save', async () => {
  const ui = await mount();
  click(ui.window, ui.$('ai-setup').querySelector('summary'));
  ui.$('ai-setup').open = true;
  click(ui.window, ui.$('ai-calibrate')); await flush();
  assert.equal(ui.calls.begin, 1); assert.equal(ui.$('ai-calpanel').hidden, false);
  const c = canvas(ui);
  click(ui.window, c, { clientX: 100, clientY: 100 }); click(ui.window, c, { clientX: 200, clientY: 100 }); click(ui.window, c, { clientX: 300, clientY: 100 });   // three fast clicks
  assert.match(ui.$('ai-calpanel').textContent, /Đang đọc/);                    // loading shows immediately
  await wait(80);
  assert.equal(ui.calls.point, 1);                                                // the others were dropped, not queued
  assert.equal(ui.$('ai-calpanel').querySelectorAll('.done').length, 1);
  for (const [x, y] of [[500, 100], [500, 400], [100, 400]]) { click(ui.window, c, { clientX: x, clientY: y }); await wait(80); }
  assert.equal(ui.$('ai-calpanel').querySelectorAll('.done').length, 4);
  click(ui.window, c, { clientX: 300, clientY: 250 }); await wait(80);            // check point
  click(ui.window, c, { clientX: 520, clientY: 300 }); await wait(10);            // tray (no robot read)
  assert.equal(ui.calls.point, 5);
  assert.match(ui.$('ai-calpanel').textContent, /Lưu calibration/);
  [...ui.$('ai-calpanel').querySelectorAll('button')].find((b) => /Lưu/.test(b.textContent)).click(); await flush();
  assert.equal(ui.calls.save.length, 1); assert.deepEqual(ui.calls.save[0].trayPixel.map(Math.round), [520, 300]);
  assert.equal(ui.$('ai-calpanel').hidden, true);
  assert.match(ui.$('ai-setup').querySelector('summary').textContent, /đầy đủ|chiều cao/);
  ui.dispose();
});

test('calibration: a refused point leaves the count unchanged and can be retried; Undo and Reset use one request each', async () => {
  const ui = await mount({ pointFails: true });
  click(ui.window, ui.$('ai-calibrate')); await flush();
  const c = canvas(ui);
  click(ui.window, c, { clientX: 100, clientY: 100 }); await wait(80);
  assert.equal(ui.$('ai-calpanel').querySelectorAll('.done').length, 0);
  assert.match(ui.$('ai-calpanel').textContent, /Robot chưa di chuyển/);
  click(ui.window, c, { clientX: 100, clientY: 100 }); await wait(80);
  assert.equal(ui.calls.point, 2);                                                // Retry = click again
  ui.dispose();
});

test('set up once: prompt, heights, detector and the camera exposure come back when the app reopens', async () => {
  const first = await mount();
  typeOf(first.window, first.$('ai-prompt'), 'Pick up the halogen bulb and place it in the egg tray.');
  const grasp = first.$('ai-grasp-height'), place = first.$('ai-place-height');
  grasp.value = '38'; grasp.dispatchEvent(new first.window.Event('change', { bubbles: true }));
  place.value = '72'; place.dispatchEvent(new first.window.Event('change', { bubbles: true }));
  await flush();
  const kept = Object.fromEntries(Object.keys(first.window.localStorage).map((k) => [k, first.window.localStorage.getItem(k)]));
  first.dispose();
  const second = await mount({ storage: kept, calibration: { points: 5, rmsMm: 2, hasTray: true } });
  assert.equal(second.$('ai-prompt').value, 'Pick up the halogen bulb and place it in the egg tray.');
  assert.equal(second.$('ai-grasp-height').value, '38'); assert.equal(second.$('ai-place-height').value, '72');
  assert.match(second.$('ai-setup').querySelector('summary').textContent, /đầy đủ/);      // nothing to enter again
  assert.equal(second.$('ai-setup').open, false);                                           // and collapsed
  second.dispose();
});

test('calibration: the panel sits below the camera (never over it), clicks map to image pixels at any display size, and one point can be re-recorded alone', async () => {
  const ui = await mount();
  click(ui.window, ui.$('ai-calibrate')); await flush();
  const view = ui.host.querySelector('.ai-view');
  assert.equal(view.contains(ui.$('ai-calpanel')), false);                         // not an overlay on the picture
  const c = ui.$('ai-canvas-top');
  c.getBoundingClientRect = () => ({ left: 100, top: 50, width: 320, height: 240 });  // the picture is shown at half size
  click(ui.window, c, { clientX: 100 + 160, clientY: 50 + 120 }); await wait(80);      // the centre of the displayed picture
  assert.deepEqual(ui.calls.args[0][0].map(Math.round), [320, 240]);                // = the centre pixel of the 640x480 frame
  click(ui.window, c, { clientX: 100, clientY: 50 }); await wait(80);                 // the top-left corner of the picture is clickable
  assert.deepEqual(ui.calls.args[1][0].map(Math.round), [0, 0]);
  for (const [x, y] of [[500, 100], [500, 400]]) { click(ui.window, c, { clientX: 100 + x / 2, clientY: 50 + y / 2 }); await wait(80); }
  const chips = [...ui.$('ai-calpanel').querySelectorAll('.ai-calsteps button')];
  chips[1].click(); await wait(10);                                                    // point 2 only
  click(ui.window, c, { clientX: 100 + 150, clientY: 50 + 40 }); await wait(80);
  assert.equal(ui.calls.args.at(-1)[1], 1);                                           // replaced index 1, nothing else redone
  assert.equal(ui.$('ai-calpanel').querySelectorAll('.done').length, 4);
  assert.equal(ui.calls.reset, 0);
  ui.dispose();
});

test('calibration: 4 points can already be saved, a 28 mm height spread is shown not refused, each point has its row, and one point can be re-opened after saving', async () => {
  const ui = await mount();
  click(ui.window, ui.$('ai-calibrate')); await flush();
  const c = canvas(ui);
  for (const [x, y] of [[100, 100], [500, 100], [500, 400], [100, 400]]) { click(ui.window, c, { clientX: x, clientY: y }); await wait(80); }
  const save = [...ui.$('ai-calpanel').querySelectorAll('button')].find((b) => /Lưu/.test(b.textContent));
  assert.ok(save && !save.disabled, 'Save is available with 4 points');
  save.click(); await flush();
  assert.equal(ui.calls.save.length, 1);
  const rows = ui.$('ai-report').querySelectorAll('tbody tr');
  assert.equal(rows.length, 5);
  assert.equal(ui.$('ai-report').querySelectorAll('tr.worst').length, 1);                // the worst point is marked, nothing is cut off
  assert.match(ui.$('ai-report').textContent, /28 mm/);
  click(ui.window, ui.$('ai-calibrate-edit')); await flush();
  assert.equal(ui.$('ai-calpanel').hidden, false);                                         // the points are back, nothing recorded again
  assert.equal(ui.calls.point, 4);
  ui.dispose();
});

test('Run in simulation plays the whole trajectory on the Digital Twin by itself, phase by phase, to the last waypoint', async () => {
  globalThis.__twinPoses = [];
  const phases = ['start', 'approach', 'descend', 'grasp', 'lift', 'transfer', 'lower', 'release', 'retreat', 'return'];
  const trajectory = phases.flatMap((phase, i) => [0, 1].map((k) => ({ t: (i * 2 + k) * 0.05, joints: [i, i * 2, -i, k, 0], gripper: 10 + i, phase })));
  const ui = await mount({ plan: { planId: 'plan-sim', trajectory, physicalBlockers: [], detections: [], summary: { durationSeconds: 1 } } });
  typeOf(ui.window, ui.$('ai-prompt'), 'Pick up the halogen bulb and place it in the egg tray.');
  click(ui.window, ui.$('ai-run-button'));
  const note = () => [...ui.host.querySelectorAll('.ai-twin-note')].map((n) => n.textContent).join(' ');
  for (let i = 0; i < 60 && !/hết/.test(note()); i += 1) await wait(100);
  assert.match(note(), /hết/, 'the Twin must reach the end of the trajectory without any further click');
  assert.equal(ui.calls.start.length, 0, 'a simulation never starts the robot');
  const shown = globalThis.__twinPoses.filter((p) => p.length);
  assert.deepEqual(shown.at(-1).slice(0, 4), [9, 18, -9, 1], 'the last pose shown is the last waypoint');
  assert.ok(shown.length >= 5, 'the Twin is shown moving through the plan, not just its end');
  ui.dispose();
});
