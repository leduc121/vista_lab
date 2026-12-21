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

async function mount({ calibration = null, commissioned = true, plan = { planId: 'plan-1', trajectory: [{ t: 0, joints: [0, 0, 0, 0, 0], gripper: 10, phase: 'start' }], physicalBlockers: [], detections: [] }, pointDelay = 30, pointFails = false, storage = {}, media = null, models = [], schoolModels = [], samples = [], bridgeOverrides = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true, url: 'http://localhost/' });
  const { window } = dom;
  for (const [k, v] of Object.entries(storage)) window.localStorage.setItem(k, v);
  for (const [k, v] of Object.entries({ window, document: window.document, localStorage: window.localStorage, Node: window.Node, navigator: window.navigator })) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  if (media) { window.HTMLMediaElement.prototype.play = async () => {}; Object.defineProperty(window.navigator, 'mediaDevices', { value: media, configurable: true }); }
  window.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => ({ width: 10 }), set: () => true });
  window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,AA==';
  let stored = { gap: { phai_anh_mm: 0, len_anh_mm: 0, hieu_chinh_robot_x_mm: 0, hieu_chinh_robot_y_mm: 0, cao_di_chuyen_mm: null, cao_tiep_can_mm: null, cao_tcp_so_voi_ban_mm: null, cao_nang_vat_mm: null, cao_tcp_khi_tha_so_voi_ban_mm: null }, phai_sang_trai: null, trai_sang_phai: null };
  const calls = { point: 0, undo: 0, reset: 0, begin: 0, save: [], plan: 0, start: [], pose: 0 };
  const status = { runtime: { ready: true, lerobot: '0', torch: '0', gpu: 'x' }, models, samples, tasks: {}, calibration, yolo: false, robot: { commissioned } };
  const bridge = {
    aiStatus: async () => status, aiModels: async () => ({ models: schoolModels }), onAiProgress: () => () => {}, onAiRolloutNeed: (cb) => { calls.need = cb; return () => {}; }, aiRolloutFrames: async (seq, frames) => { (calls.frames ||= []).push([seq, frames]); return { accepted: true }; }, aiRunStatus: async () => ({ running: false }), aiDetect: async () => ({ detections: [] }), aiDetectStop: async () => ({}),
    aiPose: async () => { calls.pose += 1; return { pose: [0, 0, 0, 0, 0, 0] }; },
    aiCalibrationBegin: async () => { calls.begin += 1; return {}; },
    aiCalibrationPoint: async (pixel, index) => { calls.point += 1; (calls.args ||= []).push([pixel, index]); await wait(pointDelay); if (pointFails) throw new Error('ai:DUPLICATE_POINT:Robot chưa di chuyển'); return { points: calls.point, timing: { checkMs: 10, readMs: 20 } }; },
    aiCalibrationUndo: async () => { calls.undo += 1; return {}; }, aiCalibrationReset: async () => { calls.reset += 1; return {}; },
    aiCalibrationSave: async (r) => { calls.save.push(r); status.calibration = { points: 5, rmsMm: 2.1, checkMm: 3.2, hasTray: true, zSpreadMm: 28, report: [{ label: '1', xyzMm: [200, 10, 5], tiltDeg: 10, errMm: 1 }, { label: '2', xyzMm: [210, -40, 30], tiltDeg: 40, errMm: 9 }, { label: '3', xyzMm: [180, 0, 8], tiltDeg: 12, errMm: 2 }, { label: '4', xyzMm: [190, 30, 7], tiltDeg: 11, errMm: 2 }, { label: 'K', xyzMm: [195, 5, 6], tiltDeg: 9, errMm: 3 }] }; return { calibration: { rmsMm: 2.1, checkMm: 3.2, zSpreadMm: 28 } }; },
    aiOffsetsGet: async () => ({ offsets: structuredClone(stored), reference: { gap: { cao_tcp_so_voi_ban_mm: 50 } } }),
    aiOffsetsSave: async (data) => { (calls.offsets ||= []).push(structuredClone(data)); stored = structuredClone(data); return { offsets: stored }; },
    aiPlan: async () => { calls.plan += 1; await wait(20); return plan; }, aiStart: async (id, s) => { calls.start.push([id, s]); return {}; }, aiStop: async () => ({}), aiCancel: async () => ({}),
    ...bridgeOverrides,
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

// ---- cameras: Head and Wrist are chosen from what is connected; nothing is built in -----------------------------------------------------------------------------------------
function fakeMedia(initial) {
  const events = new EventTarget(), opened = [];
  const media = { devices: [...initial], opened, applied: [],
    enumerateDevices: async () => media.devices.map((d) => ({ kind: 'videoinput', ...d })),
    getUserMedia: async ({ video }) => {
      const wanted = video === true ? media.devices[0] : media.devices.find((d) => d.deviceId === video.deviceId.exact);
      if (!wanted) throw new Error('NotFoundError');
      const track = Object.assign(new EventTarget(), { label: wanted.label, readyState: 'live', stop() { this.readyState = 'ended'; }, getSettings: () => ({ deviceId: wanted.deviceId }),
        getCapabilities: () => (media.noExposure ? {} : { exposureMode: ['continuous', 'manual'], exposureTime: { min: 10, max: 5000, step: 1 } }),
        applyConstraints: async (c) => { const want = c.advanced[0]; state.exposureMode = want.exposureMode; if (want.exposureMode === 'manual') state.exposureTime = want.exposureTime; media.applied.push([wanted.deviceId, want.exposureMode === 'manual' ? want.exposureTime : 'auto']); } });
      const state = { exposureMode: media.startMode || 'continuous', exposureTime: 157 };
      track.getSettings = () => ({ deviceId: wanted.deviceId, ...state });
      const stream = { getTracks: () => [track], getVideoTracks: () => [track], clone: () => stream };
      if (video !== true) opened.push(wanted.deviceId);
      return stream;
    },
    addEventListener: (...a) => events.addEventListener(...a), removeEventListener: (...a) => events.removeEventListener(...a),
    plug: (d) => { media.devices.push(d); events.dispatchEvent(new Event('devicechange')); },
    unplug: (id) => { media.devices = media.devices.filter((d) => d.deviceId !== id); events.dispatchEvent(new Event('devicechange')); } };
  return media;
}
const CAMS = [{ deviceId: 'a1', label: 'Alpha Cam (1111:2222)' }, { deviceId: 'b2', label: 'Beta Cam (3333:4444)' }, { deviceId: 'c3', label: 'Gamma Cam (5555:6666)' }];
const pick = async (ui, id, value) => { const el = ui.$(id); el.value = value; el.dispatchEvent(new ui.window.Event('change', { bubbles: true })); await wait(300); };
const optionsOf = (ui, id) => Array.from(ui.$(id).options).map((o) => o.textContent);

test('cameras: every connected camera is listed with its name and USB id in both lists, and Wrist may be left unused', async () => {
  const ui = await mount({ media: fakeMedia(CAMS) });
  assert.deepEqual(optionsOf(ui, 'ai-camera-head'), ['Chọn camera…', 'Alpha Cam · 1111:2222', 'Beta Cam · 3333:4444', 'Gamma Cam · 5555:6666']);
  assert.deepEqual(optionsOf(ui, 'ai-camera-wrist'), ['Không sử dụng', 'Alpha Cam · 1111:2222', 'Beta Cam · 3333:4444', 'Gamma Cam · 5555:6666']);
  assert.equal(ui.$('ai-camera-head').value, ''); assert.equal(ui.$('ai-camera-wrist').value, '');         // nothing is chosen for the Operator
  assert.equal(ui.$('ai-canvas-wrist'), null);
  ui.dispose();
});

test('cameras: the chosen Head camera is opened (and only it), previewed, saved, and restored when the app reopens', async () => {
  const media = fakeMedia(CAMS);
  const first = await mount({ media });
  await pick(first, 'ai-camera-head', 'b2');
  assert.deepEqual(media.opened, ['b2']);
  assert.ok(first.$('ai-canvas-top'));
  const kept = Object.fromEntries(Object.keys(first.window.localStorage).map((k) => [k, first.window.localStorage.getItem(k)]));
  first.dispose();
  const again = fakeMedia([...CAMS].reverse());                                                                   // another enumeration order
  const second = await mount({ media: again, storage: kept });
  assert.equal(second.$('ai-camera-head').selectedOptions[0].textContent, 'Beta Cam · 3333:4444');
  assert.deepEqual(again.opened, ['b2']);
  second.dispose();
});

test('cameras: Vision + FK/IK shows the Head camera only; a saved Wrist camera is neither shown nor opened, and ACT has both', async () => {
  const media = fakeMedia(CAMS);
  const act = { repo: 'o/act', type: 'act', state: 'ready', cameras: ['observation.images.top', 'observation.images.wrist'] };
  const storage = { 'vista.camera.v2': JSON.stringify({ head: { deviceId: 'a1', name: 'Alpha Cam', vidpid: '1111:2222' }, wrist: { deviceId: 'c3', name: 'Gamma Cam', vidpid: '5555:6666' }, exposure: {} }) };
  const ui = await mount({ media, storage, models: [act], schoolModels: [act] });
  assert.deepEqual(media.opened, ['a1']);
  assert.equal(ui.$('ai-canvas-wrist'), null);
  assert.equal(ui.$('ai-camera-row-wrist').hidden, true);
  click(ui.window, ui.$('ai-method-act')); await wait(400);
  assert.equal(ui.$('ai-camera-row-wrist').hidden, false);
  assert.ok(ui.$('ai-canvas-wrist'));
  assert.ok(media.opened.includes('c3'));
  ui.dispose();
});

test('cameras: the Head camera is never shown a second time as the Wrist camera', async () => {
  const media = fakeMedia(CAMS);
  const act = { repo: 'o/act', type: 'act', state: 'ready', cameras: ['observation.images.top', 'observation.images.wrist'] };
  const head = { deviceId: 'a1', name: 'Alpha Cam', vidpid: '1111:2222' };
  const ui = await mount({ media, storage: { 'vista.camera.v2': JSON.stringify({ head, wrist: head, exposure: {} }) }, models: [act], schoolModels: [act] });
  click(ui.window, ui.$('ai-method-act')); await wait(400);
  assert.match(ui.$('ai-camera-status').textContent, /trùng camera với Head/);
  assert.deepEqual(media.opened, ['a1']);
  ui.dispose();
});

test('cameras: a chosen camera that is unplugged is reported and kept; no other camera is taken, and it is reopened when it comes back', async () => {
  const media = fakeMedia(CAMS);
  const ui = await mount({ media });
  await pick(ui, 'ai-camera-head', 'a1');
  media.opened.length = 0;
  media.unplug('a1'); await wait(300);
  assert.match(ui.$('ai-camera-status').textContent, /Head Camera.*đã bị ngắt.*Alpha Cam/);
  assert.match(ui.$('ai-camera-head').selectedOptions[0].textContent, /Alpha Cam · 1111:2222 — đã ngắt/);
  assert.deepEqual(media.opened, []);                                                                             // Beta and Gamma were NOT opened instead
  media.plug({ deviceId: 'a1', label: 'Alpha Cam (1111:2222)' }); await wait(300);
  assert.deepEqual(media.opened, ['a1']);
  assert.equal(ui.$('ai-camera-status').textContent, '');
  ui.dispose();
});

test('cameras: another Head camera needs its own calibration, and unplugging an unrelated camera does not reopen anything', async () => {
  const media = fakeMedia(CAMS);
  const ui = await mount({ media, calibration: { points: 5, rmsMm: 2, hasTray: true } });
  await pick(ui, 'ai-camera-head', 'a1');
  ui.window.localStorage.getItem('vista.ai.setup.v1');
  const calibrate = ui.$('ai-calibrate'); calibrate.disabled = false;                                             // the calibration of this camera is saved by the panel itself
  await pick(ui, 'ai-camera-head', 'b2');
  assert.match(ui.$('ai-setup').querySelector('summary').textContent, /Thiết lập/);
  media.opened.length = 0; media.unplug('c3'); await wait(300);
  assert.deepEqual(media.opened, []);
  ui.dispose();
});

const setExposure = async (ui, role, value) => {
  const mode = ui.$(`ai-exposure-mode-${role}`); mode.value = 'manual'; mode.dispatchEvent(new ui.window.Event('change', { bubbles: true }));
  const input = ui.$(`ai-exposure-${role}`); input.value = value; input.dispatchEvent(new ui.window.Event('input', { bubbles: true }));
  click(ui.window, ui.$(`ai-exposure-apply-${role}`)); await wait(100);
};

test('cameras: exposure is applied on Apply to that camera only, read back, restored with it, and Reset Auto forgets it', async () => {
  const media = fakeMedia(CAMS);
  const ui = await mount({ media });
  await pick(ui, 'ai-camera-head', 'a1');
  assert.equal(ui.$('ai-exposure-head').disabled, true);                                                          // automatic: nothing to type
  await setExposure(ui, 'head', '120');
  assert.deepEqual(media.applied, [['a1', 120]]);
  assert.match(ui.$('ai-exposure-now-head').textContent, /thủ công · 120/);
  assert.deepEqual(JSON.parse(ui.window.localStorage.getItem('vista.camera.v2')).exposure, { 'Alpha Cam|1111:2222': 120 });
  const kept = Object.fromEntries(Object.keys(ui.window.localStorage).map((k) => [k, ui.window.localStorage.getItem(k)]));
  ui.dispose();
  const again = fakeMedia(CAMS);
  const second = await mount({ media: again, storage: kept });
  assert.deepEqual(again.applied, [['a1', 120]]);                                                                 // re-applied on open
  assert.equal(second.$('ai-exposure-head').value, '120');
  click(second.window, second.$('ai-exposure-auto-head')); await wait(100);
  assert.deepEqual(again.applied.at(-1), ['a1', 'auto']);
  assert.match(second.$('ai-exposure-now-head').textContent, /tự động/);
  assert.deepEqual(JSON.parse(second.window.localStorage.getItem('vista.camera.v2')).exposure, {});
  second.dispose();
});

test('cameras: a camera already in manual exposure is shown as manual, and choosing Auto really switches it', async () => {
  const media = fakeMedia(CAMS); media.startMode = 'manual';
  const ui = await mount({ media });
  await pick(ui, 'ai-camera-head', 'a1');
  const mode = ui.$('ai-exposure-mode-head');
  assert.equal(mode.value, 'manual');
  assert.equal(ui.$('ai-exposure-head').value, '157');
  mode.value = 'auto'; mode.dispatchEvent(new ui.window.Event('change', { bubbles: true })); await wait(100);
  assert.deepEqual(media.applied, [['a1', 'auto']]);
  assert.equal(ui.$('ai-exposure-mode-head').value, 'auto');
  ui.dispose();
});

test('cameras: a driver without exposure control says so and offers no control', async () => {
  const media = fakeMedia(CAMS); media.noExposure = true;
  const ui = await mount({ media });
  await pick(ui, 'ai-camera-head', 'a1');
  for (const id of ['ai-exposure-mode-head', 'ai-exposure-head', 'ai-exposure-apply-head', 'ai-exposure-auto-head']) assert.equal(ui.$(id).disabled, true, id);
  assert.match(ui.$('ai-exposure-now-head').textContent, /không hỗ trợ/);
  ui.dispose();
});

test('the grasp offsets and the five heights are edited in the setup, saved once, and the reference values are only shown', async () => {
  const ui = await mount();
  await flush();
  const type = (id, value) => { const el = ui.$(id); el.value = value; el.dispatchEvent(new ui.window.Event('change', { bubbles: true })); };
  assert.ok(ui.$('ai-height-cao_di_chuyen_mm'));
  assert.equal(ui.$('ai-height-cao_di_chuyen_mm').value, '');                        // nothing of another robot is filled in
  assert.match(ui.$('ai-offsets').textContent, /repo tham chiếu: 50/);
  type('ai-height-cao_di_chuyen_mm', '170'); type('ai-height-cao_tiep_can_mm', '110'); type('ai-height-cao_tcp_so_voi_ban_mm', '60');
  type('ai-height-cao_nang_vat_mm', '220'); type('ai-height-cao_tcp_khi_tha_so_voi_ban_mm', '90'); type('ai-offset-phai_anh_mm', '4');
  click(ui.window, ui.$('ai-offsets-save')); await flush();
  assert.equal(ui.calls.offsets.length, 1);
  const saved = ui.calls.offsets[0].gap;
  assert.deepEqual([saved.cao_di_chuyen_mm, saved.cao_tiep_can_mm, saved.cao_tcp_so_voi_ban_mm, saved.cao_nang_vat_mm, saved.cao_tcp_khi_tha_so_voi_ban_mm, saved.phai_anh_mm], [170, 110, 60, 220, 90, 4]);
  assert.equal(ui.calls.plan, 0);                                                    // saving never plans or runs anything
  ui.dispose();
});

test('the three methods share the live cameras: tabs keep the stream, ACT/SmolVLA are live by default (never a silent sample), and the schema picks the cameras', async () => {
  const media = fakeMedia(CAMS);
  const act = { repo: 'shraavb/act_pick_place_cube', type: 'act', state: 'ready', cameras: ['observation.images.front'] };
  const smol = { repo: 'Elbarbary/so101_smolvla', type: 'smolvla', state: 'ready', cameras: ['observation.images.empty_camera_0', 'observation.images.top', 'observation.images.wrist'] };
  const samples = [{ id: 'a1', for: 'act', label: 'Mẫu ACT', prompt: 'x', previews: { front: 'data:image/jpeg;base64,AA==' } }, { id: 's1', for: 'smolvla', label: 'Mẫu Smol', prompt: 'y', previews: { top: 'data:image/jpeg;base64,AA==' } }];
  const ui = await mount({ media, models: [act, smol], schoolModels: [act, smol], samples });
  await pick(ui, 'ai-camera-head', 'b2');
  assert.deepEqual(media.opened, ['b2']);
  click(ui.window, ui.$('ai-method-act')); await wait(250);
  assert.equal(ui.$('ai-source').value, '');                                  // live camera, not the first sample
  assert.match(ui.host.textContent, /LIVE/);
  assert.ok(ui.$('ai-canvas-front'));                                         // the checkpoint's slot name
  assert.equal(ui.$('ai-canvas-wrist'), null);                                // a front-only model needs no Wrist camera
  click(ui.window, ui.$('ai-method-smolvla')); await wait(250);
  assert.equal(ui.$('ai-source').value, '');
  assert.ok(ui.$('ai-canvas-top'));
  assert.ok(ui.$('ai-canvas-wrist'));                                         // SmolVLA's schema has a wrist camera: it is asked for (not chosen yet, so reported)
  assert.match(ui.host.textContent, /chưa chọn Wrist Camera/);
  click(ui.window, ui.$('ai-method-hybrid')); await wait(250);
  assert.deepEqual(media.opened, ['b2']);                                     // one open for three tabs: the stream was never closed and reopened
  ui.dispose();
});

test('the phase list shows, per phase, how high the tool point and the lowest point of the whole gripper are above the table', async () => {
  const trajectory = [{ t: 0, joints: [0, 0, 0, 0, 0], gripper: 1, phase: 'start' }, { t: 1, joints: [0, 0, 0, 0, 0], gripper: 1, phase: 'across' }, { t: 2, joints: [0, 0, 0, 0, 0], gripper: 1, phase: 'descend' }];
  const stationCheck = { ok: true, clearance: { across: { toolMm: 76.3, lowestMm: 69.7, index: 3 }, descend: { toolMm: 30, lowestMm: 24.1, index: 9 } } };
  const ui = await mount({ calibration: { points: 5, rmsMm: 2, hasTray: true }, plan: { planId: 'p', trajectory, physicalBlockers: [], detections: [], stationCheck } });
  typeOf(ui.window, ui.$('ai-prompt'), 'Pick up the red block.'); click(ui.window, ui.$('ai-plan')); await flush();
  assert.match(ui.$('ai-clearance-across').textContent, /TCP 76.3 mm · ngàm 69.7 mm/);
  assert.match(ui.$('ai-clearance-descend').textContent, /ngàm 24.1 mm/);
  ui.dispose();
});

test('ACT / SmolVLA have a time budget (not shown for the hybrid pipeline), the real run sends it, and the panel answers each request of the closed loop with fresh frames', async () => {
  const media = fakeMedia(CAMS);
  const act = { repo: 'o/act', type: 'act', state: 'ready', cameras: ['observation.images.top', 'observation.images.wrist'] };
  const ui = await mount({ media, models: [act], schoolModels: [act], samples: [] });
  await pick(ui, 'ai-camera-head', 'b2');
  assert.equal(ui.$('ai-duration-label').style.display, 'none');
  click(ui.window, ui.$('ai-method-act')); await wait(250);
  assert.notEqual(ui.$('ai-duration-label').style.display, 'none');
  assert.equal(ui.$('ai-duration').value, '30');
  assert.equal(typeof ui.calls.need, 'function');
  ui.calls.need(7); await wait(30);
  assert.equal(ui.calls.frames.length, 1);
  assert.equal(ui.calls.frames[0][0], 7);                                       // the answer carries the request's own number
  assert.ok(Object.keys(ui.calls.frames[0][1]).length >= 1);
  ui.dispose();
});

// ---- cameras that give no picture, a reused device id, and what loads first --------------------------------------------------------------------------------------------
const saved = (deviceId, name, vidpid) => ({ 'vista.camera.v2': JSON.stringify({ head: { deviceId, name, vidpid }, wrist: null, exposure: {} }) });
const badge = (ui) => ui.host.querySelector('.ai-pane .ai-chip').textContent;

test('cameras: a device id now held by another camera (a /dev/video node reused after replug) is not opened; the chosen camera is found by name and USB id', async () => {
  const media = fakeMedia([{ deviceId: 'node0', label: 'HD User Facing (04f2:b72b)' }, { deviceId: 'node2', label: 'USB Composite Device (5258:4a55)' }]);
  const ui = await mount({ media, storage: saved('node0', 'USB Composite Device', '5258:4a55') });
  assert.deepEqual(media.opened, ['node2']);
  assert.equal(badge(ui), 'LIVE');
  ui.dispose();
  const gone = fakeMedia([{ deviceId: 'node0', label: 'HD User Facing (04f2:b72b)' }]);
  const without = await mount({ media: gone, storage: saved('node0', 'USB Composite Device', '5258:4a55') });
  assert.deepEqual(gone.opened, [], 'the laptop webcam is never used instead');
  assert.equal(badge(without), 'MẤT HÌNH');
  without.dispose();
});

test('cameras: a camera whose track stops delivering is not LIVE, its picture and plan are dropped, and the SAME camera is reopened', async () => {
  const media = fakeMedia(CAMS), tracks = [];
  const open = media.getUserMedia;
  media.getUserMedia = async (c) => { const stream = await open(c); if (c.video !== true) tracks.push(stream.getVideoTracks()[0]); return stream; };
  const ui = await mount({ media, storage: saved('b2', 'Beta Cam', '3333:4444') });
  assert.equal(badge(ui), 'LIVE');
  tracks[0].readyState = 'ended';                       // the device died without a devicechange
  await wait(700);
  assert.match(ui.$('ai-camera-status').textContent, /không còn nhận được hình/);
  assert.notEqual(badge(ui), 'LIVE');
  await wait(1500);
  assert.equal(badge(ui), 'LIVE');
  assert.deepEqual(media.opened, ['b2', 'b2']);
  ui.dispose();
});

test('cameras: Reconnect closes and reopens the chosen camera only; Refresh reopens nothing that is fine', async () => {
  const media = fakeMedia(CAMS);
  const ui = await mount({ media, storage: saved('b2', 'Beta Cam', '3333:4444') });
  click(ui.window, ui.$('ai-camera-refresh')); await wait(300);
  assert.deepEqual(media.opened, ['b2']);
  click(ui.window, ui.$('ai-camera-reconnect')); await wait(300);
  assert.deepEqual(media.opened, ['b2', 'b2']);
  assert.equal(badge(ui), 'LIVE');
  ui.dispose();
});

test('loading: the camera picture does not wait for the AI environment or the school model list', async () => {
  const media = fakeMedia(CAMS);
  const never = new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), 2000));   // far longer than the camera takes
  const ui = await mount({ media, storage: saved('a1', 'Alpha Cam', '1111:2222'), bridgeOverrides: { aiStatus: () => never, aiModels: () => never } });
  assert.deepEqual(media.opened, ['a1']);
  assert.equal(badge(ui), 'LIVE');
  assert.equal(ui.$('ai-run-button').disabled, true, 'nothing runs before the AI environment has answered');
  await wait(2000);
  ui.dispose();
});
