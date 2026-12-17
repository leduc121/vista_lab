/**
 * "AI Task": choose a control method, give a prompt, look at what the camera sees, preview the planned motion on the Digital Twin, then Start / STOP.
 * The panel sends a prompt and camera frames; it never builds or sends a trajectory to the robot (ai-task.js runs only the plan it computed itself).
 */
import { swirl } from './loader.js';
import { mountTwinViewer, poseFromReadings } from './twin-viewer.js';

const METHODS = [['hybrid', 'Vision + FK/IK'], ['act', 'ACT'], ['smolvla', 'SmolVLA']];
const HINT = {
  hybrid: 'Nhận diện vật theo màu, đổi toạ độ ảnh sang bàn, giải IK. Không phải mô hình VLA.',
  act: 'Policy đã học một tác vụ; prompt chỉ dùng để chọn tác vụ, mô hình không đọc câu chữ.',
  smolvla: 'Mô hình VLA: ảnh, câu lệnh và tư thế robot cho ra chuỗi action.',
};
const JOINTS = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const SLOT_LABEL = { top: 'Camera trên', front: 'Camera trước', wrist: 'Camera cổ tay', handeye: 'Camera cổ tay' };
const BOX = { red: '#ff7272', blue: '#6aa8ff', green: '#6bd49a', yellow: '#f1b75b' };
const memory = { method: 'hybrid', model: '', source: '', prompt: '', devices: {}, result: null, frames: {} };   // survives switching tabs

export const aiErrorText = (error) => {
  const text = String(error?.message || error || '').replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
  if (text === 'vla_runtime_missing') return 'Chưa có môi trường AI trên máy này. Chạy vla/setup-vla.sh rồi bấm Tải lại.';
  if (text === 'operator_required') return 'Phiên Operator đã hết hạn. Đăng nhập lại.';
  if (text.startsWith('hardware_busy')) return 'Robot đang được chức năng khác sử dụng (Teleoperation hoặc chương trình đã duyệt).';
  const match = /^ai:([A-Z_0-9]+):([\s\S]*)$/.exec(text);
  return match ? `${match[2]} (${match[1]})` : text || 'Lỗi không xác định.';
};
const loadImage = (url) => new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => reject(new Error('Không đọc được ảnh.')); img.src = url; });

export function mountAiTask({ h, bridge, host, onDispose }) {
  let data = null, alive = true, busy = false, running = false, twin = null, player = null, poll = null, streams = {}, videos = {}, canvases = {}, calibrating = false, trayMode = false, trayPixel = null;
  const errorBox = h('div', { class: 'err', role: 'alert', 'data-testid': 'ai-error' });
  const runtimeLine = h('p', { class: 'faint', role: 'status', 'data-testid': 'ai-runtime' }, 'Đang kiểm tra môi trường AI…');
  const spinner = h('span', { class: 'vista-loading ai-spin' }, swirl(24)); spinner.hidden = true;
  const progress = h('span', { class: 'faint', role: 'status' });
  const methodBar = h('div', { class: 'ai-methods', role: 'radiogroup', 'aria-label': 'Phương án điều khiển' });
  const methodHint = h('p', { class: 'faint' });
  const modelSelect = h('select', { 'data-testid': 'ai-model', onchange: () => { memory.model = modelSelect.value; clearResult(); drawModel(); void openSources(); } });
  const detectorSelect = h('select', { 'data-testid': 'ai-detector', onchange: () => { memory.detector = detectorSelect.value; clearResult(); } },
    h('option', { value: 'color' }, 'Màu (OpenCV)'), h('option', { value: 'yolo' }, 'YOLO (weights của nhóm)'));
  const modelStatus = h('p', { class: 'faint', 'data-testid': 'ai-model-status' });
  const sourceSelect = h('select', { 'data-testid': 'ai-source', onchange: () => { memory.source = sourceSelect.value; clearResult(); void openSources(); } });
  const cameras = h('div', { class: 'ai-cameras', 'data-testid': 'ai-cameras' });
  const prompt = h('input', { type: 'text', 'data-testid': 'ai-prompt', maxlength: '300', placeholder: 'Ví dụ: Move the red block into the tray.', oninput: () => { memory.prompt = prompt.value; clearResult(); }, onkeydown: (e) => { if (e.key === 'Enter') void makePlan(); } });
  const planButton = h('button', { class: 'primary', 'data-testid': 'ai-plan', onclick: () => makePlan() }, 'Xem trước');
  const cancelButton = h('button', { class: 'ghost', hidden: true, onclick: () => { void bridge.aiCancel().catch(() => {}); } }, 'Hủy');
  const taskBox = h('div', { 'data-testid': 'ai-task-preview' });
  const twinHost = h('div', { class: 'twin-canvas ai-twin', 'data-testid': 'ai-twin' });
  const replayButton = h('button', { class: 'ghost', disabled: true, onclick: () => play() }, 'Phát lại');
  const twinNote = h('p', { class: 'faint' }, 'Digital Twin: chưa có kế hoạch.');
  const poseButton = h('button', { class: 'ghost', 'data-testid': 'ai-pose', onclick: () => readPose() }, 'Đọc tư thế robot');
  const supported = h('input', { type: 'checkbox', 'data-testid': 'ai-supported', onchange: () => sync() });
  const startButton = h('button', { class: 'primary', 'data-testid': 'ai-start', disabled: true, onclick: () => start() }, 'Start trên robot thật');
  const stopButton = h('button', { class: 'danger-action', 'data-testid': 'ai-stop', disabled: true, onclick: () => { void bridge.aiStop().catch((e) => fail(e)); } }, 'STOP');
  const robotLine = h('p', { class: 'faint', 'data-testid': 'ai-robot' });
  const runBox = h('div', { role: 'status', 'data-testid': 'ai-run' });
  const calibrationBox = h('details', { class: 'ai-calibration' });
  const calibrationLine = h('p', { class: 'faint', 'data-testid': 'ai-calibration-status' });

  const fail = (error) => { errorBox.textContent = aiErrorText(error); };
  const sample = () => data?.samples?.find((s) => s.id === sourceSelect.value) || null;
  const model = () => data?.models?.find((m) => m.repo === modelSelect.value) || null;
  const slots = () => memory.method === 'hybrid' ? ['top'] : (model()?.cameras || []).filter((c) => !c.includes('empty_camera')).map((c) => c.replace('observation.images.', ''));

  const sync = () => {
    spinner.hidden = !busy;
    cancelButton.hidden = !busy;
    planButton.disabled = busy || running || !data?.runtime?.ready || !prompt.value.trim() || (memory.method !== 'hybrid' && !model());
    poseButton.disabled = busy || running || !data?.robot?.commissioned;
    const ready = memory.result?.planId && !memory.result.physicalBlockers?.length;
    startButton.disabled = busy || running || !ready || !supported.checked;
    stopButton.disabled = !running;
  };

  function drawMethods() {
    methodBar.replaceChildren(...METHODS.map(([key, label]) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(memory.method === key), class: memory.method === key ? 'active' : '', 'data-testid': `ai-method-${key}`,
      onclick: () => { if (memory.method === key || busy || running) return; memory.method = key; memory.source = ''; clearResult(); drawMethods(); drawLists(); void openSources(); } }, label)));
    methodHint.textContent = HINT[memory.method];
  }

  function drawLists() {
    const models = (data?.models || []).filter((m) => m.architecture === memory.method);
    modelSelect.replaceChildren(...models.map((m) => h('option', { value: m.repo }, m.repo)));
    if (models.some((m) => m.repo === memory.model)) modelSelect.value = memory.model;
    memory.model = modelSelect.value;
    modelSelect.closest('label')?.toggleAttribute('hidden', memory.method === 'hybrid');
    detectorSelect.closest('label')?.toggleAttribute('hidden', memory.method !== 'hybrid' || !data?.yolo);
    detectorSelect.value = data?.yolo ? memory.detector || 'color' : 'color';
    const samples = (data?.samples || []).filter((s) => s.for === memory.method);
    sourceSelect.replaceChildren(h('option', { value: '' }, 'Camera đang cắm (live)'), ...samples.map((s) => h('option', { value: s.id }, s.label)));
    sourceSelect.value = samples.some((s) => s.id === memory.source) ? memory.source : (memory.source === '' && memory.cameraChosen ? '' : samples[0]?.id || '');
    memory.source = sourceSelect.value;
    drawModel();
  }

  function drawModel() {
    const m = model(), task = data?.tasks?.[m?.repo];
    modelStatus.textContent = memory.method === 'hybrid' ? data?.yolo ? 'Chọn bộ phát hiện: màu cho khối màu, YOLO cho vật mà weights của nhóm đã học.' : 'Bộ phát hiện: màu (OpenCV). YOLO bật khi đặt VISTA_YOLO_WEIGHTS.'
      : m ? `Đã tải · license ${m.license} · ${Math.round(m.sizeBytes / 1e6)} MB · camera: ${slots().join(', ')}${task ? ` · tác vụ: ${task.task}. ${task.note}` : ' · chưa khai báo tác vụ'}`
        : 'Chưa import model cho phương án này (mở "Import model" bên dưới).';
    sync();
  }

  const stopStreams = () => { for (const s of Object.values(streams)) s.getTracks().forEach((t) => t.stop()); streams = {}; videos = {}; canvases = {}; };

  async function openSources() {
    memory.cameraChosen = sourceSelect.value === '';
    stopStreams();
    const chosen = sample();
    if (chosen && (!prompt.value || data.samples.some((s) => s.prompt === prompt.value))) prompt.value = memory.prompt = chosen.prompt;
    const figures = [];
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
        const stream = await navigator.mediaDevices.getUserMedia({ video: memory.devices[slot] ? { deviceId: { exact: memory.devices[slot] }, width: 640, height: 480 } : { width: 640, height: 480 }, audio: false });
        if (!alive) { stream.getTracks().forEach((t) => t.stop()); return; }
        streams[slot] = stream;
        const video = h('video', { muted: true, playsinline: true }); video.muted = true; video.srcObject = stream; await video.play(); videos[slot] = video;
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        picker.replaceChildren(...devices.map((d, i) => h('option', { value: d.deviceId }, d.label || `Camera ${i + 1}`)));
        picker.value = stream.getVideoTracks()[0].getSettings().deviceId || '';
      } catch { caption.textContent = `${SLOT_LABEL[slot] || slot}: không mở được camera. Chọn ảnh mẫu để thử.`; picker.remove(); }
    }
    cameras.replaceChildren(...figures);
    paint();
    sync();
  }

  function overlay(context) {
    const r = memory.result;
    context.lineWidth = 3; context.font = '16px sans-serif';
    for (const d of r?.detections || []) {
      const [x0, y0, x1, y1] = d.bbox, color = BOX[d.color] || '#ecf2f1', chosen = r.target && d.center[0] === r.target.center[0] && d.center[1] === r.target.center[1];
      context.strokeStyle = context.fillStyle = color; context.lineWidth = chosen ? 5 : 2;
      context.strokeRect(x0, y0, x1 - x0, y1 - y0);
      context.fillText(`${d.label} ${Math.round(d.confidence * 100)}%${chosen ? ' ◀ gắp' : ''}`, x0, Math.max(16, y0 - 6));
    }
    if (r?.place?.pixel) { const [x, y] = r.place.pixel; context.strokeStyle = '#ecf2f1'; context.beginPath(); context.arc(x, y, 12, 0, 7); context.moveTo(x - 18, y); context.lineTo(x + 18, y); context.moveTo(x, y - 18); context.lineTo(x, y + 18); context.stroke(); }
  }

  /** Live video + the boxes of the last plan. A sample is redrawn only when a result arrives. */
  async function paint() {
    for (const [slot, canvas] of Object.entries(canvases)) {
      const context = canvas.getContext('2d');
      if (videos[slot]) context.drawImage(videos[slot], 0, 0, 640, 480);
      else if (memory.frames[slot] && memory.result) context.drawImage(await loadImage(memory.frames[slot]), 0, 0, 640, 480);
      if (slot === 'top') overlay(context);
    }
  }
  const painter = setInterval(() => { if (Object.keys(videos).length) void paint(); }, 100);

  function grab() {
    const images = {};
    for (const [slot, video] of Object.entries(videos)) {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
      canvas.getContext('2d').drawImage(video, 0, 0, 640, 480);
      images[slot] = canvas.toDataURL('image/jpeg', 0.92);
    }
    return images;
  }

  async function ensureTwin() {
    if (twin) return twin;
    twinHost.replaceChildren(swirl(40));
    twin = await mountTwinViewer(twinHost);
    return twin;
  }
  const show = (joints, gripper) => twin?.setPose(poseFromReadings(Object.fromEntries(JOINTS.map((n, i) => [n, i === 5 ? gripper : joints[i]]))).radians, { snap: true });
  async function play() {
    clearInterval(player);
    const points = memory.result?.trajectory;
    if (!points?.length) return;
    try { await ensureTwin(); } catch (error) { twinNote.textContent = `Không mở được Digital Twin: ${error.message}`; return; }
    if (!alive) return;
    let i = 0;
    player = setInterval(() => {
      const p = points[Math.min(i, points.length - 1)];
      show(p.joints, p.gripper);
      twinNote.textContent = `Mô phỏng xem trước · ${p.phase} · ${p.t.toFixed(1)} / ${points.at(-1).t.toFixed(1)} s`;
      if (i >= points.length - 1) { clearInterval(player); twinNote.textContent += ' · hết'; }
      i += 2;
    }, 100);
  }

  function clearResult() { memory.result = null; clearInterval(player); taskBox.replaceChildren(); replayButton.disabled = true; twinNote.textContent = 'Digital Twin: chưa có kế hoạch.'; errorBox.textContent = ''; void paint(); sync(); }

  function drawResult() {
    const r = memory.result;
    if (!r) return taskBox.replaceChildren();
    const fact = (k, v) => [h('dt', {}, k), h('dd', {}, v)];
    const s = r.summary, m = r.measurements;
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
    const request = { method: memory.method, prompt: prompt.value, model: modelSelect.value, detector: detectorSelect.value };
    if (chosen) request.sample = chosen.id;
    else { request.images = grab(); request.imageSource = 'camera'; memory.frames = { ...request.images }; }
    memory.result = await bridge.aiPlan(request);
    if (!alive) return;
    drawResult(); await paint();
    if (memory.result.trajectory) void play();
  }); };

  const readPose = () => guarded(async () => {
    const { pose } = await bridge.aiPose();
    robotLine.textContent = `Tư thế đọc được (torque tắt): ${JOINTS.map((n, i) => `${n} ${pose[i]}`).join(' · ')}`;
    await ensureTwin(); show(pose.slice(0, 5), pose[5]); twinNote.textContent = 'Tư thế thật của robot lúc đọc.';
  });

  async function watchRun() {
    let status;
    try { status = await bridge.aiRunStatus(); } catch { return; }
    if (!alive) return;
    const was = running;
    running = Boolean(status.running);
    if (running) {
      const m = status.sample?.measured;
      if (m) { clearInterval(player); await ensureTwin().catch(() => {}); twin?.setPose(poseFromReadings(m).radians); twinNote.textContent = `Telemetry trực tiếp · ${status.sample.phase} · cách đây ${Math.round(status.ageMs / 100) / 10} s`; }
      runBox.replaceChildren(h('p', {}, h('span', { class: 'op-badge warn' }, status.stopping ? 'ĐANG DỪNG' : 'ĐANG CHẠY'), ` ${status.last?.prompt || ''}`),
        m ? h('p', { class: 'faint' }, JOINTS.map((n) => `${n} ${m[n] ?? '—'}`).join(' · ')) : '');
    } else if (status.last) {
      const ok = status.last.state === 'COMPLETED';
      runBox.replaceChildren(h('p', {}, h('span', { class: `op-badge ${ok ? 'ok' : 'bad'}` }, status.last.state), ` ${status.last.prompt || ''} · ${Math.round((status.last.durationMs || 0) / 1000)} s${status.last.code ? ` · ${status.last.code}` : ''}`),
        ok ? h('p', { class: 'faint' }, 'COMPLETED nghĩa là robot đã đi hết quỹ đạo, không chứng minh vật đã được gắp: hãy kiểm tra bằng mắt.') : '');
    }
    if (was && !running) supported.checked = false;
    sync();
  }

  const start = () => guarded(async () => {
    await bridge.aiStart(memory.result.planId, supported.checked);
    memory.result.planId = null;
    running = true; sync();
  });

  // ---- camera calibration: the operator touches the table with the gripper tip, then clicks that spot -------------------------------------
  function clickImage(slot, event) {
    if (slot !== 'top' || !calibrating || busy) return;
    const box = event.currentTarget.getBoundingClientRect();
    const pixel = [(event.clientX - box.left) * 640 / box.width, (event.clientY - box.top) * 480 / box.height];
    if (trayMode) { trayPixel = pixel; trayMode = false; calibrationLine.textContent = 'Đã ghi vị trí khay.'; return; }
    void guarded(async () => { const r = await bridge.aiCalibrationPoint(pixel); calibrationLine.textContent = `Đã ghi ${r.points} điểm (cần ít nhất 4, ở 4 góc vùng làm việc).`; });
  }
  function drawCalibration() {
    const c = data?.calibration;
    calibrationBox.replaceChildren(h('summary', {}, c ? `Calibration camera: ${c.points} điểm, sai số ${c.rmsMm} mm` : 'Calibration camera: chưa có (bắt buộc cho Vision + FK/IK trên robot thật)'),
      h('ol', {}, h('li', {}, 'Cố định camera trên và bàn. Chọn "Camera đang cắm".'), h('li', {}, 'Bật "Bắt đầu ghi điểm". Cầm tay robot (torque tắt), chạm đầu gắp xuống một điểm trên bàn.'),
        h('li', {}, 'Bấm đúng đầu gắp trên ảnh camera trên. Lặp lại ở ít nhất 4 góc.'), h('li', {}, 'Tuỳ chọn: ghi vị trí khay, rồi Lưu.')),
      h('div', { class: 'vla-actions' },
        h('button', { class: 'ghost', disabled: !data?.robot?.commissioned, onclick: () => { calibrating = true; memory.source = sourceSelect.value = ''; calibrationLine.textContent = 'Đang ghi: chạm bàn rồi bấm lên ảnh.'; void bridge.aiCalibrationReset().then(() => openSources()).catch(fail); } }, 'Bắt đầu ghi điểm'),
        h('button', { class: 'ghost', onclick: () => { if (calibrating) { trayMode = true; calibrationLine.textContent = 'Bấm vào giữa khay trên ảnh.'; } } }, 'Ghi vị trí khay'),
        h('button', { class: 'primary', onclick: () => guarded(async () => { const r = await bridge.aiCalibrationSave({ imageSize: [640, 480], trayPixel }); calibrating = false; trayPixel = null; calibrationLine.textContent = `Đã lưu, sai số ${r.calibration.rmsMm} mm.`; await refresh(); }) }, 'Lưu calibration')),
      calibrationLine);
  }

  async function refresh() {
    try {
      data = await bridge.aiStatus();
      if (!alive) return;
      const rt = data.runtime;
      runtimeLine.textContent = rt.ready ? `Môi trường AI sẵn sàng: LeRobot ${rt.lerobot} · torch ${rt.torch} · ${rt.gpu || 'CPU'} · mỗi lần chỉ nạp một model.` : aiErrorText(new Error('vla_runtime_missing'));
      robotLine.textContent = data.robot?.commissioned ? 'Robot của trạm đã thiết lập. Đọc tư thế trước khi lập kế hoạch cho robot thật.' : 'Trạm chưa thiết lập robot: chỉ xem trước.';
      drawMethods(); drawLists(); drawCalibration(); prompt.value = memory.prompt;
      await openSources();
      drawResult(); await paint();
    } catch (error) { if (alive) { runtimeLine.textContent = 'Không kiểm tra được môi trường AI.'; fail(error); } }
    sync();
  }

  const stopProgress = bridge.onAiProgress?.((p) => { progress.textContent = p.stage; });
  onDispose?.(() => { alive = false; clearInterval(painter); clearInterval(player); clearInterval(poll); stopStreams(); twin?.dispose(); if (typeof stopProgress === 'function') stopProgress(); });

  host.replaceChildren(
    h('div', { class: 'program-card-head' }, h('h2', {}, 'AI Task'), h('button', { class: 'ghost', onclick: () => { void refresh(); } }, 'Tải lại')),
    runtimeLine, methodBar, methodHint,
    h('div', { class: 'vla-fields' }, h('label', {}, 'Model', modelSelect), h('label', {}, 'Bộ phát hiện', detectorSelect), h('label', {}, 'Nguồn ảnh', sourceSelect)),
    modelStatus,
    h('div', { class: 'ai-prompt' }, prompt, planButton, cancelButton, spinner), progress, errorBox,
    h('div', { class: 'ai-stage' },
      h('div', {}, cameras, taskBox),
      h('div', {}, twinHost, h('div', { class: 'vla-actions' }, replayButton, twinNote))),
    h('div', { class: 'ai-execution' }, h('h3', {}, 'Robot thật'), robotLine,
      h('div', { class: 'vla-actions' }, poseButton, h('label', { class: 'ai-check' }, supported, 'Tay robot đã được đỡ, vùng làm việc trống'), startButton, stopButton),
      runBox),
    calibrationBox);
  sync();
  poll = setInterval(() => { void watchRun(); }, 500);
  void refresh();
}
