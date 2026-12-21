/**
 * "AI Task": choose a control method, give a prompt, look at what the camera sees, preview the planned motion on the Digital Twin, then Start / STOP.
 * The panel sends a prompt and camera frames; it never builds or sends a trajectory to the robot (ai-task.js runs only the plan it computed itself).
 *
 * Layout (original design; workflow ideas only from the team's camera tool: numbered calibration points, one status line, one big STOP):
 *   method tabs -> [ Camera Live View | Digital Twin ] side by side -> prompt -> Preview / Start / STOP -> objects, plan, run status, telemetry.
 * Nothing here is replaced while it is loading: panes keep their frame and a veil fades out, so the page does not jump or flash.
 */
import { swirl } from './loader.js';
import * as cameraConfig from './camera-config.mjs';
import { mountTwinViewer, poseFromReadings } from './twin-viewer.js';

const METHODS = [['hybrid', 'Vision + FK/IK'], ['act', 'ACT'], ['smolvla', 'SmolVLA']];
const HINT = {
  hybrid: 'Nhận diện vật theo màu, đổi toạ độ ảnh sang bàn, giải IK. Không phải mô hình VLA.',
  act: 'Policy đã học một tác vụ; prompt chỉ dùng để chọn tác vụ, mô hình không đọc câu chữ.',
  smolvla: 'Mô hình VLA: ảnh, câu lệnh và tư thế robot cho ra chuỗi action.',
};
const EXAMPLES = ['Pick up the halogen bulb and place it in the egg tray.', 'Gắp bóng đèn halogen và đặt vào khay trứng.', 'Pick up the halogen bulb.'];
const JOINTS = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const JOINT_SHORT = ['pan', 'lift', 'elbow', 'wrist', 'roll', 'grip'];
const SLOT_LABEL = { top: 'Camera trên', front: 'Camera trước', wrist: 'Camera cổ tay', handeye: 'Camera cổ tay' };
const PHASE_LABEL = { start: 'Bắt đầu', home: 'Về home', approach: 'Tiếp cận', descend: 'Hạ xuống', grasp: 'Gắp', lift: 'Nâng', lift0: 'Mở khỏi tư thế gập', wrist_prepare: 'Chuẩn bị cổ tay', open: 'Mở ngàm', lift_up: 'Nâng ngàm lên độ cao di chuyển', move_above: 'Di chuyển ngang phía trên vật', lift_object: 'Nâng vật', align: 'Xoay ngàm', transfer: 'Di chuyển', hold: 'Giữ', lower: 'Hạ vật', release: 'Thả', retreat: 'Lùi ra', return: 'Về vị trí đầu', policy: 'Action của model' };
const BOX = { red: '#ff7272', blue: '#6aa8ff', green: '#6bd49a', yellow: '#f1b75b' };
const COLOR_NAME = { red: 'đỏ', blue: 'xanh dương', green: 'xanh lá', yellow: 'vàng' };
const SIM_PRESET = { grasp: 50, place: 130 };   // TCP height above the table, mm: the reference station's values for ITS robot. A simulation preset only; a real run needs this robot's measured heights
const SETUP_KEY = 'vista.ai.setup.v1';   // set up once: method, model, detector, last prompt and the camera the calibration belongs to come back when the app reopens
const savedSetup = (() => { try { return JSON.parse(localStorage.getItem(SETUP_KEY) || '{}') || {}; } catch { return {}; } })();
const memory = { method: METHODS.some(([k]) => k === savedSetup.method) ? savedSetup.method : 'hybrid', model: String(savedSetup.model || ''), source: '', prompt: String(savedSetup.prompt || ''), detector: savedSetup.detector === 'color' ? 'color' : undefined,
  calibrationCamera: String(savedSetup.calibrationCamera || ''), durationS: Number(savedSetup.durationS) > 0 ? Number(savedSetup.durationS) : 30, real: false, devices: {}, result: null, frames: {}, resultAt: null };   // survives switching tabs; `real` is never saved
const persist = () => { try { localStorage.setItem(SETUP_KEY, JSON.stringify({ method: memory.method, model: memory.model, prompt: memory.prompt, detector: memory.detector, calibrationCamera: memory.calibrationCamera, durationS: memory.durationS })); } catch { /* storage unavailable */ } };
const images = new Map();

export const aiErrorText = (error) => {
  const text = String(error?.message || error || '').replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
  if (text === 'vla_runtime_missing') return 'Chưa có môi trường AI trên máy này. Chạy vla/setup-vla.sh rồi bấm Tải lại.';
  if (text === 'operator_required') return 'Phiên Operator đã hết hạn. Đăng nhập lại.';
  if (text.startsWith('hardware_busy')) return 'Robot đang được chức năng khác sử dụng (Teleoperation hoặc chương trình đã duyệt).';
  const match = /^ai:([A-Z_0-9]+):([\s\S]*)$/.exec(text);
  return match ? `${match[2]} (${match[1]})` : text || 'Lỗi không xác định.';
};
const loadImage = (url) => {
  if (!url.startsWith('data:') && images.has(url)) return images.get(url);
  const promise = new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => reject(new Error('Không đọc được ảnh.')); img.src = url; });
  if (!url.startsWith('data:')) images.set(url, promise);
  return promise;
};
const LIVE_INTERVAL_MS = 250;   // at most 4 detections a second: the GTX 1650 also draws the Digital Twin
const LIVE_FRESH_MS = 1500;      // boxes older than this are not drawn
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const near = (d, target) => Boolean(target) && d.label === target.label && Math.hypot(d.center[0] - target.center[0], d.center[1] - target.center[1]) < 40;
const clock = (ms) => new Date(ms).toLocaleTimeString('vi-VN', { hour12: false });

const pool = {};            // role ('head' | 'wrist') -> { deviceId, stream }: open cameras, shared by every method tab and kept across a quick remount
const POOL_GRACE_MS = 3000;
const STALE_MS = 2000;          // a camera that delivered no frame for this long is not live
const FIRST_FRAME_MS = 5000;    // ... and this long to deliver its first one
const OPEN_TIMEOUT_MS = 8000;
const STATUS_TIMEOUT_MS = 90_000, MODELS_TIMEOUT_MS = 30_000;
const lastStatus = new WeakMap();   // bridge -> the last AI status: a return to the page draws at once and refreshes behind it

/** A promise that always settles: a late result is handed to `discard` (to stop a camera that opened after all). */
const within = (promise, ms, message, discard) => new Promise((resolve, reject) => {
  let late = false;
  const timer = setTimeout(() => { late = true; reject(Object.assign(new Error(message), { expected: true })); }, ms);
  Promise.resolve(promise).then((value) => { clearTimeout(timer); if (late) discard?.(value); else resolve(value); }, (error) => { clearTimeout(timer); if (!late) reject(error); });
});

export function mountAiTask({ h, bridge, host, onDispose }) {
  clearTimeout(pool.timer);
  let data = null, school = null, alive = true, busy = false, running = false, twin = null, twinLoading = null, player = null, poll = null, streams = {}, videos = {}, canvases = {}, cal = { on: false, points: [], check: null, tray: null, pending: null, saving: false, error: '', note: '', editing: null }, topLabel = '', savedCal = null;
  let activePhase = '', runStartedAt = 0;
  memory.real = false;                       // opening the app never starts in real mode
  let liveRunning = false, liveToken = 0, live = null, liveFps = 0, liveErrors = 0, liveError = '', frameNo = 0, inflight = null;
  const errorBox = h('div', { class: 'err', role: 'alert', 'data-testid': 'ai-error' });
  const runtimeDot = h('span', { class: 'ai-dot' });
  const runtimeLine = h('p', { class: 'ai-runtime', role: 'status', 'data-testid': 'ai-runtime' }, 'Đang kiểm tra môi trường AI…');
  const progress = h('span', { class: 'faint', role: 'status', 'data-testid': 'ai-progress' });
  const methodBar = h('div', { class: 'ai-methods', role: 'radiogroup', 'aria-label': 'Phương án điều khiển' });
  const methodHint = h('p', { class: 'ai-hint' });
  const modelSelect = h('select', { 'data-testid': 'ai-model', onchange: () => { memory.model = modelSelect.value; clearResult(); drawModel(); void openSources(); } });
  const detectorSelect = h('select', { 'data-testid': 'ai-detector', onchange: () => { memory.detector = detectorSelect.value; clearResult(); } },
    h('option', { value: 'color' }, 'Màu (OpenCV)'), h('option', { value: 'yolo' }, 'YOLO (weights của nhóm)'));
  const modelStatus = h('p', { class: 'faint ai-model-status', 'data-testid': 'ai-model-status' });
  const STATE_TEXT = { ready: 'sẵn sàng', not_downloaded: 'chưa tải', downloading: 'đang tải', incompatible: 'không tương thích', error: 'lỗi' };
  const downloadButton = h('button', { type: 'button', class: 'ghost', hidden: true, 'data-testid': 'ai-model-download', onclick: () => void downloadModel() }, 'Tải model về máy');
  const schoolModel = () => school?.models?.find((m) => m.repo === modelSelect.value) || null;
  const sourceSelect = h('select', { 'aria-label': 'Nguồn ảnh', 'data-testid': 'ai-source', onchange: () => { memory.source = sourceSelect.value; clearResult(); void openSources(); } });
  const cameras = h('div', { class: 'ai-cameras', 'data-testid': 'ai-cameras' });
  const sourceBadge = h('span', { class: 'ai-chip' }, '—');
  const detectionChip = h('p', { class: 'faint ai-twin-note', hidden: true, role: 'status', 'data-testid': 'ai-live' });
  const cameraVeil = h('div', { class: 'ai-veil' }, swirl(32));
  // Cameras: the Operator picks the Head and the Wrist camera from what is connected (names and USB ids come from the browser, nothing is built in). The choice is saved
  // (camera-config.mjs), shared with Devices & Station and used for every control method. A camera that disappears is reported, never replaced by another one.
  // Exposure is per camera: empty leaves the camera automatic (auto exposure can blow a bright object out; the Operator sets a value for that camera and it is remembered).
  const FAKE_CAMERA = /^fake_device/i;   // Chromium's synthetic camera exists only when the test flag is given (e2e)
  let camConfig = cameraConfig.load(localStorage), inputs = [], cameraNotice = {};
  const saveCameras = () => cameraConfig.save(localStorage, camConfig);
  const stopTracks = (stream) => stream?.getTracks().forEach((t) => t.stop());
  const listDevices = async () => (await within(navigator.mediaDevices.enumerateDevices(), OPEN_TIMEOUT_MS, 'Không liệt kê được camera.')).filter((d) => d.kind === 'videoinput');
  async function videoInputs() {
    let list = await listDevices();
    if (list.some((d) => !d.label)) {            // Chromium hides labels until camera permission exists: one short grant, closed at once
      stopTracks(await within(navigator.mediaDevices.getUserMedia({ video: true, audio: false }), OPEN_TIMEOUT_MS, 'Camera không phản hồi.', stopTracks));
      list = await listDevices();
    }
    return list;
  }
  const headSelect = h('select', { 'aria-label': 'Head Camera', 'data-testid': 'ai-camera-head', onchange: () => void chooseCamera('head', headSelect.value) });
  const wristSelect = h('select', { 'aria-label': 'Wrist Camera', 'data-testid': 'ai-camera-wrist', onchange: () => void chooseCamera('wrist', wristSelect.value) });
  // One row per camera: which camera, and its exposure. The exposure controls only do what the driver reports it can do, and show what the camera reads back.
  const cameraStatus = h('p', { class: 'faint ai-camera-note', role: 'status', 'data-testid': 'ai-camera-status' });
  const exposureRow = (role, select) => {
    const name = role === 'head' ? 'Head' : 'Wrist';
    const mode = h('select', { 'aria-label': `Exposure mode ${name}`, 'data-testid': `ai-exposure-mode-${role}`, onchange: () => { if (mode.value === 'auto') { void resetExposure(role); return; } ui.edited = true; drawExposure(role); } },
      h('option', { value: 'auto' }, 'Auto'), h('option', { value: 'manual' }, 'Manual'));
    const value = h('input', { type: 'number', min: '1', step: '1', 'aria-label': `Exposure ${name}`, 'data-testid': `ai-exposure-${role}`, placeholder: 'giá trị', oninput: () => { ui.edited = true; } });
    const apply = h('button', { type: 'button', class: 'ghost', 'data-testid': `ai-exposure-apply-${role}`, onclick: () => void applyFromControls(role) }, 'Apply');
    const reset = h('button', { type: 'button', class: 'ghost', 'data-testid': `ai-exposure-auto-${role}`, onclick: () => void resetExposure(role) }, 'Reset Auto');
    const now = h('span', { class: 'faint ai-exposure-now', 'data-testid': `ai-exposure-now-${role}` });
    const row = h('div', { class: 'ai-camera-row', 'data-testid': `ai-camera-row-${role}` }, h('label', {}, `${name} Camera`, select), h('label', {}, 'Exposure', mode), value, apply, reset, now);
    const ui = { row, mode, value, apply, reset, now, edited: false };
    return ui;
  };
  const exposureUi = { head: exposureRow('head', headSelect), wrist: exposureRow('wrist', wristSelect) };
  const refreshButton = h('button', { type: 'button', class: 'ghost', 'data-testid': 'ai-camera-refresh', title: 'Đọc lại danh sách camera đang cắm', onclick: () => void reopenAfterChange() }, 'Làm mới camera');
  const reconnectButton = h('button', { type: 'button', class: 'ghost', 'data-testid': 'ai-camera-reconnect', title: 'Đóng rồi mở lại đúng camera đã chọn', onclick: () => void reconnect() }, 'Kết nối lại');
  const cameraBar = h('div', { class: 'ai-camera-bar', 'data-testid': 'ai-camera-bar' }, exposureUi.head.row, exposureUi.wrist.row, h('div', { class: 'vla-actions' }, refreshButton, reconnectButton), cameraStatus);
  /** The live track of a role, or null when no camera of that role is open. */
  const trackOf = (role) => Object.entries(streams).find(([slot]) => cameraConfig.roleOf(slot) === role)?.[1].getVideoTracks().find((t) => t.readyState === 'live') || null;
  function drawExposure(role) {
    const ui = exposureUi[role], track = trackOf(role), caps = track?.getCapabilities?.() || {}, now = track?.getSettings?.() || {};
    const manual = Boolean(caps.exposureMode?.includes('manual') && caps.exposureTime), auto = Boolean(caps.exposureMode?.includes('continuous'));
    if (!ui.edited) {
      const saved = selectionFor(role) ? cameraConfig.exposureFor(camConfig, selectionFor(role)) : null;
      ui.mode.value = saved || now.exposureMode === 'manual' ? 'manual' : 'auto';     // what the camera is really in
      ui.value.value = saved ?? (now.exposureTime ? Math.round(now.exposureTime) : '');
    }
    if (manual) { ui.value.setAttribute('min', String(caps.exposureTime.min)); ui.value.setAttribute('max', String(caps.exposureTime.max)); ui.value.setAttribute('step', String(caps.exposureTime.step || 1)); }
    ui.mode.disabled = !manual;
    ui.value.disabled = ui.apply.disabled = !manual || ui.mode.value !== 'manual';
    ui.reset.disabled = !auto;
    ui.now.textContent = !track ? 'Camera chưa mở.' : !manual && !auto ? 'Camera/driver này không hỗ trợ chỉnh exposure.'
      : `Đang dùng: ${now.exposureMode === 'manual' ? 'thủ công' : now.exposureMode === 'continuous' ? 'tự động' : 'không đọc được chế độ'}${now.exposureTime ? ` · ${Math.round(now.exposureTime)}` : ''}${manual ? ` (${caps.exposureTime.min}–${caps.exposureTime.max})` : ' · không có chỉnh tay'}`;
  }
  const drawExposures = () => { drawExposure('head'); drawExposure('wrist'); };
  async function applyFromControls(role) {
    const selection = selectionFor(role), track = trackOf(role), wanted = Number(exposureUi[role].value.value);
    if (!selection || !track || !(wanted > 0)) { cameraNotice[role] = `${role === 'head' ? 'Head' : 'Wrist'} Camera: nhập giá trị exposure lớn hơn 0.`; drawCameraLists(); return; }
    const before = cameraConfig.exposureFor(camConfig, selection);
    cameraConfig.setExposure(camConfig, selection, wanted);
    cameraNotice[role] = await applyExposure(track, selection);
    if (cameraNotice[role]) cameraConfig.setExposure(camConfig, selection, before ?? 0);       // a value the camera refused is not remembered
    else { const kept = track.getSettings?.().exposureTime; if (kept) cameraConfig.setExposure(camConfig, selection, kept); exposureUi[role].edited = false; }
    saveCameras(); drawCameraLists();
  }
  async function resetExposure(role) {
    const selection = selectionFor(role), track = trackOf(role);
    if (!selection || !track) return;
    try {
      await track.applyConstraints({ advanced: [{ exposureMode: 'continuous' }] });
      cameraConfig.setExposure(camConfig, selection, 0); saveCameras(); delete cameraNotice[role]; exposureUi[role].edited = false;
    } catch { cameraNotice[role] = 'Không bật lại được exposure tự động.'; }
    drawCameraLists();
  }
  const optionLabel = (d) => cameraConfig.describe(cameraConfig.selectionOf(d)) || 'Camera';
  const selectionFor = (role) => (role === 'wrist' ? camConfig.wrist : camConfig.head);
  /** Fill both lists from the connected cameras. A saved camera that is not connected stays listed, marked, and selected: it is not swapped for another. */
  function drawCameraLists() {
    for (const [role, select] of [['head', headSelect], ['wrist', wristSelect]]) {
      const saved = selectionFor(role), found = cameraConfig.resolve(saved, inputs);
      const options = [h('option', { value: '' }, role === 'head' ? 'Chọn camera…' : 'Không sử dụng'), ...inputs.map((d) => h('option', { value: d.deviceId }, optionLabel(d)))];
      if (saved && found.status !== 'ok') options.push(h('option', { value: '__missing' }, `${cameraConfig.describe(saved)} — ${found.status === 'ambiguous' ? 'nhiều thiết bị trùng, chọn lại' : 'đã ngắt'}`));
      select.replaceChildren(...options);
      select.value = !saved ? '' : found.status === 'ok' ? found.device.deviceId : '__missing';
    }
    const lines = ['head', 'wrist'].map((role) => cameraNotice[role]).filter(Boolean);
    cameraStatus.textContent = lines.join(' ');
    // Vision + FK/IK works from the Head camera alone; a policy shows the Wrist row when it takes (or, for ACT, will take) a wrist image.
    exposureUi.wrist.row.hidden = memory.method === 'hybrid' || (memory.method !== 'act' && !slots().some((slot) => cameraConfig.roleOf(slot) === 'wrist'));
    drawExposures();
  }
  async function refreshCameraList() {
    try { inputs = await videoInputs(); } catch { inputs = []; }
    drawCameraLists();
  }
  async function chooseCamera(role, deviceId) {
    if (deviceId === '__missing') return;
    const device = inputs.find((d) => d.deviceId === deviceId);
    const next = device ? cameraConfig.selectionOf(device) : null;
    if (role === 'head') camConfig.head = next; else camConfig.wrist = next;
    delete cameraNotice[role];
    exposureUi[role].edited = false;
    broken.delete(role); retryDelay = 1000;
    clearResult();                                   // boxes and a plan made from the other camera mean nothing now
    saveCameras(); drawCameraLists();
    if (role === 'head') { topLabel = next ? device.label : ''; drawSetup(); }     // another Head camera needs its own calibration: the setup line says so
    if (!sample()) await openSources();
    sync();
  }
  /** Manual exposure only for a camera that has it and only when the Operator set a value for this camera. Returns a note when the value cannot be used. */
  async function applyExposure(track, selection) {
    const wanted = cameraConfig.exposureFor(camConfig, selection);
    if (!wanted) return '';
    try {
      const caps = track.getCapabilities?.() || {};
      if (!caps.exposureMode?.includes('manual') || !caps.exposureTime) return 'Camera này không cho chỉnh exposure.';
      const value = Math.min(caps.exposureTime.max, Math.max(caps.exposureTime.min, wanted));
      await track.applyConstraints({ advanced: [{ exposureMode: 'manual', exposureTime: value }] });
      return '';
    } catch { return 'Không áp dụng được exposure; camera giữ chế độ của nó.'; }
  }
  const HEIGHTS_KEY = 'vista.ai.heights.v1';
  const savedHeights = (() => { try { return JSON.parse(localStorage.getItem(HEIGHTS_KEY) || '{}'); } catch { return {}; } })();
  const heightMm = (input) => (input.value === '' ? NaN : Number(input.value));
  const saveHeights = () => { try { localStorage.setItem(HEIGHTS_KEY, JSON.stringify({ grasp: graspInput.value, place: placeInput.value })); } catch { /* storage unavailable: values stay for this session */ } };
  const graspInput = h('input', { type: 'number', min: '5', max: '120', step: '1', placeholder: 'mm', value: savedHeights.grasp ?? '', 'data-testid': 'ai-grasp-height', onchange: () => { saveHeights(); drawSetup(); sync(); } });
  const placeInput = h('input', { type: 'number', min: '20', max: '200', step: '1', placeholder: 'mm', value: savedHeights.place ?? '', 'data-testid': 'ai-place-height', onchange: () => { saveHeights(); drawSetup(); sync(); } });
  const prompt = h('textarea', { rows: '2', 'data-testid': 'ai-prompt', maxlength: '300', 'aria-label': 'Câu lệnh cho robot', placeholder: 'Ví dụ: Pick up the halogen bulb and place it in the egg tray.',
    oninput: () => { memory.prompt = prompt.value; clearResult(); drawSetup(); }, onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void run(); } } });   // Enter alone is a new line: nothing runs while typing
  const examples = h('div', { class: 'ai-examples', 'aria-label': 'Câu lệnh mẫu' });
  const planSwirl = swirl(18), planText = h('span', {}, 'Xem thử');
  const planButton = h('button', { class: 'ai-act ghost-strong', 'data-testid': 'ai-plan', title: 'Lập kế hoạch và xem trên Digital Twin, không chạy robot', onclick: () => makePlan() }, planSwirl, planText);
  const runSwirl = swirl(18), runText = h('span', {}, 'Run');
  const runButton = h('button', { class: 'ai-act go', 'data-testid': 'ai-run-button', title: 'Ctrl+Enter trong ô câu lệnh', onclick: () => run() }, runSwirl, runText);
  const modeSim = h('button', { type: 'button', class: 'seg active', 'data-testid': 'ai-mode-sim', onclick: () => setMode(false) }, 'Mô phỏng');
  const modeReal = h('button', { type: 'button', class: 'seg', 'data-testid': 'ai-mode-real', onclick: () => setMode(true) }, 'Robot thật');
  const modeSwitch = h('div', { class: 'ai-mode', role: 'group', 'aria-label': 'Chế độ chạy' }, modeSim, modeReal);
  const setMode = (real) => { if (running || busy) return; memory.real = real; modeSim.classList.toggle('active', !real); modeReal.classList.toggle('active', real); modeReal.classList.toggle('danger', real); sync(); };
  const cancelButton = h('button', { class: 'ghost', hidden: true, onclick: () => { void bridge.aiCancel().catch(() => {}); } }, 'Hủy');
  const taskBox = h('div', { 'data-testid': 'ai-task-preview' });
  const objectsBox = h('div', { 'data-testid': 'ai-objects', class: 'ai-objects' });
  const phasesBox = h('ol', { 'data-testid': 'ai-phases', class: 'ai-phases' });
  const twinHost = h('div', { class: 'twin-canvas ai-twin', 'data-testid': 'ai-twin' });
  const twinVeil = h('div', { class: 'ai-veil' }, swirl(32));
  const twinBar = h('div', { class: 'ai-bar' }, h('span'));
  const replayButton = h('button', { class: 'ghost', disabled: true, onclick: () => play() }, 'Phát lại');
  const twinNote = h('p', { class: 'faint ai-twin-note' }, 'Digital Twin: chưa có kế hoạch.');
  const twinBadge = h('span', { class: 'ai-chip' }, 'XEM TRƯỚC');
  const poseButton = h('button', { class: 'ghost', 'data-testid': 'ai-pose', onclick: () => readPose() }, 'Đọc tư thế robot');
  const stopButton = h('button', { class: 'ai-act stop', 'data-testid': 'ai-stop', disabled: true, onclick: () => { void bridge.aiStop().catch((e) => fail(e)); } }, 'STOP');
  const startHint = h('p', { class: 'ai-start-hint', role: 'status', 'data-testid': 'ai-start-hint' });
  const robotLine = h('p', { class: 'faint', 'data-testid': 'ai-robot' });
  const runBox = h('div', { class: 'ai-run', role: 'status', 'data-testid': 'ai-run' });
  const verifyBox = h('p', { class: 'faint', role: 'status', hidden: true, 'data-testid': 'ai-verify' });
  let verifiedRun = null;
  const runBar = h('div', { class: 'ai-bar big', hidden: true }, h('span'));
  const telemetry = h('div', { class: 'ai-telemetry', 'data-testid': 'ai-telemetry', hidden: true }, JOINTS.map((n, i) => h('div', {}, h('small', {}, JOINT_SHORT[i]), h('b', { 'data-joint': n }, '—'))));
  
  // ACT / SmolVLA run closed-loop like LeRobot's rollout: they end at this time budget (or STOP), not when "the actions run out"
  const durationInput = h('input', { type: 'number', min: '5', max: '120', step: '1', value: String(memory.durationS), 'data-testid': 'ai-duration', 'aria-label': 'Thời gian chạy tối đa (giây)',
    onchange: () => { memory.durationS = Number(durationInput.value) > 0 ? Number(durationInput.value) : memory.durationS; persist(); sync(); } });
  const durationLabel = h('label', { 'data-testid': 'ai-duration-label', title: 'Model chạy vòng kín: quan sát → action → quan sát… đến hết thời gian này hoặc bấm STOP. Hết thời gian không có nghĩa là tác vụ đã xong.' }, 'Thời gian chạy tối đa (s)', durationInput);
  const durationOk = () => Number.isFinite(Number(durationInput.value)) && Number(durationInput.value) > 0 && Number(durationInput.value) <= 120;
  const setupBox = h('details', { class: 'ai-setup', 'data-testid': 'ai-setup' });

  const fail = (error) => { errorBox.textContent = aiErrorText(error); };
  const sample = () => data?.samples?.find((s) => s.id === sourceSelect.value) || null;
  const VERIFY_CHECKSUM = { VERIFIED: 'checksum khớp server', CHECKSUM_MISMATCH: 'checksum KHÔNG khớp', REVISION_MISMATCH: 'sai revision' };
  /** Three separate facts: file checksum (a hash comparison), runtime check (not run here) and the physical task (never verified by a hash). */
  const verificationText = (m) => (m?.verification
    ? ` · ${VERIFY_CHECKSUM[m.verification.checksum] || m.verification.checksum}${m.verification.reported ? ' (đã báo lên server)' : ' (chưa báo được lên server)'} · runtime chưa thử · tác vụ vật lý chưa xác minh`
    : ' · chưa xác minh checksum trên máy này');
  const model = () => (schoolModel()?.state === 'ready' ? data?.models?.find((m) => m.repo === modelSelect.value) || null : null);
  // The cameras of ACT / SmolVLA are the ones the checkpoint's observation schema names (observation.images.<slot>); the Head camera feeds every slot but `wrist`/`handeye`, the Wrist camera
  // those two. A model that needs only `front` needs no Wrist camera. With no model chosen yet the Head camera is still shown live.
  const schemaRecord = () => data?.models?.find((m) => m.repo === modelSelect.value) || null;
  const slots = () => memory.method === 'hybrid' ? ['top'] : (schemaRecord()?.cameras ? schemaRecord().cameras.filter((c) => !c.includes('empty_camera')).map((c) => c.replace('observation.images.', '')) : ['front']);
  const setBar = (bar, fraction) => { bar.firstChild.style.transform = `scaleX(${Math.max(0, Math.min(1, fraction))})`; };
  const lift = (veil) => { veil.classList.add('gone'); };

  const calibrationValid = () => Boolean(data?.calibration) && (!memory.calibrationCamera || !topLabel || memory.calibrationCamera === topLabel);
  const halogenPrompt = () => memory.method === 'hybrid' && /halogen|bóng đèn|bulb/i.test(prompt.value);
  const heightsSet = () => heightMm(graspInput) > 0 && heightMm(placeInput) > 0;
  const offsetsState = { loaded: null, reference: null, group: 'gap', note: '', open: false, failed: false };
  const setupIssues = () => {
    if (memory.method !== 'hybrid') return [];
    const issues = [];
    if (!data?.calibration) issues.push('calibration camera'); else if (!calibrationValid()) issues.push('camera đã đổi: calibration lại');
    const saved = offsetsState.loaded?.gap;      // the heights may also be saved in grasp-offsets.json
    if (halogenPrompt() && !heightsSet() && !(saved?.cao_tcp_so_voi_ban_mm != null && saved?.cao_tcp_khi_tha_so_voi_ban_mm != null)) issues.push('chiều cao kẹp/thả');
    return issues;
  };
  /** Why Run cannot be pressed, or '' when it can. A disabled button always says why. */
  const idleReason = () => !data?.runtime?.ready ? 'Môi trường AI chưa sẵn sàng.' : running ? 'Robot đang chạy.' : busy ? 'Đang xử lý…' : cal.on ? 'Đang calibration: hoàn thành hoặc bấm Thoát.'
    : !prompt.value.trim() ? 'Nhập câu lệnh.' : memory.method !== 'hybrid' && memory.real && !durationOk() ? 'Thời gian chạy tối đa phải trong (0, 120] giây.' : memory.method !== 'hybrid' && !model() ? 'Chọn một model đã tải về máy.' : '';

  const sync = () => {
    persist();
    const reason = idleReason();
    planSwirl.style.display = busy ? '' : 'none'; runSwirl.style.display = busy ? '' : 'none';
    planText.textContent = 'Xem thử'; runText.textContent = busy ? 'Đang xử lý' : 'Run';
    planButton.classList.toggle('working', busy);
    cancelButton.hidden = !busy;
    planButton.disabled = Boolean(reason); runButton.disabled = Boolean(reason);
    poseButton.disabled = busy || running || cal.on || !data?.robot?.commissioned;
    stopButton.disabled = !running;
    stopButton.classList.toggle('live', running);
    const blockers = memory.result?.physicalBlockers || [];
    startHint.textContent = running ? 'Robot đang chạy. STOP tắt torque ngay: tay robot có thể rơi.'
      : reason ? reason
      : memory.real && blockers.length && memory.result?.trajectory ? `Chưa chạy robot thật được: ${blockers[0]}`
      : memory.real ? `Robot thật: Run lập kế hoạch, kiểm tra rồi tự chạy. Giữ vùng làm việc trống, tay gần công tắc nguồn.${data?.calibration ? ` Calibration: kiểm tra ${data.calibration.checkMm ?? 'chưa có'} mm, chênh cao ${data.calibration.zSpreadMm ?? '?'} mm.` : ''}` : 'Mô phỏng: Run chỉ chạy trên Digital Twin, robot không cử động.';
    startHint.dataset.tone = running || memory.real ? 'warn' : '';
    const issues = setupIssues();
    setupBox.dataset.issues = String(issues.length);
  };

  function drawMethods() {
    methodBar.replaceChildren(...METHODS.map(([key, label]) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(memory.method === key), class: memory.method === key ? 'active' : '', 'data-testid': `ai-method-${key}`,
      onclick: () => { if (memory.method === key || busy || running) return; memory.method = key; memory.source = ''; clearResult(); drawMethods(); drawLists(); void openSources(); } }, label)));
    methodHint.textContent = HINT[memory.method];
    durationLabel.style.display = memory.method === 'hybrid' ? 'none' : '';
  }

  function drawExamples() {
    const list = memory.method === 'hybrid' ? EXAMPLES : [...new Set((data?.samples || []).filter((s) => s.for === memory.method).map((s) => s.prompt))];
    examples.replaceChildren(...list.map((text) => h('button', { type: 'button', class: 'ai-example', onclick: () => { prompt.value = memory.prompt = text; clearResult(); prompt.focus(); } }, text)));
  }

  function drawLists() {
    const models = (school?.models || []).filter((m) => m.type === memory.method);       // only what the school allows; the server decides
    modelSelect.replaceChildren(...models.map((m) => h('option', { value: m.repo }, `${m.repo} · ${STATE_TEXT[m.state] || m.state}`)));
    if (models.some((m) => m.repo === memory.model)) modelSelect.value = memory.model;
    memory.model = modelSelect.value;
    modelSelect.closest('label')?.toggleAttribute('hidden', memory.method === 'hybrid');
    detectorSelect.closest('label')?.toggleAttribute('hidden', memory.method !== 'hybrid' || !data?.yolo);
    detectorSelect.value = data?.yolo ? memory.detector || 'yolo' : 'color';
    const samples = (data?.samples || []).filter((s) => s.for === memory.method);
    sourceSelect.replaceChildren(h('option', { value: '' }, 'Camera đang cắm (live)'), ...samples.map((s) => h('option', { value: s.id }, s.label)));
    sourceSelect.value = samples.some((s) => s.id === memory.source) ? memory.source : '';      // the live camera, always, unless the Operator picked a sample: a sample is never substituted silently
    memory.source = sourceSelect.value;
    drawExamples();
    drawModel();
  }

  function drawModel() {
    const m = model(), task = data?.tasks?.[m?.repo];
    modelStatus.textContent = memory.method === 'hybrid' ? data?.yolo ? 'Bộ phát hiện: YOLO halogen (mặc định). Màu (OpenCV) chỉ cho khối màu; bóng halogen không bao giờ dùng bộ phát hiện màu.' : 'Chưa có weights YOLO halogen (~/.local/share/vista-vla/yolo/halogen.pt): chưa gắp được bóng halogen. Bộ phát hiện màu chỉ cho khối màu.'
      : m ? `Đã tải · license ${m.license} · ${Math.round(m.sizeBytes / 1e6)} MB${verificationText(schoolModel())} · camera: ${slots().join(', ')}${task ? ` · tác vụ: ${task.task}. ${task.note}` : ' · chưa khai báo tác vụ'}`
        : school?.error ? `Chưa đồng bộ được model của trường (${school.error}). Không thể lập kế hoạch cho ACT/SmolVLA cho tới khi đồng bộ lại.`
        : schoolModel() ? `${schoolModel().name || schoolModel().repo}: ${STATE_TEXT[schoolModel().state]}${schoolModel().progress ? ` · ${schoolModel().progress}` : ''}${schoolModel().error ? ` · ${schoolModel().error.message}` : ''}. Chưa nghiệm thu robot thật.`
        : 'Trường chưa bật model nào cho phương án này (School Admin bật ở Web → AI Models).';
    const sm = schoolModel();
    downloadButton.hidden = memory.method === 'hybrid' || !sm || !['not_downloaded', 'error'].includes(sm.state);
    sync();
  }

  // One camera service for the three methods: a Head/Wrist stream stays open while the Operator switches tabs (or leaves and returns within a moment); it is only closed when no tab
  // needs it any more, when the Operator chooses another camera, or a short while after the panel is left.
  const frameStats = {};      // per slot: the browser's own count of frames presented, when the last one arrived and the recent arrival times (fps)
  const forgetStreams = () => { streams = {}; videos = {}; canvases = {}; for (const k of Object.keys(frameStats)) delete frameStats[k]; };
  const closePooled = (role) => { pool[role]?.stream.getTracks().forEach((t) => t.stop()); delete pool[role]; };

  let sourceToken = 0, opening = false;
  const broken = new Set();        // roles whose chosen camera is connected but gives no picture: reopened with a growing pause
  let retryAt = 0, retryDelay = 1000;
  /** The one place the camera badge comes from: what is really open and delivering, never what was asked for. */
  function drawBadge() {
    const chosen = sample(), open = Object.keys(videos).length;
    const [text, tone] = chosen ? ['ẢNH MẪU', ''] : opening ? ['ĐANG MỞ…', ''] : open ? (Object.keys(videos).every(hasFrame) ? ['LIVE', 'live'] : ['ĐANG CHỜ HÌNH…', ''])
      : ['head', 'wrist'].some(selectionFor) ? ['MẤT HÌNH', 'bad'] : ['KHÔNG CÓ CAMERA', 'bad'];
    sourceBadge.textContent = text; sourceBadge.className = `ai-chip ${tone}`;
    reconnectButton.disabled = running || opening || Boolean(chosen);
    cameras.parentElement?.classList.toggle('offline', !chosen && !opening && !open);
  }
  /** Without the browser's frame callback only the track state can be judged. */
  const hasFrame = (slot) => { const s = frameStats[slot]; return Boolean(s) && (!s.supported || (s.at !== null && performance.now() - s.at <= STALE_MS)); };
  function captionOf(slot) {
    const track = streams[slot]?.getVideoTracks()[0], s = frameStats[slot];
    if (!track) return;
    const span = s?.times.length > 1 ? (s.times.at(-1) - s.times[0]) / 1000 : 0;
    const node = cameras.querySelector(`[data-caption="${slot}"]`);
    if (node) node.textContent = `${SLOT_LABEL[slot] || slot} · ${cameraConfig.describe(cameraConfig.parseLabel(track.label))}${span > 0 && hasFrame(slot) ? ` · ${Math.round((s.times.length - 1) / span)} fps` : ''}`;
  }
  const blank = (canvas, text) => { const context = canvas?.getContext('2d'); if (!context) return; context.fillStyle = '#0c1011'; context.fillRect(0, 0, 640, 480); if (text) { context.fillStyle = '#ecf2f1'; context.font = '600 20px sans-serif'; context.fillText(text, 24, 240); } };
  /** A camera stopped giving pictures: release it, forget everything that came from its frames, and try the SAME camera again. */
  function loseCameras(lost) {
    for (const role of [...new Set(lost.map(cameraConfig.roleOf))]) {
      closePooled(role); broken.add(role);
      cameraNotice[role] = `${role === 'wrist' ? 'Wrist Camera' : 'Head Camera'}: không còn nhận được hình. Đang thử kết nối lại đúng camera đã chọn.`;
      for (const slot of Object.keys(videos).filter((s) => cameraConfig.roleOf(s) === role)) {
        delete videos[slot]; delete streams[slot]; delete frameStats[slot]; delete memory.frames[slot];
        blank(canvases[slot], 'Mất hình');
      }
    }
    retryAt = performance.now() + retryDelay;
    clearResult(); syncLive(); drawCameraLists(); drawBadge(); sync();
  }
  let capsSeen = '';
  function watchCameras() {
    if (!alive || opening || sample()) return;
    const now = performance.now();
    if (document.hidden) { for (const s of Object.values(frameStats)) { s.since = now; if (s.at !== null) s.at = now; } return; }      // a hidden window presents no frames
    const dead = Object.keys(videos).filter((slot) => {
      const track = streams[slot]?.getVideoTracks()[0], s = frameStats[slot];
      if (!track || track.readyState !== 'live') return true;
      if (!s?.supported) return false;
      return s.at === null ? now - s.since > FIRST_FRAME_MS : now - s.at > STALE_MS;
    });
    if (dead.length) { loseCameras(dead); return; }
    const slotsOpen = Object.keys(videos);
    if (!broken.size && slotsOpen.length && slotsOpen.every(hasFrame)) retryDelay = 1000;
    slotsOpen.forEach(captionOf);
    const caps = JSON.stringify(['head', 'wrist'].map((role) => trackOf(role)?.getCapabilities?.() || null));     // a driver reports its controls some time after the start
    if (caps !== capsSeen) { capsSeen = caps; drawExposures(); }
    drawBadge();
    if (broken.size && now >= retryAt && [...broken].some((role) => cameraConfig.resolve(selectionFor(role), inputs).status === 'ok')) {
      retryDelay = Math.min(10_000, retryDelay * 2); retryAt = now + retryDelay;
      void openSources();
    }
  }
  const watchdog = setInterval(watchCameras, 500);
  async function reconnect() {
    if (running) return;
    for (const role of ['head', 'wrist']) { closePooled(role); delete cameraNotice[role]; }
    broken.clear(); retryDelay = 1000; clearResult();
    await openSources();
  }
  /** A camera was plugged, unplugged or lost: reopen only when what is open no longer matches the saved choice (or a saved camera came back). Never picks another camera. */
  async function reopenAfterChange() {
    if (!alive) return;
    await refreshCameraList();
    if (sample()) return;
    const openRoles = new Set(Object.keys(videos).map(cameraConfig.roleOf));
    const needed = (role) => slots().some((slot) => cameraConfig.roleOf(slot) === role);
    const stale = ['head', 'wrist'].some((role) => {
      const selection = selectionFor(role), found = cameraConfig.resolve(selection, inputs);
      if (openRoles.has(role)) return !selection || found.status !== 'ok' || !isLive(role);      // what is open is gone, or was deselected
      return Boolean(selection) && needed(role) && found.status === 'ok';                         // a saved camera that is needed came back
    });
    if (stale) await openSources();
  }
  const isLive = (role) => Object.entries(streams).some(([slot, stream]) => cameraConfig.roleOf(slot) === role && stream.getVideoTracks().some((t) => t.readyState === 'live'));
  const onDeviceChange = () => { void reopenAfterChange(); };
  navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
  async function openSources() {
    stopLive(); forgetStreams();
    const chosen = sample();
    if (chosen && (!prompt.value || data.samples.some((s) => s.prompt === prompt.value))) prompt.value = memory.prompt = chosen.prompt;
    const mine = ++sourceToken;
    opening = true; drawBadge(); drawExposures();
    for (const canvas of cameras.querySelectorAll('canvas')) blank(canvas, 'Đang mở camera…');      // the previous camera's last picture does not stay up
    const figures = [];
    const opened = {};                                           // role -> { stream, track }: two slots with the same role share one camera
    if (!chosen) { await refreshCameraList(); if (!alive || mine !== sourceToken) return; }
    for (const slot of slots()) {
      const role = cameraConfig.roleOf(slot), selection = chosen ? null : selectionFor(role);
      const canvas = h('canvas', { width: '640', height: '480', 'data-testid': `ai-canvas-${slot}`, onclick: (event) => clickImage(slot, event) });
      canvases[slot] = canvas;
      const caption = h('figcaption', { 'data-caption': slot }, SLOT_LABEL[slot] || slot);
      const figure = h('figure', {}, canvas, caption);
      figures.push(figure);
      if (chosen) {
        const url = chosen.previews?.[slot];
        if (url) { const img = await loadImage(url); if (!alive) return; canvas.getContext('2d').drawImage(img, 0, 0, 640, 480); memory.frames[slot] = url; }
        continue;
      }
      const roleName = role === 'wrist' ? 'Wrist Camera' : 'Head Camera';
      const expected = (text) => Object.assign(new Error(text), { expected: true });
      try {
        if (!selection) throw expected(`chưa chọn ${roleName} (phía trên khung hình).`);
        const found = cameraConfig.resolve(selection, inputs);
        if (found.status !== 'ok') throw expected(`${roleName} ${found.status === 'ambiguous' ? 'có nhiều thiết bị trùng tên, hãy chọn lại' : 'đã bị ngắt'}: ${cameraConfig.describe(selection)}. ${found.status === 'ambiguous' ? '' : 'Cắm lại hoặc chọn camera khác; ứng dụng không tự đổi sang camera khác.'}`);
        if (role === 'wrist' && opened.head?.deviceId === found.device.deviceId) throw expected('đang chọn trùng camera với Head Camera; hãy chọn camera cổ tay khác.');
        if (!opened[role]) {
          const pooled = pool[role];
          const reusable = pooled && pooled.deviceId === found.device.deviceId && pooled.stream.getVideoTracks().some((t) => t.readyState === 'live');
          if (!reusable) closePooled(role);
          const stream = reusable ? pooled.stream : await within(navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: found.device.deviceId }, width: 640, height: 480 }, audio: false }),
            OPEN_TIMEOUT_MS, 'camera không phản hồi khi mở (đang bận hoặc lỗi USB). Bấm Kết nối lại.', stopTracks);
          if (!alive || mine !== sourceToken) { if (!reusable) stream.getTracks().forEach((t) => t.stop()); return; }
          const track = stream.getVideoTracks()[0];
          if (!reusable) { pool[role] = { deviceId: found.device.deviceId, stream }; track.addEventListener('ended', () => pool.onLost?.(stream)); }
          cameraNotice[role] = await applyExposure(track, selection);
          if (found.device.deviceId !== selection.deviceId) { const renewed = cameraConfig.selectionOf(found.device); if (role === 'wrist') camConfig.wrist = renewed; else camConfig.head = renewed; saveCameras(); }
          opened[role] = { stream, track, deviceId: found.device.deviceId };
        }
        const { stream, track } = opened[role];
        if (role === 'head') topLabel = track.label;
        streams[slot] = stream;
        const video = h('video', { muted: true, playsinline: true }); video.muted = true; video.srcObject = stream; await within(video.play(), OPEN_TIMEOUT_MS, 'camera mở được nhưng không phát hình.'); if (!alive || mine !== sourceToken) return; videos[slot] = video; watchFrames(slot, video);
        broken.delete(role);
      } catch (error) {
        const text = error?.expected ? error.message : 'không mở được camera (đang bị chương trình khác dùng, hoặc đã rút).';
        cameraNotice[role] = `${roleName}: ${text}`;
        if (selection && cameraConfig.resolve(selection, inputs).status === 'ok' && !(role === 'wrist' && opened.head?.deviceId === cameraConfig.resolve(selection, inputs).device.deviceId)) { broken.add(role); closePooled(role); retryAt = performance.now() + retryDelay; }
        caption.textContent = `${SLOT_LABEL[slot] || slot}: ${text}`;
      }
    }
    if (mine !== sourceToken) return;
    for (const role of ['head', 'wrist']) if (!opened[role]) closePooled(role);       // a camera no tab needs any more is released
    drawCameraLists();
    cameras.replaceChildren(...figures);
    cameras.dataset.count = String(figures.length);
    opening = false;
    if (!chosen && !videos.top && slots().includes('top')) clearResult();
    Object.keys(videos).forEach(captionOf);
    drawBadge();
    lift(cameraVeil);
    setTimeout(() => { if (alive && mine === sourceToken) drawExposures(); }, 600);     // Chromium fills a track's exposure capabilities a moment after it starts
    syncLive();
    paint();
    sync();
  }

  /** Boxes with a filled tag so they stay readable on any image; the object to pick is drawn thicker. */
  function overlay(context) {
    const r = memory.result;
    context.font = '600 17px sans-serif'; context.textBaseline = 'alphabetic';
    const seen = liveFresh() ? live.detections : r?.detections || [];
    for (const d of seen) {                                   // masks first, so the boxes and tags stay readable on top of them
      if (!d.polygon?.length) continue;
      const free = d.valid !== false, chosen = d.role === 'place' || (r?.place?.polygon && near(d, { label: d.label, center: r.place.pixel }));
      context.beginPath(); d.polygon.forEach(([x, y], i) => (i ? context.lineTo(x, y) : context.moveTo(x, y))); context.closePath();
      context.globalAlpha = chosen ? 0.55 : 0.3; context.fillStyle = free ? '#5cc8ff' : '#7a8588'; context.fill(); context.globalAlpha = 1;
      context.strokeStyle = free ? '#5cc8ff' : '#7a8588'; context.lineWidth = chosen ? 4 : 2; context.stroke();
    }
    for (const d of seen) {
      const [x0, y0, x1, y1] = d.bbox, hole = d.kind === 'hole', free = d.valid !== false;
      const pick = d.role === 'pick' || (!d.role && !hole && near(d, r?.target)), place = d.role === 'place';
      const color = !free ? '#7a8588' : hole ? '#5cc8ff' : BOX[d.color] || '#ecf2f1';
      context.strokeStyle = color; context.lineWidth = pick || place ? 5 : 2; context.setLineDash(free ? [] : [6, 5]);
      context.strokeRect(x0, y0, x1 - x0, y1 - y0); context.setLineDash([]);
      const name = hole ? 'ô trống' : d.label;
      const tag = `${name} ${Math.round(d.confidence * 100)}%${pick ? ' · GẮP' : ''}${place ? ' · ĐẶT' : ''}${free ? '' : ` · bỏ qua: ${d.reason}`}`;
      const width = context.measureText(tag).width + 12, top = Math.max(0, y0 - 24);
      context.fillStyle = color; context.fillRect(x0 - 1, top, width, 24);
      context.fillStyle = '#0c1011'; context.fillText(tag, x0 + 5, top + 17);
    }
    if (r?.pick?.centerPixel && r?.pick?.gripPixel) {            // the object (bbox centre) and where the jaw tip is sent after the jaw offset, on the same camera image
      const [ox, oy] = r.pick.centerPixel, [gx, gy] = r.pick.gripPixel;
      context.lineWidth = 3; context.strokeStyle = '#f1b75b'; context.fillStyle = '#f1b75b';
      context.beginPath(); context.moveTo(ox - 16, oy); context.lineTo(ox + 16, oy); context.moveTo(ox, oy - 16); context.lineTo(ox, oy + 16); context.stroke();
      context.strokeStyle = '#ff6b6b'; context.fillStyle = '#ff6b6b'; context.setLineDash([5, 4]); context.beginPath(); context.moveTo(ox, oy); context.lineTo(gx, gy); context.stroke(); context.setLineDash([]);
      context.beginPath(); context.arc(gx, gy, 9, 0, 7); context.stroke(); context.beginPath(); context.arc(gx, gy, 2.5, 0, 7); context.fill();
      const note = r.pick.method === 'reference' ? `tâm khung (+) · mũi ngàm cố định (○) sau offset ${r.pick.shiftMm} mm · bộ ${r.pick.offsetSet}: phải ${r.pick.offsets.phai_anh_mm}, lên ${r.pick.offsets.len_anh_mm} (repo: ${r.pick.referenceOffsets.phai_anh_mm}, ${r.pick.referenceOffsets.len_anh_mm})${r.pick.posture ? ` · ngàm nghiêng ${r.pick.posture?.jawTiltDeg ?? '?'}° (tải tay máy ${(r.pick.posture?.candidates || []).filter((c) => c.peakLoadNm != null).map((c) => `${c.tiltDeg}°: ${c.peakLoadNm} N·m`).join(', ') || 'không tính'})` : ''}${r.pick.heightsMm ? ` · cao so với bàn: di chuyển ${r.pick.heightsMm.travel}${r.pick.heightSource?.travel === 'default' ? ' (mặc định: cao nhất với tới được)' : ''}, tiếp cận ${r.pick.heightsMm.hover}, gắp ${r.pick.heightsMm.grasp}, nâng ${r.pick.heightsMm.lift}, thả ${r.pick.dropHeightMm} mm` : ''}` : `tâm vật (+) · tâm kẹp (○) cách ${r.pick.shiftMm} mm`;
      context.font = '600 14px sans-serif'; const w = context.measureText(note).width + 10;
      context.fillStyle = 'rgba(12,16,17,.82)'; context.fillRect(6, 456, w, 20); context.fillStyle = '#ecf2f1'; context.fillText(note, 11, 471);
    }
    if (r?.place?.pixel) {
      const [x, y] = r.place.pixel; context.strokeStyle = '#ecf2f1'; context.lineWidth = 3;
      context.beginPath(); context.arc(x, y, 14, 0, 7); context.moveTo(x - 22, y); context.lineTo(x + 22, y); context.moveTo(x, y - 22); context.lineTo(x, y + 22); context.stroke();
      context.fillStyle = '#ecf2f1'; context.fillText('ĐẶT', x + 18, y - 16);
    }
    if (cal.on) {
      const step = calStep();
      if (step === 'points') {
        const corners = [[110, 90], [530, 90], [110, 390], [530, 390]];
        context.lineWidth = 2; context.font = '600 15px sans-serif';
        corners.forEach(([x, y], i) => {
          if (i < cal.points.length) return;
          const next = i === cal.points.length;
          context.strokeStyle = context.fillStyle = next ? '#f1b75b' : 'rgba(236,242,241,.35)';
          context.beginPath(); context.moveTo(x - 12, y - 12); context.lineTo(x + 12, y + 12); context.moveTo(x + 12, y - 12); context.lineTo(x - 12, y + 12); context.stroke();
          context.fillText(String(i + 1), x + 16, y - 10);
        });
      }
      const dot = ([x, y], text, fill) => { context.fillStyle = fill; context.beginPath(); context.arc(x, y, 8, 0, 7); context.fill(); context.fillStyle = '#0c1011'; context.font = '700 11px sans-serif'; context.fillText(text, x - 3.5 * text.length, y + 4); };
      cal.points.forEach((p, i) => dot(p, String(i + 1), '#6bd49a'));
      if (cal.check) dot(cal.check, 'K', '#6aa8ff');
      if (cal.tray) dot(cal.tray, 'T', '#ecf2f1');
      if (cal.pending) {
        const [x, y] = cal.pending.pixel, spin = performance.now() / 180;
        context.strokeStyle = '#f1b75b'; context.lineWidth = 3;
        context.beginPath(); context.arc(x, y, 11, spin, spin + 4.2); context.stroke();
      }
    }
  }

  /** Live video, or the chosen sample image, with the boxes of the last plan. */
  async function paint() {
    for (const [slot, canvas] of Object.entries(canvases)) {
      const context = canvas.getContext('2d');
      if (videos[slot]) context.drawImage(videos[slot], 0, 0, 640, 480);
      else if (sample() && memory.frames[slot]) { const img = await loadImage(memory.frames[slot]); if (!alive) return; context.drawImage(img, 0, 0, 640, 480); }
      else continue;
      if (slot === 'top') overlay(context);
    }
  }
  const painter = setInterval(() => { if (Object.keys(videos).length) void paint(); }, 66);

  // ---- live object detection (Vision + FK/IK with a camera open): one frame in flight, results drawn over the newest video frame ------------------
  const liveFresh = () => liveRunning && live && performance.now() - live.at < LIVE_FRESH_MS;
  const liveWanted = () => alive && !document.hidden && memory.method === 'hybrid' && Boolean(videos.top) && Boolean(data?.runtime?.ready) && !cal.on;   // calibration pauses the detector: less load while the arm is read

  function updateChip() {
    const parts = [];
    if (liveRunning) parts.push(live ? `Trực tiếp · ${liveFps.toFixed(1)} FPS · ${Math.round(live.seconds * 1000)} ms · ${live.detections.filter((d) => d.kind !== 'hole').length} vật · ${live.detections.filter((d) => d.kind === 'hole').length} ô trống` : 'Trực tiếp · đang khởi động bộ nhận diện…');
    if (liveError) parts.push(liveError);
    if (memory.resultAt) parts.push(`Preview lúc ${clock(memory.resultAt)}`);
    detectionChip.textContent = parts.join(' · ');
    detectionChip.hidden = !parts.length;
  }

  function stopLive() {
    const was = liveRunning;
    liveRunning = false; liveToken += 1; live = null; liveFps = 0; liveErrors = 0;
    if (was) {
      // A frame that was already on its way may reach the main process after this stop and start a detector again: stop once more when it has settled.
      const pending = inflight, stop = () => bridge.aiDetectStop?.().catch(() => {});
      void stop(); pending?.then(stop, stop);
    }
    updateChip();
  }

  function syncLive() {
    if (liveWanted()) { if (!liveRunning) void runLive(); } else if (liveRunning) stopLive();
  }

  async function runLive() {
    const token = ++liveToken;
    liveRunning = true; liveError = ''; live = null; updateChip();
    const scratch = document.createElement('canvas'); scratch.width = 640; scratch.height = 480;
    let last = 0;
    while (token === liveToken && liveRunning) {
      const began = performance.now(), video = videos.top;
      if (busy || !video || video.readyState < 2) { await wait(150); continue; }
      scratch.getContext('2d').drawImage(video, 0, 0, 640, 480);   // the frame that is sent is the frame the boxes belong to
      try {
        inflight = bridge.aiDetect({ id: `f${++frameNo}`, image: scratch.toDataURL('image/jpeg', 0.7), detector: detectorSelect.value });
        const reply = await inflight;
        if (token !== liveToken) return;
        const now = performance.now();
        if (last) liveFps = liveFps ? liveFps * 0.7 + (1000 / (now - last)) * 0.3 : 1000 / (now - last);
        last = now; liveErrors = 0; liveError = '';
        live = { at: began, detections: reply.detections || [], seconds: reply.seconds || 0 };
        drawObjects(true);
      } catch (error) {
        if (token !== liveToken) return;
        const text = aiErrorText(error);
        if (/\((BUSY|CANCELLED)\)/.test(text)) { await wait(200); continue; }
        liveErrors += 1;
        if (liveErrors >= 3) { stopLive(); liveError = `Nhận diện trực tiếp đã dừng: ${text}`; updateChip(); return; }
        await wait(1000); continue;
      }
      updateChip();
      await wait(Math.max(0, LIVE_INTERVAL_MS - (performance.now() - began)));
    }
  }
  const onVisibility = () => syncLive();
  document.addEventListener('visibilitychange', onVisibility);

  function grab() {
    const frames = {};
    for (const [slot, video] of Object.entries(videos)) {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
      canvas.getContext('2d').drawImage(video, 0, 0, 640, 480);
      frames[slot] = canvas.toDataURL('image/jpeg', 0.92);
    }
    return frames;
  }

  /** Counts the frames a camera really delivers (the video element's own presentedFrames), so a request for frames can say how old the newest one is and how fast the camera runs. */
  function watchFrames(slot, video) {
    const stats = frameStats[slot] = { n: 0, at: null, times: [], mediaTime: null, since: performance.now(), supported: typeof video.requestVideoFrameCallback === 'function' };
    if (!stats.supported) return;
    const tick = (now, meta) => {
      stats.n = meta.presentedFrames; stats.at = now; stats.mediaTime = meta.mediaTime; stats.times.push(now);
      if (stats.times.length > 60) stats.times.shift();
      if (videos[slot] === video) video.requestVideoFrameCallback(tick);
    };
    video.requestVideoFrameCallback(tick);
  }
  function frameMeta() {
    const now = performance.now(), meta = {};
    for (const [slot, s] of Object.entries(frameStats)) {
      const span = s.times.length > 1 ? (s.times.at(-1) - s.times[0]) / 1000 : 0;
      meta[slot] = { seq: s.n, ageMs: s.at === null ? null : Math.round(now - s.at), fps: span > 0 ? Math.round(((s.times.length - 1) / span) * 10) / 10 : null };
    }
    return meta;
  }

  /** Mounted as soon as the panel opens, behind a veil, so the first Preview does not wait for it. */
  function ensureTwin() {
    if (twin) return Promise.resolve(twin);
    twinLoading ||= within(mountTwinViewer(twinHost), 30_000, 'Digital Twin nạp quá lâu.', (viewer) => viewer?.dispose?.()).then((viewer) => { if (!alive) { viewer.dispose(); return viewer; } twin = viewer; lift(twinVeil); return viewer; },
      (error) => { twinLoading = null; lift(twinVeil); if (alive) twinNote.textContent = `Không nạp được Digital Twin: ${error.message}`; throw error; });
    return twinLoading;
  }
  const show = (joints, gripper) => twin?.setPose(poseFromReadings(Object.fromEntries(JOINTS.map((n, i) => [n, i === 5 ? gripper : joints[i]]))).radians, { snap: true });

  function highlightPhase(name) {
    if (name === activePhase) return;
    activePhase = name;
    for (const li of phasesBox.children) li.classList.toggle('active', li.dataset.phase === name);
  }

  async function play() {
    clearInterval(player);
    const points = memory.result?.trajectory;
    if (!points?.length) return;
    try { await ensureTwin(); } catch (error) { twinNote.textContent = `Không mở được Digital Twin: ${error.message}`; return; }
    if (!alive) return;
    twinBadge.textContent = 'XEM TRƯỚC'; twinBadge.className = 'ai-chip';
    const total = points.at(-1).t || 1;
    const began = performance.now();      // plays in the plan's own time: a throttled timer (hidden window) skips ahead instead of running late
    player = setInterval(() => {
      const elapsed = (performance.now() - began) / 1000;
      let i = points.findIndex((point) => point.t >= elapsed);
      if (i < 0) i = points.length - 1;
      const p = points[i];
      show(p.joints, p.gripper);
      highlightPhase(p.phase);
      setBar(twinBar, p.t / total);
      twinNote.textContent = `Mô phỏng · ${PHASE_LABEL[p.phase] || p.phase} · ${p.t.toFixed(1)} / ${total.toFixed(1)} s`;
      if (i >= points.length - 1) { clearInterval(player); twinNote.textContent += ' · hết'; highlightPhase(''); }
    }, 100);
  }

  function clearResult() {
    memory.result = null; memory.resultAt = null; clearInterval(player); activePhase = '';
    taskBox.replaceChildren(); objectsBox.replaceChildren(h('p', { class: 'faint' }, 'Chưa xem trước.')); phasesBox.replaceChildren(h('li', { class: 'faint' }, 'Chưa có kế hoạch.'));
    updateChip(); setBar(twinBar, 0);
    replayButton.disabled = true; twinNote.textContent = 'Digital Twin: chưa có kế hoạch.'; errorBox.textContent = ''; void paint(); sync();
  }

  let objectsAt = 0;
  function drawObjects(throttled = false) {
    const r = memory.result, now = performance.now();
    if (throttled && now - objectsAt < 1000) return;   // live boxes change several times a second; the list follows once a second so it does not flicker
    objectsAt = now;
    if (memory.method !== 'hybrid') { objectsBox.replaceChildren(h('p', { class: 'faint' }, 'Policy không tách từng vật: nó nhìn cả ảnh và cho ra action.')); return; }
    const found = liveFresh() ? live.detections : r?.detections;
    if (!found) { objectsBox.replaceChildren(h('p', { class: 'faint' }, 'Chưa xem trước.')); return; }
    objectsBox.replaceChildren(found.length ? h('ul', {}, found.map((d) => {
      const chosen = near(d, r?.target);
      return h('li', { class: chosen ? 'chosen' : '' }, h('i', { style: `background:${BOX[d.color] || '#ecf2f1'}` }), h('span', {}, `${d.label}${COLOR_NAME[d.color] ? ` (${COLOR_NAME[d.color]})` : ''}`), h('b', {}, `${Math.round(d.confidence * 100)}%`), chosen ? h('em', {}, 'sẽ gắp') : '');
    })) : h('p', { class: 'faint' }, 'Không thấy vật nào trong ảnh.'));
  }

  function drawPhases() {
    const points = memory.result?.trajectory;
    if (!points?.length) { phasesBox.replaceChildren(h('li', { class: 'faint' }, 'Chưa có kế hoạch.')); return; }
    const list = [];
    for (const p of points) { const last = list.at(-1); if (last?.name === p.phase) last.end = p.t; else list.push({ name: p.phase, start: p.t, end: p.t }); }
    const shown = list.filter((x) => x.name !== 'start' || list.length === 1);
    phasesBox.replaceChildren(...shown.map((x, i) => h('li', { 'data-phase': x.name }, h('span', { class: 'n' }, String(i + 1)), h('span', {}, PHASE_LABEL[x.name] || x.name), h('small', {}, `${Math.max(0.1, x.end - x.start).toFixed(1)} s`), clearanceOf(x.name))));
  }
  /** What the station's own check measured for this phase: lowest tool point and lowest point of the whole gripper above the table (mm). */
  function clearanceOf(name) {
    const c = memory.result?.stationCheck?.clearance?.[name];
    return c ? h('small', { class: 'ai-clearance', 'data-testid': `ai-clearance-${name}`, title: 'Thấp nhất trong pha: mũi kẹp (TCP) và điểm thấp nhất của cả ngàm, tính từ mặt bàn' }, `TCP ${c.toolMm} mm · ngàm ${c.lowestMm} mm`) : '';
  }

  function drawResult() {
    const r = memory.result;
    drawObjects(); drawPhases();
    if (!r) return taskBox.replaceChildren();
    const fact = (k, v) => [h('dt', {}, k), h('dd', {}, v)];
    const s = r.summary, m = r.measurements;
    updateChip();
    taskBox.replaceChildren(
      h('div', { class: 'program-card-head' }, h('h3', {}, r.taskText || 'Kế hoạch'), h('span', { class: `op-badge ${r.trajectory ? 'ok' : 'bad'}` }, r.trajectory ? 'CÓ KẾ HOẠCH' : 'KHÔNG CHẠY ĐƯỢC')),
      r.refusal ? h('p', { class: 'err' }, `${r.refusal.reason} (${r.refusal.code})`) : '',
      h('dl', { class: 'program-summary' },
        ...(r.model ? fact('Model', `${r.model.repo} @ ${r.model.revision.slice(0, 10)}`) : []),
        ...(m ? fact('Suy luận', `${m.inferenceSeconds} s trên ${m.gpu || m.device} · nạp ${m.loadSeconds} s · VRAM ${m.peakVramMb} MB · RAM ${m.peakRamMb} MB`) : []),
        ...(r.observation ? fact('Ảnh vào model', Object.entries(r.observation).map(([slot, o]) => `${slot} ← ${o.role === 'wrist' ? 'Wrist' : 'Head'} Camera (${o.source === 'camera' ? 'live' : o.source === 'sample' ? 'ẢNH MẪU' : 'file'}, ${o.size[0]}×${o.size[1]}, #${o.fingerprint})`).join(' · ')) : []),
        ...(r.objectXY ? fact('Vật (bàn)', `x ${(r.objectXY[0] * 100).toFixed(1)} cm, y ${(r.objectXY[1] * 100).toFixed(1)} cm${r.placeXY ? ` → đặt x ${(r.placeXY[0] * 100).toFixed(1)}, y ${(r.placeXY[1] * 100).toFixed(1)} cm` : ''}`) : []),
        ...(s ? fact('Quỹ đạo', `${s.durationSeconds} s · tối đa ${s.maxSpeedDegS}°/s · đầu gắp thấp nhất ${s.minTipZmm} mm${r.chunk?.timeStretch > 1 ? ` · chậm lại ${r.chunk.timeStretch}×` : ''}`) : [])),
      r.physicalBlockers?.length ? h('div', { class: 'vla-note', 'data-testid': 'ai-blockers' }, h('strong', {}, 'Chỉ xem trước, chưa chạy được robot thật:'), h('ul', {}, r.physicalBlockers.map((b) => h('li', {}, b)))) : h('p', { class: 'faint' }, 'Đã qua kiểm tra giới hạn của trạm. Quan sát robot và để tay gần công tắc nguồn khi bấm Start.'),
      r.actions ? h('details', {}, h('summary', {}, `Action dự đoán (${r.actions.length} bước)`), h('div', { class: 'vla-table-wrap' }, h('table', { class: 'vla-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Bước'), JOINTS.map((n) => h('th', {}, n)))), h('tbody', {}, r.actions.map((row, i) => h('tr', {}, h('td', {}, String(i + 1)), row.map((v) => h('td', {}, v.toFixed(2))))))))) : '');
    replayButton.disabled = !r.trajectory;
  }

  async function guarded(work) {
    busy = true; errorBox.textContent = ''; sync();
    try { await work(); } catch (error) { if (alive) fail(error); } finally { busy = false; progress.textContent = ''; sync(); }
  }

  /** One planning pass: fresh camera frame, robot pose, detection, IK and the station's own checks. Runs before every real run; Preview is the same pass without the run. */
  async function planOnce() {
    clearResult();
    const chosen = sample();
    if (!chosen && data?.robot?.commissioned) { try { const { pose } = await bridge.aiPose(); robotLine.textContent = `Tư thế hiện tại (torque tắt): ${JOINTS.map((n, i) => `${n} ${pose[i]}`).join(' · ')}`; } catch { /* the plan will say the pose is unknown and nothing real starts */ } }
    const request = { method: memory.method, prompt: prompt.value, model: modelSelect.value, detector: detectorSelect.value, settings: heightsSet() ? { graspHeight: heightMm(graspInput) / 1000, placeHeight: heightMm(placeInput) / 1000 } : { graspHeight: SIM_PRESET.grasp / 1000, placeHeight: SIM_PRESET.place / 1000, preset: true } };
    if (!chosen && selectionFor('head') && !(videos.top || videos.front) ) throw new Error('Camera chưa có hình. Bấm Kết nối lại hoặc chọn camera khác.');
    if (!chosen && Object.keys(videos).some((slot) => !hasFrame(slot))) throw new Error('Camera chưa gửi ảnh mới. Chờ hình chạy lại rồi thử lại.');
    if (chosen) request.sample = chosen.id;
    else { request.images = grab(); request.imageSource = 'camera'; memory.frames = { ...request.images }; }
    memory.result = await bridge.aiPlan(request);
    memory.resultAt = Date.now();
    if (!alive) return;
    drawResult(); await paint();
    if (memory.result.trajectory) void play();
  }
  const makePlan = () => (planButton.disabled ? undefined : guarded(planOnce));

  /** Takes the user to what has to be set up, and says what it is. */
  function route(why) {
    errorBox.textContent = why;
    setupBox.open = true; drawSetup();
    setupBox.scrollIntoView?.({ block: 'nearest' });
    if (/Chiều cao|chiều cao/.test(why)) graspInput.focus();
  }

  /** The one control: Run. Plan, check, and in real mode start - once. Nothing here runs while the prompt is being typed (Run is a click or Ctrl+Enter). */
  const run = () => { if (runButton.disabled) return undefined; return guarded(async () => {
    if (memory.real && !sample()) {
      if (!data?.robot?.commissioned) { errorBox.textContent = 'Trạm chưa thiết lập robot (Robot Setup): chỉ chạy mô phỏng.'; return; }
      const issues = setupIssues();
      if (issues.length) { route(`Cần thiết lập trước khi chạy robot thật: ${issues.join(', ')}.`); return; }
    }
    await planOnce();
    if (!memory.real || !alive) return;
    const r = memory.result;
    if (!r?.planId) { const reason = r?.refusal?.reason || 'Không có quỹ đạo để chạy.'; if (/CALIBRAT/.test(r?.refusal?.code || '')) route(reason); else errorBox.textContent = reason; return; }
    const blockers = r.physicalBlockers || [];
    if (blockers.length) { if (/Chiều cao|Calibration/.test(blockers[0])) route(blockers[0]); else errorBox.textContent = `Không chạy robot thật: ${blockers[0]}`; return; }
    await bridge.aiStart(r.planId, true, memory.method !== 'hybrid' ? { durationS: Number(durationInput.value) } : undefined);       // the main process runs only the plan it made itself, once, and refuses a second one while it runs
    r.planId = null;
    running = true; runStartedAt = Date.now(); runBar.classList.remove('bad'); sync();
  }); };

  const readPose = () => guarded(async () => {
    const { pose } = await bridge.aiPose();
    robotLine.textContent = `Tư thế đọc được (torque tắt): ${JOINTS.map((n, i) => `${n} ${pose[i]}`).join(' · ')}`;
    await ensureTwin(); show(pose.slice(0, 5), pose[5]); twinBadge.textContent = 'TƯ THẾ THẬT'; twinBadge.className = 'ai-chip live'; twinNote.textContent = 'Tư thế thật của robot lúc đọc.';
  });

  /** One line about the closed loop: how many blocks of actions, the model's speed and the control rate it ran at (and where that rate came from). */
  function rolloutLine(r) {
    if (!r) return '';
    const fps = r.fps ? `${r.fps} fps (${r.fpsSource === 'default' ? 'mặc định của LeRobot: dataset chưa cho biết' : r.fpsSource})` : '';
    const cams = r.cameras ? Object.entries(r.cameras).map(([slot, m]) => `${slot} ${m.fps ?? '?'} fps, khung cách ${m.ageMs ?? '?'} ms`).join(' · ') : '';
    return h('p', { class: 'faint', 'data-testid': 'ai-rollout-line' }, `${cams ? `Camera: ${cams}. ` : ''}Vòng kín: ${r.chunks} lần suy luận${r.lastInferenceSeconds ? ` · ${r.lastInferenceSeconds} s/lần` : ''}${r.block ? ` · ${r.block} action/lần` : ''}${fps ? ` · ${fps}` : ''}${r.durationS ? ` · tối đa ${r.durationS} s` : ''}${r.endReason ? ` · kết thúc: ${r.endReason}` : ''}. Giữ màn hình AI mở để model nhận ảnh camera mới.`);
  }

  async function watchRun() {
    let status;
    try { status = await bridge.aiRunStatus(); } catch { return; }
    if (!alive) return;
    const was = running;
    running = Boolean(status.running);
    if (running) {
      const m = status.sample?.measured;
      runStartedAt = status.last?.startedAt || runStartedAt || Date.now();
      const planned = status.last?.rollout?.durationS || memory.result?.summary?.durationSeconds || 0;
      runBar.hidden = false; telemetry.hidden = false;
      setBar(runBar, planned ? Math.min(0.97, (Date.now() - runStartedAt) / 1000 / (planned + 6)) : 0.5);
      if (m) {
        clearInterval(player); await ensureTwin().catch(() => {}); twin?.setPose(poseFromReadings(m).radians);
        twinBadge.textContent = 'TELEMETRY'; twinBadge.className = 'ai-chip live';
        twinNote.textContent = `Telemetry trực tiếp · ${PHASE_LABEL[status.sample.phase] || status.sample.phase} · cách đây ${Math.round(status.ageMs / 100) / 10} s`;
        for (const node of telemetry.querySelectorAll('[data-joint]')) { const v = m[node.dataset.joint]; node.textContent = Number.isFinite(v) ? v.toFixed(1) : '—'; }
        highlightPhase(status.sample.phase);
      }
      runBox.replaceChildren(h('p', {}, h('span', { class: 'op-badge warn' }, status.stopping ? 'ĐANG DỪNG' : 'ĐANG CHẠY'), ` ${status.last?.prompt || ''}`),
        h('p', { class: 'faint' }, m ? `Pha: ${PHASE_LABEL[status.sample.phase] || status.sample.phase}` : status.last?.rollout?.stage === 'loading' ? 'Đang nạp model (một lần)…' : 'Đang chờ telemetry đầu tiên…'),
        rolloutLine(status.last?.rollout));
    } else if (status.last) {
      const ok = status.last.state === 'COMPLETED';
      runBar.hidden = false; setBar(runBar, ok ? 1 : 0); runBar.classList.toggle('bad', !ok);
      runBox.replaceChildren(h('p', {}, h('span', { class: `op-badge ${ok ? 'ok' : 'bad'}` }, status.last.state), ` ${status.last.prompt || ''} · ${Math.round((status.last.durationMs || 0) / 1000)} s${status.last.code ? ` · ${status.last.code}` : ''}`),
        status.last.detail ? h('p', { class: 'faint' }, status.last.detail) : '',
        rolloutLine(status.last.rollout),
        ok ? h('p', { class: 'faint' }, status.last.rollout ? 'Rollout kết thúc vì hết thời gian, không phải vì model báo xong: tác vụ chưa được xác nhận. Kết quả chỉ tin được qua kiểm tra bằng camera và bằng mắt.' : 'COMPLETED nghĩa là robot đã đi hết quỹ đạo, không chứng minh vật đã được gắp: hãy kiểm tra bằng mắt.') : '');
      if (ok && verifiedRun !== status.last.startedAt) { verifiedRun = status.last.startedAt; void verifyRun(); }
    } else if (!runBox.firstChild) runBox.replaceChildren(h('p', { class: 'faint' }, 'Chưa có lượt chạy nào. Kết quả và telemetry sẽ hiện ở đây.'));
    if (was && !running) highlightPhase('');
    sync();
  }

  /** After a physical run: one fresh frame answers "is the bulb in the chosen hole?". The end of the motion alone proves nothing. */
  async function verifyRun() {
    const video = videos.top;
    verifyBox.hidden = false; verifyBox.textContent = 'Đang kiểm tra kết quả bằng camera…';
    if (!video || video.readyState < 2) { verifyBox.textContent = 'Chưa xác nhận: camera Head không có ảnh để kiểm tra.'; return; }
    try {
      const scratch = document.createElement('canvas'); scratch.width = 640; scratch.height = 480;
      scratch.getContext('2d').drawImage(video, 0, 0, 640, 480);
      const reply = await bridge.aiVerify({ image: scratch.toDataURL('image/jpeg', 0.85) });
      verifyBox.textContent = `${reply.placed === true ? 'Đã đặt (có bằng chứng camera)' : reply.placed === false ? 'CHƯA đặt được' : 'Chưa xác nhận'}: ${reply.evidence}${Number.isInteger(reply.remaining) ? ` Còn ${reply.remaining} bóng hợp lệ để gắp.` : ''}`;
    } catch (error) { verifyBox.textContent = `Chưa xác nhận: ${aiErrorText(error)}`; }
  }

  // ---- camera calibration: panel on the camera view. 4 touched points -> 1 independent check point -> tray -> save. -------------------------------
  // One robot read at a time: a click while one is pending is dropped (never queued). The marker and spinner appear at once; a point counts only when it was recorded.
  const calStep = () => (cal.points.length < 4 ? 'points' : !cal.check ? 'check' : !cal.tray ? 'tray' : 'save');
  const canSave = () => cal.points.length >= 4;       // 4 points are enough to save; the check point and the tray are separate and can come later
  const calText = () => Number.isInteger(cal.editing) ? `Ghi lại điểm ${cal.editing < 4 ? cal.editing + 1 : 'K'}: chạm mũi ngàm tại vị trí mới, rồi bấm đúng mũi ngàm trên ảnh.` : cal.editing === 'tray' ? 'Bấm vào giữa ô khay trứng.' : ({ points: `Điểm ${cal.points.length + 1}/4: chạm mũi ngàm xuống mặt bàn, rồi bấm đúng mũi ngàm trên ảnh.`, check: 'Điểm kiểm tra: chạm một điểm KHÁC ở giữa vùng làm việc, rồi bấm trên ảnh.',
    tray: 'Bấm vào giữa ô khay trứng muốn thả bóng.', save: 'Đủ dữ liệu. Bấm Lưu, hoặc bấm một số/K/T ở trên để ghi lại riêng điểm đó.' })[calStep()] + (calStep() !== 'save' && canSave() ? ' (Có thể Lưu ngay.)' : '');
  const calPanel = h('div', { class: 'ai-calpanel', hidden: true, role: 'status', 'data-testid': 'ai-calpanel' });
  const freshCal = () => ({ on: false, points: [], check: null, tray: null, pending: null, saving: false, error: '', note: '', editing: null });
  function renderCal() {
    calPanel.hidden = !cal.on;
    if (!cal.on) return;
    const done = cal.points.length + (cal.check ? 1 : 0) + (cal.tray ? 1 : 0), idle = !cal.pending && !cal.saving;
    const labels = ['1', '2', '3', '4', 'K', 'T'];
    calPanel.replaceChildren(
      h('div', { class: 'ai-calsteps' }, labels.map((label, i) => {
        const recorded = i < 4 ? i < cal.points.length : i === 4 ? Boolean(cal.check) : Boolean(cal.tray);
        const editing = cal.editing === (i === 5 ? 'tray' : i);
        return h('button', { type: 'button', class: `${recorded ? 'done' : i === done ? 'now' : ''} ${editing ? 'edit' : ''}`, title: recorded ? 'Ghi lại riêng điểm này' : '', disabled: !idle || (!recorded && !editing),
          onclick: () => { if (!recorded) return; cal.editing = editing ? null : (i === 5 ? 'tray' : i); cal.error = ''; renderCal(); } }, label);
      })),
      h('p', { class: 'ai-caltext' }, cal.pending ? h('i', { class: 'ai-spin' }) : '', cal.pending ? ' Đang đọc tư thế robot…' : cal.saving ? ' Đang lưu…' : calText()),
      cal.error ? h('p', { class: 'ai-calerr' }, `${cal.error} Bấm lại để thử.`) : cal.note ? h('p', { class: 'faint' }, cal.note) : '',
      h('div', { class: 'ai-calbtns' },
        h('button', { class: 'ghost', disabled: !idle || !done, onclick: () => void calUndo() }, 'Hoàn tác'),
        h('button', { class: 'ghost', disabled: !idle || !done, onclick: () => void calReset() }, 'Làm lại'),
        h('button', { class: 'ghost', disabled: cal.saving, onclick: () => void calExit() }, 'Thoát'),
        canSave() ? h('button', { class: 'primary', disabled: !idle, onclick: () => void calSave() }, 'Lưu calibration') : ''));
  }
  async function calBegin() {
    if (busy || running) return;
    errorBox.textContent = '';
    try { await bridge.aiCalibrationBegin(); } catch (error) { fail(error); return; }
    cal = freshCal(); cal.on = true; savedCal = null;
    setupBox.open = false;
    if (sample()) { memory.source = sourceSelect.value = ''; await openSources(); }
    syncLive(); renderCal(); sync(); void paint();      // live detection pauses during calibration
  }
  async function calClick(pixel) {
    if (cal.pending || cal.saving) return;
    cal.error = '';
    if (cal.editing === 'tray') { cal.tray = pixel; cal.editing = null; renderCal(); return; }
    const index = Number.isInteger(cal.editing) ? cal.editing : null, step = calStep();
    if (index === null && step === 'tray') { cal.tray = pixel; renderCal(); return; }
    if (index === null && step === 'save') return;
    cal.pending = { pixel }; renderCal();
    try {
      const r = await bridge.aiCalibrationPoint(pixel, index === null ? undefined : index);
      if (!alive || !cal.on) return;
      const slot = index === null ? (step === 'points' ? cal.points.length : 4) : index;
      if (slot < 4) cal.points[slot] = pixel; else cal.check = pixel;
      cal.editing = null;
      cal.note = r.timing ? `Đã ghi (${((r.timing.checkMs + r.timing.readMs) / 1000).toFixed(1)} s).` : 'Đã ghi.';
    } catch (error) { if (alive) cal.error = aiErrorText(error); }
    finally { cal.pending = null; if (alive) renderCal(); }
  }
  async function calUndo() {
    if (cal.pending || cal.saving) return;
    try {
      if (cal.tray) cal.tray = null;
      else if (cal.check) { await bridge.aiCalibrationUndo(); cal.check = null; }
      else if (cal.points.length) { await bridge.aiCalibrationUndo(); cal.points.pop(); }
      cal.error = ''; cal.note = '';
    } catch (error) { cal.error = aiErrorText(error); }
    renderCal();
  }
  async function calReset() {
    if (cal.pending || cal.saving) return;
    try { await bridge.aiCalibrationReset(); cal = { ...freshCal(), on: true }; } catch (error) { cal.error = aiErrorText(error); }
    renderCal();
  }
  async function calExit() { try { await bridge.aiCalibrationReset(); } catch { /* nothing recorded is kept */ } cal = freshCal(); renderCal(); syncLive(); sync(); drawSetup(); void paint(); }
  async function calSave() {
    cal.saving = true; cal.error = ''; renderCal();
    try {
      const result = await bridge.aiCalibrationSave({ imageSize: [640, 480], trayPixel: cal.tray });
      memory.calibrationCamera = topLabel; persist();
      const saved = result.calibration;
      savedCal = { points: [...cal.points], check: cal.check, tray: cal.tray };     // the main process still holds the points: one can be re-recorded and saved again
      cal = freshCal(); renderCal();
      data = await bridge.aiStatus();
      setupBox.open = true; drawSetup(); syncLive(); sync();
      setupNote.textContent = `Đã lưu và tự dùng cho các lần sau: sai số ${saved.rmsMm} mm${saved.checkMm != null ? `, điểm kiểm tra lệch ${saved.checkMm} mm` : ', chưa có điểm kiểm tra K (cần cho robot thật)'}, chênh cao ${saved.zSpreadMm} mm. Xem bảng từng điểm bên dưới.`;
    } catch (error) { cal.saving = false; cal.error = aiErrorText(error); renderCal(); }
  }
  function calResume() {
    if (!savedCal || busy || running) return;
    cal = { ...freshCal(), on: true, points: [...savedCal.points], check: savedCal.check, tray: savedCal.tray };
    setupBox.open = false; syncLive(); renderCal(); sync(); void paint();
  }
  function clickImage(slot, event) {
    if (slot !== 'top' || !cal.on) return;
    const box = event.currentTarget.getBoundingClientRect();
    void calClick([(event.clientX - box.left) * 640 / box.width, (event.clientY - box.top) * 480 / box.height]);
  }

  // ---- setup, once: camera, calibration, tray and the measured heights. Collapsed when complete; opened for what is missing. -----------------------------------
  const setupNote = h('p', { class: 'faint', 'data-testid': 'ai-setup-note' });
  /** Per point: where the arm's tip really was (X Y Z in mm, base frame), how far the tool leans from vertical, and how far the OTHER points' transform lands from it. The worst row is marked; nothing is cut off. */
  function reportTable(c) {
    const worst = Math.max(...c.report.map((p) => p.errMm ?? -1));
    return h('table', { class: 'ai-report', 'data-testid': 'ai-report' },
      h('thead', {}, h('tr', {}, ['Điểm', 'X (mm)', 'Y (mm)', 'Z (mm)', 'Nghiêng (°)', 'Lệch (mm)'].map((x) => h('th', {}, x)))),
      h('tbody', {}, c.report.map((p) => h('tr', { class: p.errMm != null && p.errMm === worst && c.report.length > 4 ? 'worst' : '' },
        h('td', {}, p.label), ...p.xyzMm.map((v) => h('td', {}, v.toFixed(1))), h('td', {}, String(p.tiltDeg)), h('td', {}, p.errMm == null ? '—' : p.errMm.toFixed(1))))),
      h('caption', {}, `Lệch = vị trí điểm này khi dùng phép biến đổi của các điểm còn lại. Chênh cao Z giữa các điểm: ${c.zSpreadMm ?? '?'} mm.`));
  }
  // ---- grasp offsets of the halogen pick (grasp-offsets.json: the reference's structure, THIS robot's values). Saved to the file; the next Preview/Run reads it again. ----------
  const OFFSET_FIELDS = [['phai_anh_mm', 'Phải trên ảnh (mm)'], ['len_anh_mm', 'Lên trên ảnh (mm)'], ['hieu_chinh_robot_x_mm', 'Hiệu chỉnh robot X (mm)'], ['hieu_chinh_robot_y_mm', 'Hiệu chỉnh robot Y (mm)']];
  const HEIGHT_FIELDS = [['cao_di_chuyen_mm', 'Cao di chuyển ngang'], ['cao_tiep_can_mm', 'Cao tiếp cận trước khi gắp'], ['cao_tcp_so_voi_ban_mm', 'Cao điểm gắp (mũi ngàm)'], ['cao_nang_vat_mm', 'Cao nâng vật sau khi gắp'], ['cao_tcp_khi_tha_so_voi_ban_mm', 'Cao điểm thả']];
  const OFFSET_GROUPS = [['gap', 'Chung · gắp/thả cùng bên hoặc chưa có điểm thả'], ['phai_sang_trai', 'Gắp bên phải → thả bên trái'], ['trai_sang_phai', 'Gắp bên trái → thả bên phải']];
  async function loadOffsets() {
    if (offsetsState.loaded || offsetsState.failed || !bridge.aiOffsetsGet) return;
    try { const reply = await bridge.aiOffsetsGet(); offsetsState.loaded = reply.offsets; offsetsState.reference = reply.reference; } catch (error) { offsetsState.failed = true; offsetsState.note = aiErrorText(error); }
    if (alive) drawSetup();
  }
  function offsetsEditor() {
    const stored = offsetsState.loaded;
    if (!stored) { void loadOffsets(); return h('details', { class: 'ai-offsets', 'data-testid': 'ai-offsets' }, h('summary', {}, 'Offset gắp bóng halogen'), h('p', { class: 'faint' }, offsetsState.note || 'Đang đọc…')); }
    const group = offsetsState.group, set = group === 'gap' ? stored.gap : stored[group], reference = offsetsState.reference?.[group] || {};
    const rows = [h('select', { 'data-testid': 'ai-offset-group', onchange: (event) => { offsetsState.group = event.target.value; drawSetup(); } },
      OFFSET_GROUPS.map(([value, label]) => h('option', { value, selected: value === group }, label)))];
    if (group !== 'gap') rows.push(h('label', {}, h('input', { type: 'checkbox', checked: Boolean(set), 'data-testid': 'ai-offset-own', onchange: (event) => { stored[group] = event.target.checked ? { phai_anh_mm: 0, len_anh_mm: 0, hieu_chinh_robot_x_mm: 0, hieu_chinh_robot_y_mm: 0 } : null; drawSetup(); } }), ' Dùng bộ riêng cho hướng này (thay hẳn bộ chung, không cộng)'));
    if (set) {
      for (const [key, label] of OFFSET_FIELDS) rows.push(h('label', {}, `${label} · repo tham chiếu: ${reference[key] ?? '—'}`, h('input', { type: 'number', step: '0.1', value: String(set[key] ?? 0), 'data-testid': `ai-offset-${key}`, onchange: (event) => { set[key] = Number(event.target.value) || 0; } })));
    if (group === 'gap' && set) {
      rows.push(h('small', { class: 'faint' }, 'Độ cao so với mặt bàn (mm), áp dụng cho Preview và Run, dùng chung mọi bộ. Để trống = công thức của repo tham chiếu tính từ tư thế nghỉ và mặt bàn của robot này.'));
      rows.push(h('label', {}, `Nghiêng ngàm khi gắp (độ so với phương thẳng đứng, 0–25; trống = tự chọn tư thế ít tải nhất)`, h('input', { type: 'number', min: '0', max: '25', step: '1', placeholder: 'tự chọn', value: set.nghieng_ngam_do ?? '', 'data-testid': 'ai-offset-tilt', onchange: (event) => { set.nghieng_ngam_do = event.target.value === '' ? null : Number(event.target.value); } })));
      for (const [key, label] of HEIGHT_FIELDS) rows.push(h('label', {}, `${label}${reference[key] != null ? ` · repo tham chiếu: ${reference[key]}` : ''}`, h('input', { type: 'number', min: '0', max: '500', step: '1', placeholder: 'theo công thức', value: set[key] ?? '', 'data-testid': `ai-height-${key}`, onchange: (event) => { set[key] = event.target.value === '' ? null : Number(event.target.value); } })));
    }
    }
    rows.push(h('div', { class: 'vla-actions' }, h('button', { class: 'ghost', 'data-testid': 'ai-offsets-save', onclick: async () => {
      try { const reply = await bridge.aiOffsetsSave(stored); offsetsState.loaded = reply.offsets; offsetsState.note = 'Đã lưu; áp dụng ngay ở Preview/Run kế tiếp.'; } catch (error) { offsetsState.note = aiErrorText(error); }
      if (alive) drawSetup();
    } }, 'Lưu offset'), h('small', { class: 'faint' }, offsetsState.note || 'Giá trị của robot này; số "repo tham chiếu" chỉ để đối chiếu, không được áp dụng.')));
    return h('details', { class: 'ai-offsets', 'data-testid': 'ai-offsets', open: offsetsState.open, ontoggle: (event) => { offsetsState.open = event.target.open; } }, h('summary', {}, 'Offset gắp bóng halogen (grasp-offsets.json)'), ...rows);
  }

  function drawSetup() {
    const c = data?.calibration, issues = setupIssues();
    const valid = calibrationValid();
    setupBox.replaceChildren(
      h('summary', {}, issues.length ? `Thiết lập: cần ${issues.join(', ')}` : 'Thiết lập: đầy đủ, tự dùng cho mỗi lần chạy'),
      h('div', { class: 'ai-setup-grid' },
        h('p', {}, `Camera Head: ${topLabel || 'chưa mở'}${cameraConfig.exposureFor(camConfig, camConfig.head) ? ` · exposure ${cameraConfig.exposureFor(camConfig, camConfig.head)}` : ' · exposure tự động'}`),
        h('p', { class: valid ? '' : 'ai-calerr' }, c ? `Calibration camera: ${c.points} điểm, sai số ${c.rmsMm} mm${c.checkMm != null ? `, kiểm tra ${c.checkMm} mm` : ''}${c.hasTray ? ', đã lưu vị trí khay' : ', chưa có vị trí khay'}${valid ? '' : ' · camera đã đổi, cần calibration lại'}` : 'Calibration camera: chưa có.'),
        h('div', { class: 'vla-actions' }, h('button', { class: 'ghost', disabled: !data?.robot?.commissioned || busy || running || memory.method !== 'hybrid', 'data-testid': 'ai-calibrate', onclick: () => void calBegin() }, c ? 'Calibration lại' : 'Calibration camera'),
          savedCal ? h('button', { class: 'ghost', 'data-testid': 'ai-calibrate-edit', onclick: () => calResume() }, 'Chỉnh từng điểm') : '', poseButton),
        c?.report?.length ? reportTable(c) : '',
        h('label', {}, 'Cao điểm kẹp so với mặt bàn (mm, đo thật)', graspInput), h('label', {}, 'Cao điểm thả so với mặt bàn (mm, đo thật)', placeInput),
        h('small', { class: 'faint' }, 'Giá đỡ + nửa chiều cao bóng cho điểm kẹp; miệng khay trứng + 10–15 mm cho điểm thả. Lưu một lần; chưa nhập thì chỉ mô phỏng được.'),
        offsetsEditor(), robotLine, setupNote));
  }

  // ---- model download: a floating card that follows the main process. Bytes are shown only when the importer reports them; otherwise the bar is indeterminate. -------
  const DOWNLOAD_PHASES = [['prepare', 'Chuẩn bị tải'], ['download', 'Tải file'], ['prepare-local', 'Chuẩn bị model trên máy'], ['verify', 'Kiểm tra SHA-256'], ['ready', 'Sẵn sàng']];
  const downloadBox = h('div', { class: 'ai-download', role: 'dialog', 'aria-label': 'Tải model', 'data-testid': 'ai-download-dialog' });
  downloadBox.hidden = true;
  let downloadTicker = null;
  const megabytes = (bytes) => `${Math.round(bytes / 1e6)} MB`;
  function drawDownload(target, { error = '', done = false } = {}) {
    const live = school?.models?.find((m) => m.repo === target.repo) || target;
    const d = live.download, phase = done ? 'ready' : d?.phase || 'prepare';
    const at = DOWNLOAD_PHASES.findIndex(([key]) => key === phase);
    const bytes = d?.phase === 'download' && d.total ? { have: d.downloaded || 0, total: d.total } : null;
    const share = done ? 1 : bytes ? Math.min(1, bytes.have / bytes.total) : null;
    const bar = h('div', { class: `ai-bar big ${error ? 'bad' : share === null ? 'indeterminate' : ''}`, role: 'progressbar', 'aria-label': 'Tiến độ tải', ...(share === null ? {} : { 'aria-valuenow': String(Math.round(share * 100)), 'aria-valuemin': '0', 'aria-valuemax': '100' }) }, h('span', {}));
    if (share !== null) setBar(bar, share);
    downloadBox.replaceChildren(
      h('h3', {}, done ? 'Model đã sẵn sàng' : error ? 'Tải model không thành công' : 'Đang tải model'),
      h('p', {}, live.name || live.repo), h('p', { class: 'faint' }, `${String(live.type || '').toUpperCase()} · revision ${String(live.revision || '').slice(0, 10)}`),
      h('ol', { class: 'ai-download-steps' }, DOWNLOAD_PHASES.map(([key, label], i) => h('li', { class: i < at || done ? 'done' : i === at ? 'now' : '' }, label))),
      bar,
      h('p', { class: 'faint', role: 'status', 'data-testid': 'ai-download-status' }, error ? '' : done ? 'Đã tải, SHA-256 khớp. Preview/Run theo các điều kiện hiện có; robot không tự chạy.'
        : bytes ? `${megabytes(bytes.have)} / ${megabytes(bytes.total)} · ${Math.round(share * 100)}% · ${live.progress || ''}` : live.progress || 'Đang bắt đầu…'),
      error ? h('p', { class: 'err', role: 'alert', 'data-testid': 'ai-download-error' }, error) : '',
      h('div', { class: 'vla-actions' },
        !done && !error && d?.cancellable ? h('button', { class: 'ghost', 'data-testid': 'ai-download-cancel', onclick: () => { void bridge.aiModelDownloadCancel?.(); } }, 'Hủy tải') : '',
        error ? h('button', { class: 'primary', 'data-testid': 'ai-download-retry', onclick: () => void downloadModel(target.repo) }, 'Thử lại') : '',
        h('button', { class: 'ghost', 'data-testid': 'ai-download-close', onclick: () => { downloadBox.hidden = true; downloadBox.dataset.dismissed = target.repo; } }, done || error ? 'Đóng' : 'Ẩn (vẫn tải tiếp)')));
    downloadBox.hidden = !error && downloadBox.dataset.dismissed === target.repo;      // a hidden card comes back for an error
  }
  function followDownload(target) {
    clearInterval(downloadTicker);
    downloadTicker = setInterval(async () => {
      try { const view = await bridge.aiModels(); if (!alive) return; school = view; drawLists(); if (school.downloading === target.repo) drawDownload(target); else if (!school.downloading) { clearInterval(downloadTicker); } } catch { /* the download call reports the failure */ }
    }, 600);
  }

  /** One click: fetch the school's pinned checkpoint to this computer. The main process checks the school's permission, the pinned commit and the SHA-256. */
  async function downloadModel(repo) {
    const target = school?.models?.find((m) => m.repo === (repo || modelSelect.value));
    if (!target || busy || school?.downloading) return;
    errorBox.textContent = '';
    delete downloadBox.dataset.dismissed;
    downloadButton.disabled = true;
    drawDownload(target); followDownload(target);
    let failure = '';
    try { school = await bridge.aiModelDownload(target.repo); } catch (error) { failure = aiErrorText(error); try { school = await bridge.aiModels(); } catch { /* keep the old list */ } }
    finally { clearInterval(downloadTicker); downloadButton.disabled = false; }
    if (!alive) return;
    drawDownload(target, failure ? { error: failure } : { done: true });
    try { data = await bridge.aiStatus(); } catch { /* the model list is still correct */ }
    drawLists(); drawModel(); void openSources();
  }

  const canvasesMatch = () => slots().join() === Object.keys(canvases).join();
  function drawStatus() {
    const rt = data.runtime;
    runtimeLine.textContent = rt.ready ? `Môi trường AI sẵn sàng: LeRobot ${rt.lerobot} · torch ${rt.torch} · ${rt.gpu || 'CPU'} · mỗi lần chỉ nạp một model.` : aiErrorText(new Error('vla_runtime_missing'));
    runtimeDot.className = `ai-dot ${rt.ready ? 'ok' : 'bad'}`;
    robotLine.textContent = data.robot?.commissioned ? 'Robot của trạm đã thiết lập. Tư thế được đọc tự động trước mỗi lần chạy.' : 'Trạm chưa thiết lập robot: chỉ mô phỏng.';
    drawMethods(); drawLists(); drawSetup(); prompt.value = memory.prompt;
    syncLive(); sync();
  }
  /** The AI environment (Python, torch) and the school's model list load beside the camera and the Twin; neither waits for them. */
  async function refresh(initial = null) {
    try {
      const models = within(bridge.aiModels(), MODELS_TIMEOUT_MS, 'Đồng bộ model quá thời gian chờ.').catch((e) => ({ models: [], error: aiErrorText(e) }));
      data = await within(bridge.aiStatus(), STATUS_TIMEOUT_MS, 'Kiểm tra môi trường AI quá thời gian chờ. Bấm Refresh models để thử lại.');
      if (!alive) return;
      lastStatus.set(bridge, data);
      drawStatus();
      school = await models;
      if (!alive) return;
      drawLists(); drawModel();
      const running_ = school.models?.find((m) => m.repo === school.downloading);
      if (running_) { drawDownload(running_); followDownload(running_); }        // a download started before the panel was reopened
      await initial;
      if (!initial || sample() || !canvasesMatch()) await openSources();
      syncLive(); drawResult(); await paint();
    } catch (error) { if (alive) { runtimeLine.textContent = 'Không kiểm tra được môi trường AI.'; runtimeDot.className = 'ai-dot bad'; lift(cameraVeil); fail(error); } }
    sync();
  }

  const stopProgress = bridge.onAiProgress?.((p) => { progress.textContent = p.stage; });
  const stopNeed = bridge.onAiRolloutNeed?.((seq) => { if (alive) { const meta = frameMeta(); void Promise.resolve(bridge.aiRolloutFrames(seq, grab(), meta)).catch(() => {}); } });      // fresh frames for the next block of actions
  onDispose?.(() => { alive = false; stopLive(); pool.timer = setTimeout(() => { for (const role of ['head', 'wrist']) closePooled(role); }, POOL_GRACE_MS); document.removeEventListener('visibilitychange', onVisibility); navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange); clearInterval(painter); clearInterval(watchdog); pool.onLost = null; clearInterval(player); clearInterval(poll); clearInterval(downloadTicker); forgetStreams(); twin?.dispose(); if (typeof stopProgress === 'function') stopProgress(); if (typeof stopNeed === 'function') stopNeed(); });

  const advancedBox = h('details', { class: 'ai-advanced', 'data-testid': 'ai-advanced' },
    h('summary', {}, 'Cài đặt nâng cao: bộ phát hiện, thời gian chạy, kế hoạch chuyển động'),
    methodHint,
    h('div', { class: 'ai-options' }, h('label', {}, 'Bộ phát hiện', detectorSelect), durationLabel),
    h('div', { class: 'ai-plan' },
      h('section', { class: 'ai-card' }, h('h3', {}, 'Kế hoạch chuyển động'), phasesBox),
      h('section', { class: 'ai-card' }, h('h3', {}, 'Vật thể nhận diện'), objectsBox)));
  clearResult();
  host.replaceChildren(
    h('div', { class: 'ai-head' }, h('h2', {}, 'AI Task'), h('div', { class: 'ai-status' }, runtimeDot, runtimeLine), h('button', { class: 'ghost', onclick: () => { void refresh(); } }, 'Refresh models')),
    h('div', { class: 'ai-config' },
      methodBar, h('label', { class: 'ai-model-pick' }, 'Model', modelSelect), downloadButton, modeSwitch, modelStatus,
      h('label', { class: 'ai-prompt-label' }, 'Câu lệnh', prompt), examples),
    h('div', { class: 'ai-stage' },
      h('section', { class: 'ai-pane', 'aria-label': 'Camera Live View' },
        h('div', { class: 'ai-pane-head' }, h('h3', {}, 'Camera Live View'), sourceBadge, h('span', { class: 'ai-grow' }), sourceSelect),
        cameraBar, h('div', { class: 'ai-view' }, cameras, cameraVeil), calPanel, detectionChip),
      h('section', { class: 'ai-pane', 'aria-label': 'Digital Twin' },
        h('div', { class: 'ai-pane-head' }, h('h3', {}, 'Digital Twin'), twinBadge, h('span', { class: 'ai-grow' }), replayButton),
        h('div', { class: 'ai-view' }, twinHost, twinVeil),
        twinBar, twinNote)),
    h('div', { class: 'ai-actionbar' },
      h('div', { class: 'ai-actions' }, planButton, runButton, stopButton, cancelButton, progress),
      startHint, errorBox),
    h('div', { class: 'ai-execution' },
      h('div', { class: 'ai-exec-head' }, h('h3', {}, 'Trạng thái thực thi')),
      runBar, runBox, verifyBox, telemetry),
    h('section', { class: 'ai-card ai-result' }, taskBox),
    setupBox, advancedBox, downloadBox);
  sync();
  poll = setInterval(() => { void watchRun(); }, 500);
  pool.onLost = (stream) => { const lost = Object.keys(streams).filter((slot) => streams[slot] === stream); if (alive && lost.length) { loseCameras(lost); void reopenAfterChange(); } };
  // Picture and Twin first: they do not wait for the AI environment.
  data = lastStatus.get(bridge) || null;
  if (data) drawStatus(); else drawMethods();
  void ensureTwin().catch(() => {});
  void refresh(memory.source ? null : openSources());
}
