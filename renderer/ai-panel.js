/**
 * "AI Task": choose a control method, give a prompt, look at what the camera sees, preview the planned motion on the Digital Twin, then Start / STOP.
 * The panel sends a prompt and camera frames; it never builds or sends a trajectory to the robot (ai-task.js runs only the plan it computed itself).
 *
 * Layout (original design; workflow ideas only from the team's camera tool: numbered calibration points, one status line, one big STOP):
 *   method tabs -> [ Camera Live View | Digital Twin ] side by side -> prompt -> Preview / Start / STOP -> objects, plan, run status, telemetry.
 * Nothing here is replaced while it is loading: panes keep their frame and a veil fades out, so the page does not jump or flash.
 */
import { swirl } from './loader.js';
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
const PHASE_LABEL = { start: 'Bắt đầu', home: 'Về home', approach: 'Tiếp cận', descend: 'Hạ xuống', grasp: 'Gắp', lift: 'Nâng', transfer: 'Di chuyển', hold: 'Giữ', lower: 'Hạ vật', release: 'Thả', retreat: 'Lùi ra', return: 'Về vị trí đầu', policy: 'Action của model' };
const BOX = { red: '#ff7272', blue: '#6aa8ff', green: '#6bd49a', yellow: '#f1b75b' };
const COLOR_NAME = { red: 'đỏ', blue: 'xanh dương', green: 'xanh lá', yellow: 'vàng' };
const memory = { method: 'hybrid', model: '', source: '', prompt: '', devices: {}, result: null, frames: {}, resultAt: null };   // survives switching tabs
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

export function mountAiTask({ h, bridge, host, onDispose }) {
  let data = null, school = null, alive = true, busy = false, running = false, twin = null, twinLoading = null, player = null, poll = null, streams = {}, videos = {}, canvases = {}, calibrating = false, trayMode = false, trayPixel = null, calibrationPixels = [];
  let activePhase = '', runStartedAt = 0, firstLoad = true;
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
  const calibrationHud = h('p', { class: 'ai-hud', hidden: true });
  // Head camera exposure: auto exposure blows the bulb's highlights out and YOLO loses it. Measured on the real bulb: 4000 keeps conf 0.88-0.90 with 5% clipped pixels
  // inside the box (auto: 18%). Chosen per camera, remembered, re-applied every time the camera opens. Cameras without manual exposure are left alone.
  // Cameras are found by USB identity (VID:PID in the device label), never by order and never by the system default. The laptop webcam is never used.
  const HEAD_CAMERA = '5258:4a55', CAMERA_IDENTITY = { top: HEAD_CAMERA, front: HEAD_CAMERA, wrist: '0bda:5844' }, LAPTOP_CAMERA = /04f2:b72b|HD User Facing/i;
  async function videoInputs() {
    let list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    if (list.some((d) => !d.label)) {            // Chromium hides labels until camera permission exists: one short grant, closed at once
      (await navigator.mediaDevices.getUserMedia({ video: true, audio: false })).getTracks().forEach((t) => t.stop());
      list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    }
    return list;
  }
  const CAMERA_KEY = 'vista.ai.camera.v1', DEFAULT_EXPOSURE = 4000;
  const cameraSettings = (() => { try { return JSON.parse(localStorage.getItem(CAMERA_KEY) || '{}'); } catch { return {}; } })();
  async function applyExposure(track) {
    try {
      const caps = track.getCapabilities?.() || {};
      if (!caps.exposureMode?.includes('manual') || !caps.exposureTime) return;
      const key = track.label || 'camera';
      const wanted = Number(cameraSettings[key]?.exposureTime) || DEFAULT_EXPOSURE;
      const value = Math.min(caps.exposureTime.max, Math.max(caps.exposureTime.min, wanted));
      await track.applyConstraints({ advanced: [{ exposureMode: 'manual', exposureTime: value }] });
      cameraSettings[key] = { exposureTime: value };
      localStorage.setItem(CAMERA_KEY, JSON.stringify(cameraSettings));
    } catch { /* the camera keeps its own exposure */ }
  }
  const HEIGHTS_KEY = 'vista.ai.heights.v1';
  const savedHeights = (() => { try { return JSON.parse(localStorage.getItem(HEIGHTS_KEY) || '{}'); } catch { return {}; } })();
  const heightMm = (input) => (input.value === '' ? NaN : Number(input.value));
  const saveHeights = () => { try { localStorage.setItem(HEIGHTS_KEY, JSON.stringify({ grasp: graspInput.value, place: placeInput.value })); } catch { /* storage unavailable: values stay for this session */ } };
  const graspInput = h('input', { type: 'number', min: '5', max: '120', step: '1', placeholder: 'mặc định 15', value: savedHeights.grasp ?? '', 'data-testid': 'ai-grasp-height', onchange: saveHeights });
  const placeInput = h('input', { type: 'number', min: '20', max: '200', step: '1', placeholder: 'mặc định 45', value: savedHeights.place ?? '', 'data-testid': 'ai-place-height', onchange: saveHeights });
  const heightsRow = h('div', { class: 'ai-heights', 'data-testid': 'ai-heights' },
    h('label', {}, 'Cao điểm kẹp so với mặt bàn (mm)', graspInput), h('label', {}, 'Cao điểm thả so với mặt bàn (mm)', placeInput),
    h('small', { class: 'faint' }, 'Đo thật: giá đỡ + nửa chiều cao bóng cho điểm kẹp; miệng khay trứng + 10–15 mm cho điểm thả. Để trống = mặc định.'));
  const prompt = h('textarea', { rows: '2', 'data-testid': 'ai-prompt', maxlength: '300', 'aria-label': 'Câu lệnh cho robot', placeholder: 'Ví dụ: Pick up the halogen bulb and place it in the egg tray.',
    oninput: () => { memory.prompt = prompt.value; clearResult(); }, onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void makePlan(); } } });
  const examples = h('div', { class: 'ai-examples', 'aria-label': 'Câu lệnh mẫu' });
  const planLabel = h('span', {}, 'Preview');
  const planButton = h('button', { class: 'ai-act ghost-strong', 'data-testid': 'ai-plan', onclick: () => makePlan() }, planLabel);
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
  const startButton = h('button', { class: 'ai-act go', 'data-testid': 'ai-start', disabled: true, onclick: () => start() }, 'Start');
  const stopButton = h('button', { class: 'ai-act stop', 'data-testid': 'ai-stop', disabled: true, onclick: () => { void bridge.aiStop().catch((e) => fail(e)); } }, 'STOP');
  const startHint = h('p', { class: 'ai-start-hint', role: 'status', 'data-testid': 'ai-start-hint' });
  const robotLine = h('p', { class: 'faint', 'data-testid': 'ai-robot' });
  const runBox = h('div', { class: 'ai-run', role: 'status', 'data-testid': 'ai-run' });
  const runBar = h('div', { class: 'ai-bar big', hidden: true }, h('span'));
  const telemetry = h('div', { class: 'ai-telemetry', 'data-testid': 'ai-telemetry', hidden: true }, JOINTS.map((n, i) => h('div', {}, h('small', {}, JOINT_SHORT[i]), h('b', { 'data-joint': n }, '—'))));
  const optionsRow = h('div', { class: 'ai-options' });
  const calibrationBox = h('details', { class: 'ai-calibration' });
  const calibrationLine = h('p', { class: 'faint', 'data-testid': 'ai-calibration-status' });

  const fail = (error) => { errorBox.textContent = aiErrorText(error); };
  const sample = () => data?.samples?.find((s) => s.id === sourceSelect.value) || null;
  const model = () => (schoolModel()?.state === 'ready' ? data?.models?.find((m) => m.repo === modelSelect.value) || null : null);
  const slots = () => memory.method === 'hybrid' ? ['top'] : (model()?.cameras || []).filter((c) => !c.includes('empty_camera')).map((c) => c.replace('observation.images.', ''));
  const setBar = (bar, fraction) => { bar.firstChild.style.transform = `scaleX(${Math.max(0, Math.min(1, fraction))})`; };
  const lift = (veil) => { veil.classList.add('gone'); };

  const sync = () => {
    planLabel.replaceChildren(...(busy ? [swirl(18), document.createTextNode(' Đang lập kế hoạch')] : [document.createTextNode('Preview')]));
    planButton.classList.toggle('working', busy);
    cancelButton.hidden = !busy;
    planButton.disabled = busy || running || !data?.runtime?.ready || !prompt.value.trim() || (memory.method !== 'hybrid' && !model());
    poseButton.disabled = busy || running || !data?.robot?.commissioned;
    const blockers = memory.result?.physicalBlockers || [];
    const ready = memory.result?.planId && !blockers.length;
    startButton.disabled = busy || running || !ready;
    stopButton.disabled = !running;
    stopButton.classList.toggle('live', running);
    startHint.textContent = running ? 'Robot đang chạy. STOP tắt torque ngay: tay robot có thể rơi.'
      : !memory.result?.trajectory ? 'Bấm Preview để lập kế hoạch.'
      : blockers.length ? `Chưa Start được: ${blockers[0]}`
      : !memory.result.planId ? 'Kế hoạch đã dùng. Bấm Preview để lập lại.'
      : 'Sẵn sàng. Giữ vùng làm việc trống, tay gần công tắc nguồn.';
    startHint.dataset.tone = running ? 'warn' : ready ? 'ok' : '';
  };

  function drawMethods() {
    methodBar.replaceChildren(...METHODS.map(([key, label]) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(memory.method === key), class: memory.method === key ? 'active' : '', 'data-testid': `ai-method-${key}`,
      onclick: () => { if (memory.method === key || busy || running) return; memory.method = key; memory.source = ''; clearResult(); drawMethods(); drawLists(); void openSources(); } }, label)));
    methodHint.textContent = HINT[memory.method];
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
    sourceSelect.value = samples.some((s) => s.id === memory.source) ? memory.source : (memory.source === '' && memory.cameraChosen ? '' : samples[0]?.id || '');
    memory.source = sourceSelect.value;
    optionsRow.hidden = memory.method === 'hybrid' && !data?.yolo;
    heightsRow.hidden = memory.method !== 'hybrid';
    drawExamples();
    drawModel();
  }

  function drawModel() {
    const m = model(), task = data?.tasks?.[m?.repo];
    modelStatus.textContent = memory.method === 'hybrid' ? data?.yolo ? 'Bộ phát hiện: YOLO halogen (mặc định). Màu (OpenCV) chỉ cho khối màu; bóng halogen không bao giờ dùng bộ phát hiện màu.' : 'Chưa có weights YOLO halogen (~/.local/share/vista-vla/yolo/halogen.pt): chưa gắp được bóng halogen. Bộ phát hiện màu chỉ cho khối màu.'
      : m ? `Đã tải · license ${m.license} · ${Math.round(m.sizeBytes / 1e6)} MB · camera: ${slots().join(', ')}${task ? ` · tác vụ: ${task.task}. ${task.note}` : ' · chưa khai báo tác vụ'}`
        : school?.error ? `Chưa đồng bộ được model của trường (${school.error}). Không thể lập kế hoạch cho ACT/SmolVLA cho tới khi đồng bộ lại.`
        : schoolModel() ? `${schoolModel().name || schoolModel().repo}: ${STATE_TEXT[schoolModel().state]}${schoolModel().progress ? ` · ${schoolModel().progress}` : ''}${schoolModel().error ? ` · ${schoolModel().error.message}` : ''}. Chưa nghiệm thu robot thật.`
        : 'Trường chưa bật model nào cho phương án này (School Admin bật ở Web → AI Models).';
    const sm = schoolModel();
    downloadButton.hidden = memory.method === 'hybrid' || !sm || !['not_downloaded', 'error'].includes(sm.state);
    sync();
  }

  const stopStreams = () => { for (const s of Object.values(streams)) s.getTracks().forEach((t) => t.stop()); streams = {}; videos = {}; canvases = {}; };

  async function openSources() {
    memory.cameraChosen = sourceSelect.value === '';
    stopStreams();
    const chosen = sample();
    if (chosen && (!prompt.value || data.samples.some((s) => s.prompt === prompt.value))) prompt.value = memory.prompt = chosen.prompt;
    const figures = [];
    let live = false, failed = false;
    for (const slot of slots()) {
      const canvas = h('canvas', { width: '640', height: '480', 'data-testid': `ai-canvas-${slot}`, onclick: (event) => clickImage(slot, event) });
      canvases[slot] = canvas;
      const caption = h('figcaption', {}, SLOT_LABEL[slot] || slot);
      const figure = h('figure', {}, canvas, caption);
      figures.push(figure);
      if (chosen) {
        const url = chosen.previews?.[slot];
        if (url) { const img = await loadImage(url); if (!alive) return; canvas.getContext('2d').drawImage(img, 0, 0, 640, 480); memory.frames[slot] = url; }
        continue;
      }
      const picker = h('select', { 'aria-label': `Thiết bị cho ${slot}`, onchange: () => { memory.devices[slot] = picker.value; void openSources(); } });
      figure.append(picker);
      try {
        const inputs = await videoInputs();
        const want = CAMERA_IDENTITY[slot];
        const deviceId = memory.devices[slot] || inputs.find((d) => want && d.label.includes(want))?.deviceId;
        if (!deviceId) throw new Error(want ? `Không thấy camera USB ${want}. Cắm lại camera rồi bấm Tải lại.` : 'Chọn thiết bị camera.');
        const stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: deviceId }, width: 640, height: 480 }, audio: false });
        const track = stream.getVideoTracks()[0];
        if (!alive || LAPTOP_CAMERA.test(track.label) || (want && !memory.devices[slot] && !track.label.includes(want))) {
          stream.getTracks().forEach((t) => t.stop());
          if (!alive) return;
          throw new Error(`Camera mở ra là "${track.label}", không phải ${want || 'thiết bị đã chọn'}. Không dùng camera laptop.`);
        }
        if (track.label.includes(HEAD_CAMERA)) await applyExposure(track);   // only after the right camera is open; never on another device
        streams[slot] = stream;
        const video = h('video', { muted: true, playsinline: true }); video.muted = true; video.srcObject = stream; await video.play(); videos[slot] = video;
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        picker.replaceChildren(...devices.filter((d) => !LAPTOP_CAMERA.test(d.label)).map((d, i) => h('option', { value: d.deviceId }, d.label || `Camera ${i + 1}`)));
        picker.value = stream.getVideoTracks()[0].getSettings().deviceId || '';
        live = true;
      } catch (error) { failed = true; caption.textContent = `${SLOT_LABEL[slot] || slot}: ${error?.message && /camera/i.test(error.message) ? error.message : 'không mở được camera'}. Chọn ảnh mẫu để thử.`; picker.remove(); }
    }
    cameras.replaceChildren(...figures);
    cameras.dataset.count = String(figures.length);
    sourceBadge.textContent = chosen ? 'ẢNH MẪU' : live ? 'LIVE' : failed ? 'KHÔNG CÓ CAMERA' : '—';
    sourceBadge.className = `ai-chip ${chosen ? '' : live ? 'live' : 'bad'}`;
    lift(cameraVeil);
    syncLive();
    paint();
    sync();
  }

  /** Boxes with a filled tag so they stay readable on any image; the object to pick is drawn thicker. */
  function overlay(context) {
    const r = memory.result;
    context.font = '600 17px sans-serif'; context.textBaseline = 'alphabetic';
    for (const d of liveFresh() ? live.detections : r?.detections || []) {
      const [x0, y0, x1, y1] = d.bbox, color = BOX[d.color] || '#ecf2f1', chosen = near(d, r?.target);
      context.strokeStyle = color; context.lineWidth = chosen ? 5 : 2;
      context.strokeRect(x0, y0, x1 - x0, y1 - y0);
      const tag = `${d.label} ${Math.round(d.confidence * 100)}%${chosen ? ' · GẮP' : ''}`, width = context.measureText(tag).width + 12, top = Math.max(0, y0 - 24);
      context.fillStyle = color; context.fillRect(x0 - 1, top, width, 24);
      context.fillStyle = '#0c1011'; context.fillText(tag, x0 + 5, top + 17);
    }
    if (r?.place?.pixel) {
      const [x, y] = r.place.pixel; context.strokeStyle = '#ecf2f1'; context.lineWidth = 3;
      context.beginPath(); context.arc(x, y, 14, 0, 7); context.moveTo(x - 22, y); context.lineTo(x + 22, y); context.moveTo(x, y - 22); context.lineTo(x, y + 22); context.stroke();
      context.fillStyle = '#ecf2f1'; context.fillText('ĐẶT', x + 18, y - 16);
    }
    if (calibrating) {
      const corners = [[110, 90], [530, 90], [110, 390], [530, 390]];
      context.lineWidth = 2; context.font = '600 15px sans-serif';
      corners.forEach(([x, y], i) => {
        const next = i === calibrationPixels.length;
        if (i < calibrationPixels.length) return;
        context.strokeStyle = context.fillStyle = next ? '#f1b75b' : 'rgba(236,242,241,.45)';
        context.beginPath(); context.moveTo(x - 12, y - 12); context.lineTo(x + 12, y + 12); context.moveTo(x + 12, y - 12); context.lineTo(x - 12, y + 12); context.stroke();
        context.fillText(String(i + 1), x + 16, y - 10);
      });
      calibrationPixels.forEach(([x, y], i) => {
        context.fillStyle = '#6bd49a'; context.beginPath(); context.arc(x, y, 7, 0, 7); context.fill();
        context.fillStyle = '#0c1011'; context.font = '700 11px sans-serif'; context.fillText(String(i + 1), x - 3.5, y + 4); context.font = '600 15px sans-serif';
      });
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
  const liveWanted = () => alive && !document.hidden && memory.method === 'hybrid' && Boolean(videos.top) && Boolean(data?.runtime?.ready);

  function updateChip() {
    const parts = [];
    if (liveRunning) parts.push(live ? `Trực tiếp · ${liveFps.toFixed(1)} FPS · ${Math.round(live.seconds * 1000)} ms · ${live.detections.length} vật` : 'Trực tiếp · đang khởi động bộ nhận diện…');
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

  /** Mounted as soon as the panel opens, behind a veil, so the first Preview does not wait for it. */
  function ensureTwin() {
    if (twin) return Promise.resolve(twin);
    twinLoading ||= mountTwinViewer(twinHost).then((viewer) => { twin = viewer; lift(twinVeil); return viewer; }, (error) => { twinLoading = null; throw error; });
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
    let i = 0;
    player = setInterval(() => {
      const p = points[Math.min(i, points.length - 1)];
      show(p.joints, p.gripper);
      highlightPhase(p.phase);
      setBar(twinBar, p.t / total);
      twinNote.textContent = `Mô phỏng · ${PHASE_LABEL[p.phase] || p.phase} · ${p.t.toFixed(1)} / ${total.toFixed(1)} s`;
      if (i >= points.length - 1) { clearInterval(player); twinNote.textContent += ' · hết'; highlightPhase(''); }
      i += 2;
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
    phasesBox.replaceChildren(...shown.map((x, i) => h('li', { 'data-phase': x.name }, h('span', { class: 'n' }, String(i + 1)), h('span', {}, PHASE_LABEL[x.name] || x.name), h('small', {}, `${Math.max(0.1, x.end - x.start).toFixed(1)} s`))));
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

  const makePlan = () => { if (planButton.disabled) return undefined; return guarded(async () => {
    clearResult();
    const chosen = sample();
    const halogenPrompt = memory.method === 'hybrid' && !chosen && /halogen|bóng đèn|bulb/i.test(prompt.value);
    if (!chosen && data?.robot?.commissioned) { try { const { pose } = await bridge.aiPose(); robotLine.textContent = `Tư thế hiện tại (torque tắt): ${JOINTS.map((n, i) => `${n} ${pose[i]}`).join(' · ')}`; } catch { /* the plan will say the pose is unknown and Start stays blocked */ } }
    const request = { method: memory.method, prompt: prompt.value, model: modelSelect.value, detector: detectorSelect.value, settings: { graspHeight: heightMm(graspInput) / 1000, placeHeight: heightMm(placeInput) / 1000 } };
    if (chosen) request.sample = chosen.id;
    else { request.images = grab(); request.imageSource = 'camera'; memory.frames = { ...request.images }; }
    memory.result = await bridge.aiPlan(request);
    memory.resultAt = Date.now();
    if (!alive) return;
    drawResult(); await paint();
    if (memory.result.trajectory) void play();
  }); };

  const readPose = () => guarded(async () => {
    const { pose } = await bridge.aiPose();
    robotLine.textContent = `Tư thế đọc được (torque tắt): ${JOINTS.map((n, i) => `${n} ${pose[i]}`).join(' · ')}`;
    await ensureTwin(); show(pose.slice(0, 5), pose[5]); twinBadge.textContent = 'TƯ THẾ THẬT'; twinBadge.className = 'ai-chip live'; twinNote.textContent = 'Tư thế thật của robot lúc đọc.';
  });

  async function watchRun() {
    let status;
    try { status = await bridge.aiRunStatus(); } catch { return; }
    if (!alive) return;
    const was = running;
    running = Boolean(status.running);
    if (running) {
      const m = status.sample?.measured;
      runStartedAt = status.last?.startedAt || runStartedAt || Date.now();
      const planned = memory.result?.summary?.durationSeconds || 0;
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
        h('p', { class: 'faint' }, m ? `Pha: ${PHASE_LABEL[status.sample.phase] || status.sample.phase}` : 'Đang chờ telemetry đầu tiên…'));
    } else if (status.last) {
      const ok = status.last.state === 'COMPLETED';
      runBar.hidden = false; setBar(runBar, ok ? 1 : 0); runBar.classList.toggle('bad', !ok);
      runBox.replaceChildren(h('p', {}, h('span', { class: `op-badge ${ok ? 'ok' : 'bad'}` }, status.last.state), ` ${status.last.prompt || ''} · ${Math.round((status.last.durationMs || 0) / 1000)} s${status.last.code ? ` · ${status.last.code}` : ''}`),
        ok ? h('p', { class: 'faint' }, 'COMPLETED nghĩa là robot đã đi hết quỹ đạo, không chứng minh vật đã được gắp: hãy kiểm tra bằng mắt.') : '');
    } else if (!runBox.firstChild) runBox.replaceChildren(h('p', { class: 'faint' }, 'Chưa có lượt chạy nào. Kết quả và telemetry sẽ hiện ở đây.'));
    if (was && !running) highlightPhase('');
    sync();
  }

  const start = () => guarded(async () => {
    await bridge.aiStart(memory.result.planId, true);
    memory.result.planId = null;
    running = true; runStartedAt = Date.now(); runBar.classList.remove('bad'); sync();
  });

  // ---- camera calibration: the operator touches the table with the gripper tip, then clicks that spot -------------------------------------
  function clickImage(slot, event) {
    if (slot !== 'top' || !calibrating || busy) return;
    const box = event.currentTarget.getBoundingClientRect();
    const pixel = [(event.clientX - box.left) * 640 / box.width, (event.clientY - box.top) * 480 / box.height];
    if (trayMode) { trayPixel = pixel; trayMode = false; calibrationLine.textContent = 'Đã ghi vị trí khay.'; return; }
    void guarded(async () => { const r = await bridge.aiCalibrationPoint(pixel); calibrationPixels.push(pixel); calibrationHud.textContent = `Điểm ${r.points}: đã ghi. ${r.points < 4 ? `Chạm bàn ở góc ${r.points + 1} rồi bấm đầu gắp trên ảnh.` : 'Đủ 4 điểm, có thể Lưu.'}`; calibrationLine.textContent = `Đã ghi ${r.points} điểm (cần ít nhất 4, ở 4 góc vùng làm việc).`; });
  }
  function drawCalibration() {
    const c = data?.calibration;
    calibrationBox.replaceChildren(h('summary', {}, c ? `Calibration camera: ${c.points} điểm, sai số ${c.rmsMm} mm` : 'Calibration camera: chưa có (bắt buộc cho Vision + FK/IK trên robot thật)'),
      h('ol', {}, h('li', {}, 'Cố định camera trên và bàn. Chọn "Camera đang cắm".'), h('li', {}, 'Bật "Bắt đầu ghi điểm". Cầm tay robot (torque tắt), chạm đầu gắp xuống một điểm trên bàn.'),
        h('li', {}, 'Bấm đúng đầu gắp trên ảnh camera trên. Dấu X trên ảnh gợi ý 4 góc: điểm đã ghi chuyển xanh, điểm kế tiếp màu vàng.'), h('li', {}, 'Tuỳ chọn: ghi vị trí khay, rồi Lưu.')),
      h('div', { class: 'vla-actions' },
        h('button', { class: 'ghost', disabled: !data?.robot?.commissioned, onclick: () => { calibrating = true; calibrationPixels = []; memory.source = sourceSelect.value = ''; calibrationHud.hidden = false; calibrationHud.textContent = 'Đang ghi calibration: chạm bàn ở góc 1 rồi bấm đầu gắp trên ảnh.'; calibrationLine.textContent = 'Đang ghi: chạm bàn rồi bấm lên ảnh.'; void bridge.aiCalibrationReset().then(() => openSources()).catch(fail); } }, 'Bắt đầu ghi điểm'),
        h('button', { class: 'ghost', onclick: () => { if (calibrating) { trayMode = true; calibrationLine.textContent = 'Bấm vào giữa khay trên ảnh.'; } } }, 'Ghi vị trí khay'),
        h('button', { class: 'primary', onclick: () => guarded(async () => { const r = await bridge.aiCalibrationSave({ imageSize: [640, 480], trayPixel }); calibrating = false; calibrationPixels = []; trayPixel = null; calibrationHud.hidden = true; calibrationLine.textContent = `Đã lưu, sai số ${r.calibration.rmsMm} mm.`; await refresh(); }) }, 'Lưu calibration')),
      calibrationLine);
  }

  /** One click: fetch the school's pinned checkpoint to this computer. The main process checks the school's permission, the pinned commit and the SHA-256. */
  async function downloadModel() {
    const target = schoolModel();
    if (!target || busy) return;
    errorBox.textContent = '';
    downloadButton.disabled = true;
    const ticker = setInterval(async () => { try { school = await bridge.aiModels(); if (alive) drawLists(), drawModel(); } catch { /* the download call reports the failure */ } }, 2000);
    try { school = await bridge.aiModelDownload(target.repo); } catch (error) { fail(error); try { school = await bridge.aiModels(); } catch { /* keep the old list */ } }
    finally { clearInterval(ticker); downloadButton.disabled = false; }
    if (!alive) return;
    try { data = await bridge.aiStatus(); } catch { /* the model list is still correct */ }
    drawLists(); drawModel(); void openSources();
  }

  async function refresh() {
    try {
      data = await bridge.aiStatus();
      school = await bridge.aiModels().catch((e) => ({ models: [], error: aiErrorText(e) }));
      if (!alive) return;
      const rt = data.runtime;
      runtimeLine.textContent = rt.ready ? `Môi trường AI sẵn sàng: LeRobot ${rt.lerobot} · torch ${rt.torch} · ${rt.gpu || 'CPU'} · mỗi lần chỉ nạp một model.` : aiErrorText(new Error('vla_runtime_missing'));
      runtimeDot.className = `ai-dot ${rt.ready ? 'ok' : 'bad'}`;
      robotLine.textContent = data.robot?.commissioned ? 'Robot của trạm đã thiết lập. Đọc tư thế trước khi lập kế hoạch cho robot thật.' : 'Trạm chưa thiết lập robot: chỉ xem trước.';
      drawMethods(); drawLists(); drawCalibration(); prompt.value = memory.prompt;
      await openSources();
      drawResult(); await paint();
      if (firstLoad) { firstLoad = false; void ensureTwin().catch(() => lift(twinVeil)); }
    } catch (error) { if (alive) { runtimeLine.textContent = 'Không kiểm tra được môi trường AI.'; runtimeDot.className = 'ai-dot bad'; lift(cameraVeil); lift(twinVeil); fail(error); } }
    sync();
  }

  const stopProgress = bridge.onAiProgress?.((p) => { progress.textContent = p.stage; });
  onDispose?.(() => { alive = false; stopLive(); document.removeEventListener('visibilitychange', onVisibility); clearInterval(painter); clearInterval(player); clearInterval(poll); stopStreams(); twin?.dispose(); if (typeof stopProgress === 'function') stopProgress(); });

  optionsRow.append(h('label', {}, 'Model', modelSelect), downloadButton, h('label', {}, 'Bộ phát hiện', detectorSelect), modelStatus);
  clearResult();
  host.replaceChildren(
    h('div', { class: 'ai-head' }, h('h2', {}, 'AI Task'), h('div', { class: 'ai-status' }, runtimeDot, runtimeLine), h('button', { class: 'ghost', onclick: () => { void refresh(); } }, 'Tải lại')),
    h('div', { class: 'ai-methodrow' }, methodBar, methodHint),
    h('div', { class: 'ai-stage' },
      h('section', { class: 'ai-pane', 'aria-label': 'Camera Live View' },
        h('div', { class: 'ai-pane-head' }, h('h3', {}, 'Camera Live View'), sourceBadge, h('span', { class: 'ai-grow' }), sourceSelect),
        h('div', { class: 'ai-view' }, cameras, calibrationHud, cameraVeil), detectionChip),
      h('section', { class: 'ai-pane', 'aria-label': 'Digital Twin' },
        h('div', { class: 'ai-pane-head' }, h('h3', {}, 'Digital Twin'), twinBadge, h('span', { class: 'ai-grow' }), replayButton),
        h('div', { class: 'ai-view' }, twinHost, twinVeil),
        twinBar, twinNote)),
    optionsRow,
    h('div', { class: 'ai-command' },
      h('label', { class: 'ai-prompt-label' }, 'Câu lệnh', prompt),
      examples,
      h('div', { class: 'ai-actions' }, planButton, startButton, stopButton, cancelButton, progress),
      startHint, errorBox),
    heightsRow,
    h('div', { class: 'ai-plan' },
      h('section', { class: 'ai-card' }, taskBox, h('h3', { class: 'ai-sub' }, 'Kế hoạch chuyển động'), phasesBox),
      h('section', { class: 'ai-card' }, h('h3', {}, 'Vật thể nhận diện'), objectsBox)),
    h('div', { class: 'ai-execution' },
      h('div', { class: 'ai-exec-head' }, h('h3', {}, 'Thực thi trên robot thật'), poseButton),
      robotLine, runBar, runBox, telemetry),
    calibrationBox);
  sync();
  poll = setInterval(() => { void watchRun(); }, 500);
  void refresh();
}
