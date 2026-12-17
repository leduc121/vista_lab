/**
 * "VLA Model Demo": pick an imported Hugging Face VLA checkpoint, type a prompt, run one real inference on a recorded sample observation, read the predicted
 * actions. Display only: this panel has no control that could send anything to a robot.
 */
import { swirl } from './loader.js';

const CAMERA_LABEL = { top: 'Camera trên', wrist: 'Camera cổ tay' };
const memory = { model: '', sample: '', prompt: '', result: null, error: '' };   // survives switching tabs while the app is open

export const vlaErrorText = (error) => {
  const text = String(error?.message || error || '').replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
  if (text === 'vla_runtime_missing') return 'Chưa có môi trường chạy VLA trên máy này. Chạy vla/setup-vla.sh (xem tài liệu), rồi bấm Tải lại.';
  if (text === 'vla_busy') return 'Đang có một tác vụ VLA chạy. Chờ xong hoặc bấm Hủy.';
  if (text === 'operator_required' || /operator/i.test(text) && !text.startsWith('vla:')) return 'Phiên Operator đã hết hạn. Đăng nhập lại.';
  const match = /^vla:([A-Z_]+):([\s\S]*)$/.exec(text);
  return match ? `${match[2]} (${match[1]})` : text || 'Lỗi không xác định.';
};
const short = (sha) => String(sha || '').slice(0, 10);

export function mountVlaDemo({ h, bridge, host, onDispose }) {
  const status = h('p', { class: 'faint', role: 'status', 'data-testid': 'vla-runtime' }, 'Đang kiểm tra môi trường VLA…');
  const progress = h('div', { class: 'faint', role: 'status', 'data-testid': 'vla-progress' });
  const spinner = h('div', { class: 'vista-loading', 'aria-hidden': 'true' }, swirl(40));
  spinner.hidden = true;
  const errorBox = h('div', { class: 'err', role: 'alert', 'data-testid': 'vla-error' }, memory.error);
  const modelSelect = h('select', { 'data-testid': 'vla-model', onchange: () => { memory.model = modelSelect.value; drawModel(); } });
  const modelInfo = h('p', { class: 'faint' });
  const repo = h('input', { type: 'text', 'data-testid': 'vla-repo', placeholder: 'owner/name trên Hugging Face' });
  const revision = h('input', { type: 'text', value: 'main', 'aria-label': 'Revision' });
  const sampleSelect = h('select', { 'data-testid': 'vla-sample', onchange: () => { memory.sample = sampleSelect.value; drawSample(true); } });
  const sampleView = h('div', { class: 'vla-sample' });
  const prompt = h('textarea', { 'data-testid': 'vla-prompt', maxlength: '300', placeholder: 'Nhập chỉ dẫn, ví dụ: Pick up the cube and place it in the box.', oninput: () => { memory.prompt = prompt.value; sync(); } });
  const importButton = h('button', { class: 'ghost', 'data-testid': 'vla-import', onclick: () => importModel() }, 'Import model');
  const runButton = h('button', { class: 'primary', 'data-testid': 'vla-run', onclick: () => run() }, 'Run Inference');
  const cancelButton = h('button', { class: 'ghost', 'data-testid': 'vla-cancel', hidden: true, onclick: () => { void bridge.vlaCancel().catch(() => {}); } }, 'Hủy');
  const resultBox = h('div', { 'data-testid': 'vla-result' });
  let data = null, busy = false, alive = true;

  const sync = () => {
    spinner.hidden = !busy;
    runButton.disabled = busy || !data?.runtime?.ready || !modelSelect.value || !prompt.value.trim();
    importButton.disabled = busy || !data?.runtime?.ready;
    cancelButton.hidden = !busy;
  };
  const fail = (error) => { memory.error = vlaErrorText(error); errorBox.textContent = memory.error; };

  function drawModel() {
    const m = data?.models?.find((x) => x.repo === modelSelect.value);
    modelInfo.textContent = m ? `Revision ${short(m.revision)} · ${m.architecture} · license ${m.license} · ${Math.round(m.sizeBytes / 1e6)} MB · dataset ${m.datasets?.join(', ') || '—'}` : 'Chưa import model nào.';
    sync();
  }
  function drawSample(replacePrompt) {
    const source = data?.samples, sample = source?.samples?.find((x) => x.id === sampleSelect.value);
    if (!sample) return sampleView.replaceChildren();
    if (replacePrompt || !memory.prompt) { prompt.value = memory.prompt = sample.recordedTask; }
    sampleView.replaceChildren(
      h('div', { class: 'vla-cameras' }, Object.entries(sample.previews || {}).map(([camera, url]) => h('figure', {}, h('img', { src: url, alt: CAMERA_LABEL[camera] || camera }), h('figcaption', {}, CAMERA_LABEL[camera] || camera)))),
      h('p', { class: 'faint' }, `Đang dùng observation mẫu đã ghi, không phải trạng thái robot của bạn. Nguồn: ${source.dataset} @ ${short(source.datasetRevision)} (${source.license}), episode ${sample.episode}, frame ${sample.frame}.`),
      h('p', { class: 'faint' }, `Khớp: ${source.jointNames.map((n, i) => `${n} ${sample.state[i]}`).join(' · ')}`));
    sync();
  }
  function drawResult() {
    const r = memory.result;
    if (!r) return resultBox.replaceChildren();
    const fact = (k, v) => [h('dt', {}, k), h('dd', {}, v)];
    resultBox.replaceChildren(
      h('div', { class: 'program-card-head' }, h('h3', {}, 'Kết quả'), h('span', { class: 'op-badge ok' }, 'INFERENCE OK')),
      h('dl', { class: 'program-summary' }, ...fact('Model', r.model.repo), ...fact('Phiên bản', `${short(r.model.revision)} · sha256 ${short(r.model.sha256)}`), ...fact('Prompt', r.prompt),
        ...fact('Observation', `${r.sample.id} · episode ${r.sample.episode} frame ${r.sample.frame}`), ...fact('Thiết bị', r.gpu || r.device), ...fact('Thời gian suy luận', `${r.inferenceSeconds} s (nạp model ${r.loadSeconds} s)`),
        ...fact('Output', `${r.actions.length} bước × ${r.jointNames.length} khớp, seed ${r.seed}`)),
      h('p', { class: 'vla-note' }, 'Chỉ hiển thị: các giá trị này không được gửi tới robot, mô phỏng hay máy chủ.'),
      h('div', { class: 'vla-table-wrap' }, h('table', { class: 'vla-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Bước'), r.jointNames.map((n) => h('th', {}, n)))),
        h('tbody', {}, r.actions.map((row, i) => h('tr', {}, h('td', {}, String(i + 1)), row.map((v) => h('td', {}, v.toFixed(2)))))))));
  }

  async function refresh() {
    try {
      data = await bridge.vlaStatus();
      if (!alive) return;
      const rt = data.runtime;
      status.textContent = rt.ready ? `Môi trường VLA sẵn sàng: LeRobot ${rt.lerobot} · torch ${rt.torch} · ${rt.gpu || 'CPU'}` : vlaErrorText(new Error('vla_runtime_missing'));
      modelSelect.replaceChildren(...data.models.map((m) => h('option', { value: m.repo }, m.repo)));
      if (data.models.some((m) => m.repo === memory.model)) modelSelect.value = memory.model;
      memory.model = modelSelect.value;
      if (!data.models.length && !repo.value) repo.value = data.defaultModel;
      sampleSelect.replaceChildren(...(data.samples?.samples || []).map((s) => h('option', { value: s.id }, `${s.id} · episode ${s.episode}, frame ${s.frame}`)));
      if (memory.sample) sampleSelect.value = memory.sample;
      memory.sample = sampleSelect.value;
      prompt.value = memory.prompt;
      busy = data.busy;
      if (busy) progress.textContent = 'Đang có tác vụ VLA chạy…';
      drawModel(); drawSample(false); drawResult();
    } catch (error) { if (alive) { status.textContent = 'Không kiểm tra được môi trường VLA.'; fail(error); } }
    sync();
  }
  async function guarded(work) {
    busy = true; memory.error = ''; errorBox.textContent = ''; sync();
    try { await work(); } catch (error) { fail(error); } finally { busy = false; progress.textContent = ''; sync(); }
  }
  const importModel = () => guarded(async () => {
    const { model } = await bridge.vlaImport(repo.value.trim(), revision.value.trim() || 'main');
    memory.model = model.repo;
    if (alive) await refresh();
  });
  const run = () => guarded(async () => {
    memory.result = null; drawResult(); progress.textContent = 'Đang khởi động…';
    memory.result = await bridge.vlaRun({ model: modelSelect.value, sample: sampleSelect.value, prompt: prompt.value, seed: 0 });
    drawResult();
  });

  const stop = bridge.onVlaProgress?.((p) => { progress.textContent = p.stage; });
  onDispose?.(() => { alive = false; if (typeof stop === 'function') stop(); });   // the browser preview wraps every bridge call in a promise
  host.replaceChildren(
    h('div', { class: 'program-card-head' }, h('h2', {}, 'VLA Model Demo'), h('button', { class: 'ghost', onclick: () => { void refresh(); } }, 'Tải lại')),
    status,
    spinner,
    h('div', { class: 'vla-fields' },
      h('label', {}, 'Model', modelSelect), h('label', {}, 'Observation mẫu', sampleSelect)),
    modelInfo,
    h('details', {}, h('summary', {}, 'Import model từ Hugging Face'), h('div', { class: 'vla-import' }, repo, revision, importButton),
      h('p', { class: 'faint' }, 'Chỉ nhận checkpoint SmolVLA 6 khớp dạng safetensors, dùng đúng 2 camera của mẫu. Code trong repository không được chạy.')),
    sampleView,
    h('div', { class: 'vla-fields' }, h('label', {}, 'Prompt', prompt)),
    h('div', { class: 'vla-actions' }, runButton, cancelButton, progress),
    errorBox, resultBox);
  sync();
  void refresh();
}
