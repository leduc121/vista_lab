// Robot Setup, one click. Display and the setup:* calls only: the whole configuration (hardware, school, Resource, Edge identity, binding, verification) is run and
// checked by the main process (robot-setup-auto.js) with the existing Robot Setup contracts. Nothing here opens the robot, moves it or keeps the password.
import { robotSetupManualView, setupError } from './robot-setup.js';
import { swirl } from './loader.js';

const STEP_HELP = {
  hardware: 'Cắm SO-101 Follower bằng USB rồi bấm Thử lại. Nếu vẫn không thấy, kiểm tra cáp và nguồn của robot.',
  runtime: 'Cài hoặc sửa Edge runtime của máy này (xem hướng dẫn cài đặt Desktop), rồi bấm Thử lại.',
  auth: 'Đăng nhập bằng tài khoản instructor hoặc School Admin của đúng trường.',
  resource: 'Nhờ School Admin cấp Robot Resource cho trường (Web → School → Robots) rồi bấm Thử lại.',
  identity: 'Kiểm tra mạng. Nếu tài khoản không được đăng ký thiết bị, nhờ School Admin tạo mã trên Web.',
  binding: 'Cấu hình cũ vẫn được giữ nguyên. Sửa điều kiện bị báo rồi bấm Thử lại.',
  verify: 'Binding đã ghi nhưng chưa được máy chủ xác nhận. Kiểm tra mạng rồi bấm Thử lại.',
};
const CODES = {
  station_not_configured: 'Station chưa được cấu hình lần đầu (thiếu execution.json hoặc so101-pair.json).',
  follower_not_configured: 'Station chưa ghi serial của SO-101 Follower.',
  follower_not_detected: 'Không thấy SO-101 Follower trên USB.',
  follower_serial_mismatch: 'Có thiết bị USB nhưng không phải SO-101 Follower mà station đã cấu hình.',
  runtime_missing: 'Không thấy Edge runtime của máy này.',
  resource_not_available: 'Robot Resource đang không ở trạng thái sẵn sàng (available).',
  resource_busy: 'Robot Resource đang chạy một chương trình.',
  binding_unverified: 'Đã ghi binding nhưng đọc lại không khớp. Cấu hình cũ có thể đã được khôi phục.',
  verification_failed: 'Máy chủ hoặc kiểm tra cục bộ không xác nhận cấu hình.',
  verification_blocked: 'Chưa xác minh được (mất mạng hoặc thiếu quyền).',
  setup_target_invalid: 'Chưa chọn Robot Resource hợp lệ.',
  setup_operation_running: 'Một lần cấu hình khác đang chạy.',
  cancelled: 'Đã hủy. Cấu hình hiện tại không thay đổi.',
  device_permission_required: 'Tài khoản không được quản lý Edge Device của trường hiện tại.',
  unexpected_error: 'Lỗi không xác định. Thử lại; nếu lặp lại, mở Chẩn đoán nâng cao và gửi cho người hỗ trợ.',
  resource_not_usable: 'Không có Robot Resource nào tài khoản này được dùng.',
  enrollment_code_required: 'Tài khoản này không được tạo thiết bị. Nhờ School Admin vào Web (School → Edge devices → Change robot), chọn robot rồi dán mã đăng ký vào ô "Mã đăng ký" bên dưới.',
  enrollment_code_invalid: 'Mã đăng ký sai, đã dùng hoặc hết hạn. Nhờ School Admin tạo mã mới trên Web.',
  edge_identity_wrong_resource: 'Mã đăng ký này thuộc robot khác với robot bạn chọn. Chọn đúng robot hoặc nhờ School Admin tạo mã cho robot này. Cấu hình hiện tại không đổi.',
  edge_identity_wrong_school: 'Mã đăng ký này thuộc trường khác. Cấu hình hiện tại không đổi.',
  station_not_bound: 'Trạm này chưa được gắn robot.',
  current_sessions_open: 'Robot vẫn còn lệnh đã duyệt hoặc Lab Session đang mở. Chờ xong hoặc dừng chúng trước; không có gì bị hủy.',
  confirmation_required: 'Cần xác nhận trước khi thực hiện.',
};
// Recovery that depends on WHY a step failed, not only on which step it was.
const RECOVERY_BY_CODE = {
  device_permission_required: 'Nhờ School Admin của trường mở Web → School → Edge devices → Change robot cho trạm này: thiết bị cũ bị thay bằng mã đăng ký mới cho robot bạn muốn. Dán mã vào ô "Mã đăng ký" rồi bấm Thử lại.',
  enrollment_code_required: 'Dán mã đăng ký do School Admin tạo trên Web (Edge devices → Change robot) vào ô "Mã đăng ký" ở màn hình trước, rồi thử lại.',
  enrollment_code_invalid: 'Nhờ School Admin tạo mã mới trên Web, dán vào ô "Mã đăng ký" rồi thử lại.',
  edge_identity_wrong_resource: 'Chọn đúng robot của mã này, hoặc nhờ School Admin tạo mã cho robot bạn chọn. Không có gì đã bị đổi.',
};
const reasonText = (code) => CODES[code] || setupError(new Error(code));
// What the person sees: six steps. The school sign-in and the Resource lookup are one "Xác thực" step on screen.
const SHOWN_STEPS = [['Phát hiện phần cứng', ['hardware']], ['Kiểm tra runtime', ['runtime']], ['Xác thực', ['auth', 'resource']],
  ['Chuẩn bị Edge identity', ['identity']], ['Binding', ['binding']], ['Xác minh', ['verify']]];
const shownSteps = (steps) => SHOWN_STEPS.map(([label, ids]) => {
  const parts = ids.map((id) => steps.find((x) => x.id === id) || { id, state: 'pending', detail: '' });
  const bad = parts.find((x) => ['fail', 'blocked', 'warn'].includes(x.state));
  const state = bad ? bad.state : parts.every((x) => ['ok', 'skipped'].includes(x.state)) ? 'ok' : parts.some((x) => x.state !== 'pending') ? 'running' : 'pending';
  return { id: ids[0], label, state, detail: bad?.detail || '' };
});

const svg = (tag, attrs, ...kids) => { const el = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); el.append(...kids); return el; };
const checkMark = (size, cls = 'rw-check') => svg('svg', { viewBox: '0 0 24 24', width: size, height: size, class: cls, 'aria-hidden': 'true' },
  svg('circle', { cx: 12, cy: 12, r: 11, class: 'rw-check-bg' }), svg('path', { d: 'M7 12.5l3.2 3.2L17 9', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));

const RESOURCE_REASON = { resource_not_authorized: 'chưa được cấp cho trường', resource_not_available: 'không ở trạng thái sẵn sàng', resource_busy: 'đang bận' };

export function robotSetupView({ h, bridge, root, onClose }) {
  const api = bridge.setup;
  const s = { screen: 'form', email: '', password: '', account: null, resources: [], organizationId: '', robotId: '', run: null, outcome: null, confirm: { suspendOld: false, acknowledgeSessions: false },
    error: '', busy: false, open: true, diagnostics: null, diagOpen: false, manual: false, tech: false,
    station: null, stationLoading: false, code: '', codeMissing: false, enabling: false, physicalError: '', connecting: false, canManage: false, unbind: false, unbinding: false, resuming: false, notice: '' };
  const page = h('div', { class: 'setup-page rw-page' });
  root.replaceChildren(page);
  let timer = null;
  const stopPolling = () => { if (timer) { clearInterval(timer); timer = null; } };

  // Leaving the screen: after a successful setup the signed-in account becomes the Operator session, so nobody signs in twice.
  const close = async () => {
    if (!s.open) return;
    s.open = false; stopPolling();
    try { if (s.screen === 'success') await api.openDashboard?.(); else await api.logout(); } catch { /* the dashboard asks for a sign-in if there is no session */ }
    onClose();
  };
  const usable = () => s.resources.filter((r) => r.usable);
  const selected = () => s.resources.find((r) => r.robotId === s.robotId && r.organizationId === s.organizationId);
  const key = (r) => `${r.organizationId}:${r.robotId}`;

  async function loadDiagnostics() { try { s.diagnostics = await api.autoDiagnostics(); } catch (error) { s.diagnostics = { error: setupError(error) }; } render(); }

  /** Read only: what this station is bound to now and whether the server still accepts it. */
  async function loadStation() {
    s.stationLoading = true; render();
    try { s.station = await api.autoStation(); } catch (error) { s.station = { state: 'error', reason: setupError(error) }; }
    s.stationLoading = false; render();
  }
  const cleanError = (error) => reasonText(String(error?.message || error).replace(/^Error invoking remote method '[^']*': (Error: )?/, ''));
  async function ensureLogin() {
    if (s.account) return;
    const email = s.email.trim(), password = s.password;
    s.password = '';                                                // the password is never kept after it has been sent
    s.account = (await api.login({ email, password })).email;
    loadStation();
  }
  /** Unbind = suspend this station's Edge Device (reversible). Never a revoke; the owner of the robot, its profile, calibration and limits are not touched. */
  async function doUnbind() {
    if (s.busy) return;
    s.busy = true; s.unbinding = true; s.error = ''; s.notice = ''; render();
    try { await ensureLogin(); s.station = await api.autoUnbind({ confirmed: true }); s.unbind = false; s.notice = 'Done. Đã gỡ liên kết: Edge Device của trạm này đã tạm ngưng nên không nhận chương trình nữa. Chọn robot bên dưới để cấu hình lại, hoặc bấm "Tiếp tục dùng trạm này" để hoàn tác.'; }
    catch (error) { s.error = cleanError(error); s.account = (await api.status().then((x) => (x.account.signedIn ? x.account.email : null)).catch(() => null)); }
    s.busy = false; s.unbinding = false; render();
  }
  async function doResume() {
    if (s.busy) return;
    s.busy = true; s.resuming = true; s.error = ''; s.notice = ''; render();
    try { await ensureLogin(); s.station = await api.autoResume({ confirmed: true }); s.notice = 'Done. Trạm này đã dùng lại Edge Device cũ.'; }
    catch (error) { s.error = cleanError(error); s.account = (await api.status().then((x) => (x.account.signedIn ? x.account.email : null)).catch(() => null)); }
    s.busy = false; s.resuming = false; render();
  }

  /** A School Admin may register this station without a code; an Instructor needs one unless the station already has a valid binding for this robot. */
  const stationValid = () => s.station?.state === 'valid';
  const needsCode = () => !s.canManage && !s.code.trim() && !selected()?.registered && !(stationValid() && s.station.robotId === s.robotId && s.station.organizationId === s.organizationId);

  /** The single button: sign in when needed, pick the Resource when it is unambiguous, then run. */
  async function connect() {
    if (s.busy) return;
    s.busy = true; s.connecting = true; s.error = ''; render();
    try {
      await ensureLogin();
      const prepared = await api.autoPrepare();
      s.resources = prepared.resources; s.canManage = Boolean(prepared.account?.canManageDevices);
      const ok = usable();
      if (!ok.length) throw new Error('resource_not_usable');
      if (!selected() || !selected().usable) {
        const only = prepared.selected;
        if (only) { s.organizationId = only.organizationId; s.robotId = only.robotId; } else { s.organizationId = ''; s.robotId = ''; }
      }
      if (!selected()) { s.busy = false; s.connecting = false; render(); return; }          // several Resources: the person chooses, nothing is guessed
      if (!s.station || s.stationLoading) await loadStation();
      if (needsCode()) {                                               // signed in, but nothing is started without the code
        s.codeMissing = true; s.error = reasonText('enrollment_code_required'); s.busy = false; s.connecting = false; render();
        page.querySelector('[data-id="code"]')?.focus(); return;
      }
      await begin();
    } catch (error) { s.error = reasonText(String(error?.message || error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '')); s.account = (await api.status().then((x) => x.account.signedIn ? x.account.email : null).catch(() => null)); }
    s.busy = false; s.connecting = false; render();
  }

  async function begin() {
    s.outcome = null; s.notice = ''; s.codeMissing = false; s.physicalError = ''; s.confirm = s.confirm || { suspendOld: false, acknowledgeSessions: false };
    const enrollmentCode = s.code.trim();
    s.run = await api.autoStart({ organizationId: s.organizationId, robotId: s.robotId, ...s.confirm, ...(enrollmentCode ? { enrollmentCode } : {}) });
    s.screen = 'running'; render(); poll();
  }

  function poll() {
    stopPolling();
    timer = setInterval(async () => {
      try {
        s.run = await api.autoStatus();
        if (!s.run.running && s.run.outcome) {
          stopPolling(); s.outcome = s.run.outcome; if (['enrollment_code_required', 'enrollment_code_invalid', 'device_permission_required'].includes(s.outcome?.code)) s.needCode = true;
          s.screen = s.outcome.state === 'success' ? 'success' : s.outcome.state === 'needs_confirmation' ? 'confirm' : s.outcome.state === 'cancelled' ? 'form' : 'failed';
          if (s.outcome.state === 'cancelled') s.error = reasonText('cancelled');
          if (s.outcome.state === 'success') s.code = '';       // a one-time code is never kept
          if (s.diagOpen) await loadDiagnostics();
          s.station = null;
        }
      } catch (error) { stopPolling(); s.error = setupError(error); s.screen = 'form'; }
      render();
    }, 350);
  }

  const button = (label, onclick, { primary = false, danger = false, disabled = false, id } = {}) =>
    h('button', { type: 'button', class: primary ? 'primary' : danger ? 'danger-action' : 'ghost', onclick, disabled: disabled || s.busy, 'data-id': id }, label);

  /** Every mark (ring, spinner, check, cross) exists from the start; `data-state` only chooses which one is visible, so nothing is re-created. */
  function stepList(steps) {
    const items = shownSteps(steps).map((x) => {
      const label = h('span', { class: 'rw-label' }, x.label), detail = h('span', { class: 'rw-detail' });
      return h('li', { 'data-step': x.id }, h('span', { class: 'rw-mark', 'aria-hidden': 'true' }, h('i', { class: 'rw-ring' }), swirl(22), checkMark(20), h('b', { class: 'rw-cross' }, '!')), label, detail);
    });
    const list = h('ol', { class: 'rw-steps', 'data-id': 'steps' }, items);
    paintSteps(list, steps);
    return list;
  }
  function paintSteps(list, steps) {
    shownSteps(steps).forEach((x, i) => {
      const li = list.children[i], name = `rw-step rw-${x.state}`;
      if (li.className !== name) { li.className = name; li.setAttribute('data-state', x.state); }
      const text = x.detail ? reasonText(x.detail.replace(/^preflight_failed:.*/, 'preflight_failed')) : '';
      if (li.lastChild.textContent !== text) li.lastChild.textContent = text;
    });
  }

  const STATE_BADGE = { valid: ['ok', 'Hợp lệ'], invalid: ['bad', 'Không còn hợp lệ'], unverified: ['warn', 'Chưa xác minh (không liên lạc được máy chủ)'], not_bound: ['warn', 'Chưa gắn robot'], not_configured: ['warn', 'Chưa cấu hình'], error: ['warn', 'Không đọc được'] };
  /** What this station is bound to now (school, robot, Edge Device, server verdict) and the two actions that do not need a new robot: unbind and resume. */
  function stationCard() {
    const st = s.station, fact = (label, value, id) => h('div', { class: 'setup-fact' }, h('dt', {}, label), h('dd', { 'data-id': id }, value == null || value === '' ? '—' : String(value)));
    if (!st) return h('section', { class: 'rw-card', 'data-id': 'station-card' }, h('h3', {}, 'Trạm hiện tại'), h('p', { class: 'setup-hint', 'aria-live': 'polite' }, s.stationLoading ? 'Đang kiểm tra trạm…' : 'Chưa đọc.'));
    const badge = STATE_BADGE[st.state] || STATE_BADGE.error, bound = ['valid', 'unverified', 'invalid'].includes(st.state);
    const suspendable = bound && st.state !== 'invalid', resumable = st.state === 'invalid' && Boolean(st.robotId);
    const confirmBox = s.unbind ? h('div', { class: 'setup-note', 'data-id': 'unbind-confirm' },
      h('p', {}, h('strong', {}, 'Gỡ liên kết trạm này?')),
      h('ul', { class: 'rw-actions' },
        h('li', {}, 'Edge Device của trạm sẽ được TẠM NGƯNG (Suspend, hoàn tác được bằng "Tiếp tục dùng trạm này"). Không thu hồi, không xóa.'),
        h('li', {}, 'Trạm không nhận chương trình cho robot này nữa. Lệnh đang chờ hoặc Lab Session đang mở sẽ chặn thao tác này; không có gì bị hủy.'),
        h('li', {}, 'Không đổi quyền sở hữu robot, calibration, giới hạn khớp, hồ sơ robot hay Edge Simulation của máy này.'),
        h('li', {}, 'Cần tài khoản School Admin của trường đang gắn với trạm.')),
      h('div', { class: 'setup-row' }, button(s.unbinding ? 'Đang gỡ liên kết…' : 'Xác nhận gỡ liên kết', doUnbind, { danger: true, id: 'unbind-confirm-go', disabled: s.busy || (!s.account && (!s.email.trim() || !s.password)) }),
        button('Hủy', () => { s.unbind = false; render(); }, { id: 'unbind-cancel' }))) : '';
    return h('section', { class: 'rw-card', 'data-id': 'station-card' },
      h('h3', {}, 'Trạm hiện tại'),
      h('dl', { class: 'setup-facts' },
        fact('Trường', st.schoolName || (st.organizationId ? 'Trường đang ghim (chưa đọc được tên)' : null), 'st-school'),
        fact('Robot', st.robotName ? `${st.robotName} · ${st.robotSerial || '—'}` : (st.robotId ? 'Robot đang ghim (chưa đọc được tên)' : null), 'st-robot'),
        fact('SO-101 Follower', st.follower ? `${st.follower.serial || 'chưa cấu hình'} · ${st.follower.present ? 'đang cắm' : 'KHÔNG thấy'}` : null, 'st-follower'),
        fact('Edge Device', st.edgeDevice || (st.deviceShort ? `…${st.deviceShort}` : null), 'st-device'),
        h('div', { class: 'setup-fact' }, h('dt', {}, 'Binding'), h('dd', { 'data-id': 'st-binding', class: `rw-badge rw-badge-${badge[0]}` }, badge[1]))),
      st.state === 'invalid' ? h('div', { class: 'setup-alert', role: 'alert', 'data-id': 'st-invalid' }, 'Máy chủ không còn chấp nhận Edge Device của trạm này (đã tạm ngưng, đổi robot hoặc thay thế trên Web). Chọn robot bên dưới rồi bấm Kết nối để cấu hình lại; hoặc "Tiếp tục dùng trạm này" nếu thiết bị chỉ bị tạm ngưng.') : '',
      s.notice ? h('div', { class: 'setup-note', role: 'status', 'data-id': 'st-notice' }, s.notice) : '',
      confirmBox,
      h('div', { class: 'setup-row' },
        button(s.stationLoading ? 'Đang kiểm tra…' : 'Kiểm tra lại', loadStation, { id: 'station-refresh', disabled: s.stationLoading }),
        suspendable && !s.unbind ? button('Gỡ liên kết trạm này', () => { s.unbind = true; s.error = ''; s.notice = ''; render(); }, { danger: true, id: 'unbind' }) : '',
        resumable ? button(s.resuming ? 'Đang khôi phục…' : 'Tiếp tục dùng trạm này', doResume, { id: 'resume', disabled: s.busy || (!s.account && (!s.email.trim() || !s.password)) }) : ''),
      h('p', { class: 'setup-hint' }, 'Đổi robot hoặc trường chỉ đổi CẤU HÌNH của máy này. Quyền sở hữu robot thuộc trường và không thay đổi ở đây (backend không cho chuyển sở hữu).'));
  }

  const field = (label, input, hint) => h('label', { class: 'rw-field' }, h('span', { class: 'rw-field-label' }, label), input, hint ? h('span', { class: 'setup-hint' }, hint) : '');

  function formScreen() {
    const email = h('input', { type: 'email', autocomplete: 'username', 'data-id': 'email', value: s.email });
    const password = h('input', { type: 'password', autocomplete: 'current-password', 'data-id': 'password' });
    password.value = s.password;
    const code = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', 'data-id': 'code', class: s.codeMissing ? 'rw-invalid' : '', value: s.code });
    const ready = () => !s.busy && (s.account || (s.email.trim() && s.password));
    const sync = () => { for (const name of ['connect', 'unbind-confirm-go', 'resume']) { const b = page.querySelector(`[data-id="${name}"]`); if (b) b.disabled = !ready(); } };
    email.addEventListener('input', () => { s.email = email.value; sync(); });
    password.addEventListener('input', () => { s.password = password.value; sync(); });
    code.addEventListener('input', () => { s.code = code.value; });
    for (const input of [email, password, code]) input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && ready()) connect(); });
    const several = s.account && usable().length > 1;
    const picker = several ? (() => {
      const select = h('select', { 'data-id': 'resource' },
        h('option', { value: '' }, 'Chọn robot…'),
        s.resources.map((r) => h('option', { value: key(r), disabled: !r.usable, selected: `${s.organizationId}:${s.robotId}` === key(r) },
          `${r.name} · ${r.serialNo || '—'}${r.schoolName ? ` · ${r.schoolName}` : ''}${r.usable ? '' : ` (${RESOURCE_REASON[r.reason] || r.reason})`}`)));
      select.addEventListener('change', () => { const r = s.resources.find((x) => key(x) === select.value); s.organizationId = r?.organizationId || ''; s.robotId = r?.robotId || ''; render(); });
      return field('Robot', select);
    })() : '';
    const status = stationValid() ? h('p', { class: 'rw-status', 'data-id': 'station-valid' }, checkMark(18), `Trạm đã có Binding hợp lệ${s.station.robotName ? ` · ${s.station.robotName}` : ''}`) : '';
    return h('section', { class: 'rw-card' },
      h('div', { class: 'rw-head' }, h('h2', {}, 'Cấu hình trạm'), h('p', { class: 'setup-hint' }, 'Đăng nhập, nhập mã đăng ký rồi bấm Thiết lập.')),
      status,
      s.account ? h('p', { class: 'rw-account', 'data-id': 'account' }, `Đã đăng nhập: ${s.account} `,
          h('button', { type: 'button', class: 'link-btn', 'data-id': 'switch-account', disabled: s.busy, onclick: async () => { await api.logout().catch(() => {}); Object.assign(s, { account: null, resources: [], organizationId: '', robotId: '', error: '' }); render(); } }, 'Đổi tài khoản'))
        : h('div', { class: 'rw-fields' }, field('Email Instructor', email), field('Mật khẩu', password)),
      field('Mã đăng ký từ School Admin', code, stationValid() ? 'Không cần mã: trạm đã có Binding hợp lệ.' : 'Bắt buộc với Instructor khi thiết lập mới. Web: School → Edge devices → Change robot.'),
      picker,
      s.error ? h('div', { class: 'setup-alert', role: 'alert', 'data-id': 'error' }, s.error) : '',
      h('button', { type: 'button', class: 'primary rw-submit', 'data-id': 'connect', onclick: connect, disabled: !ready() || (several && !selected()) }, s.busy ? swirl(18) : '', 'Thiết lập'),
      h('p', { class: 'setup-hint rw-center' }, 'Mật khẩu không được lưu. Thiết lập không làm robot chuyển động.'));
  }

  /** Built once per run; every progress update only patches text and states, so the spinner keeps turning. */
  let running = null;
  function paintRunning() {
    const steps = shownSteps(s.run?.steps || []), done = steps.filter((x) => x.state === 'ok').length, current = steps.find((x) => x.state === 'running');
    const set = (el, text) => { if (el.textContent !== text) el.textContent = text; };
    set(running.title, current ? current.label : done === steps.length ? 'Đang hoàn tất…' : 'Đang cấu hình…');
    set(running.count, `Hoàn tất ${done}/${steps.length} bước`);
    paintSteps(running.list, s.run.steps);
    running.cancel.disabled = !s.run.cancellable;
    set(running.note, s.error || ''); running.note.hidden = !s.error;
  }
  function runningScreen() {
    running = { title: h('h2', {}), count: h('p', { class: 'setup-hint', 'aria-live': 'polite' }), list: stepList(s.run.steps), note: h('div', { class: 'setup-note' }),
      cancel: h('button', { type: 'button', class: 'ghost', 'data-id': 'cancel', onclick: async () => { const r = await api.autoCancel(); if (!r.cancelled) s.error = r.reason === 'applying' ? 'Đang ghi cấu hình: bước này tự hoàn tất hoặc tự khôi phục, không hủy giữa chừng.' : ''; render(); } }, 'Hủy') };
    running.node = h('section', { class: 'rw-card', 'data-screen': 'running' },
      h('div', { class: 'rw-head rw-center' }, h('div', { class: 'rw-loader', role: 'status', 'aria-label': 'Đang xử lý' }, swirl(72)), running.title, running.count),
      running.list, h('div', { class: 'setup-row rw-actions-row' }, running.cancel), running.note);
    paintRunning();
    return running.node;
  }

  /** Same call and same main-process checks as before (serial present, commissioning record, calibration, station idle); the click is the decision. */
  async function enablePhysical() {
    const m = s.outcome.summary;
    if (s.enabling) return;
    s.enabling = true; s.physicalError = ''; render();
    try { await api.enablePhysical({ confirmSerial: m.serial, confirmed: true }); m.physicalEnabled = true; }
    catch (error) {
      const code = String(error?.message || error);
      if (code.includes('physical_already_enabled')) m.physicalEnabled = true; else s.physicalError = cleanError(error);
    }
    s.enabling = false; render();
  }

  function successScreen() {
    const m = s.outcome.summary, fact = (label, value, id, good) => h('div', { class: 'rw-row' }, h('dt', {}, label), h('dd', { 'data-id': id, class: good ? 'rw-good' : '' }, good ? checkMark(16) : '', value));
    return h('section', { class: 'rw-card rw-success', 'data-screen': 'success' },
      h('div', { class: 'rw-head rw-center' }, checkMark(76, 'rw-check rw-check-hero'), h('h2', { 'data-id': 'result-title' }, 'Robot Connected'),
        h('p', { class: 'setup-hint' }, s.outcome.reused ? 'Dùng lại Edge identity đã đăng ký cho robot này.' : 'Đã cấu hình và xác minh.')),
      h('dl', { class: 'rw-rows' }, fact('Trường', m.schoolName || m.organizationId, 'organization'), fact('Robot', `${m.robotName} · ${m.robotSerial || '—'}`, 'resource'),
        fact('Edge', m.edgeStatus, 'edge', true), fact('Binding', 'Verified', 'configuration', true),
        h('div', { class: 'rw-row' }, h('dt', {}, 'Chạy robot thật'), h('dd', { 'data-id': 'physical', class: m.physicalEnabled ? 'rw-good' : 'rw-off' }, m.physicalEnabled ? 'BẬT' : 'TẮT'))),
      m.physicalEnabled ? '' : h('button', { type: 'button', class: 'danger-action rw-submit', 'data-id': 'enable-physical', disabled: s.enabling, onclick: enablePhysical }, 'Bật chạy robot thật'),
      s.physicalError ? h('div', { class: 'setup-alert', role: 'alert', 'data-id': 'physical-error' }, s.physicalError) : '',
      h('button', { type: 'button', class: 'primary rw-submit', 'data-id': 'open-dashboard', onclick: close }, 'Mở Operator Dashboard'));
  }

  function failedScreen() {
    const o = s.outcome, step = s.run?.steps.find((x) => x.id === o.step);
    return h('section', { class: 'rw-card rw-failed', 'data-screen': 'failed' },
      h('div', { class: 'rw-head' }, h('div', {}, h('h2', { 'data-id': 'result-title' }, 'Chưa kết nối được'), h('p', { class: 'setup-alert', role: 'alert', 'data-id': 'failure' }, reasonText(o.code.startsWith('preflight_failed') ? 'preflight_failed' : o.code)))),
      stepList(s.run.steps),
      h('dl', { class: 'setup-facts' }, h('div', { class: 'setup-fact' }, h('dt', {}, 'Bước lỗi'), h('dd', { 'data-id': 'failed-step' }, step?.label || o.step)),
        h('div', { class: 'setup-fact' }, h('dt', {}, 'Cách khắc phục'), h('dd', { 'data-id': 'recovery' }, RECOVERY_BY_CODE[o.code] || STEP_HELP[o.step] || 'Thử lại.'))),
      o.code.startsWith('preflight_failed:') ? h('p', { class: 'setup-hint' }, setupError(new Error(o.code))) : '',
      h('p', { class: 'setup-hint' }, 'Cấu hình trước đó được giữ nguyên hoặc đã được khôi phục tự động.'),
      h('div', { class: 'setup-row' }, button('Retry', () => { s.error = ''; s.confirm = { suspendOld: false, acknowledgeSessions: false }; s.busy = true; render(); begin().catch((e) => { s.error = cleanError(e); s.screen = 'form'; }).finally(() => { s.busy = false; render(); }); }, { primary: true, id: 'retry' }),
        button('Quay lại', () => { s.screen = 'form'; s.error = ''; render(); }, { id: 'back' })));
  }

  function confirmScreen() {
    const actions = s.outcome.actions || [];
    return h('section', { class: 'rw-card', 'data-screen': 'confirm' },
      h('div', { class: 'rw-head' }, h('div', {}, h('h2', {}, 'Cần bạn xác nhận'), h('p', { class: 'setup-hint' }, 'Để chuyển station sang Robot Resource mới, các việc sau phải được xác nhận rõ ràng. Không có gì được làm thay bạn.'))),
      h('ul', { class: 'rw-actions' },
        actions.includes('suspend_old_device') ? h('li', {}, 'Tạm ngưng (Suspend, không Revoke, có thể Resume) Edge Device mà station đang dùng cho Resource cũ.') : '',
        actions.includes('acknowledge_sessions') ? h('li', {}, 'Xác nhận rằng không còn session hoặc lệnh nào của Resource cũ (hệ thống không tự kiểm được).') : ''),
      h('div', { class: 'setup-row' }, button('Xác nhận và tiếp tục', () => { s.confirm = { suspendOld: actions.includes('suspend_old_device'), acknowledgeSessions: actions.includes('acknowledge_sessions') };
        begin().catch((e) => { s.error = setupError(e); s.screen = 'form'; render(); }); }, { primary: true, id: 'confirm' }),
      button('Hủy', () => { s.screen = 'form'; render(); }, { id: 'confirm-cancel' })));
  }

  function diagnostics() {
    const d = s.diagnostics, row = (label, value, id) => h('div', { class: 'setup-fact' }, h('dt', {}, label), h('dd', { 'data-id': id }, value == null || value === '' ? '—' : String(value)));
    const details = h('details', { class: 'rw-diag', 'data-id': 'diagnostics', open: s.diagOpen });
    details.addEventListener('toggle', () => { const was = s.diagOpen; s.diagOpen = details.open; if (details.open && !was) loadDiagnostics(); });
    details.append(h('summary', {}, 'Thông tin cấu hình (chỉ đọc)'));
    if (!d) details.append(h('p', { class: 'setup-hint' }, 'Mở để đọc cấu hình hiện tại.'));
    else if (d.error) details.append(h('p', { class: 'setup-alert' }, d.error));
    else details.append(h('dl', { class: 'setup-facts' }, row('USB serial', `${d.usbSerial.expected || 'chưa cấu hình'} · ${d.usbSerial.present ? 'đang cắm' : 'KHÔNG thấy'}`, 'd-usb'), row('Edge Device ID', d.edgeDeviceId, 'd-device'),
      row('Organization ID', d.organizationId, 'd-org'), row('Robot Resource ID', d.robotId, 'd-robot'), row('Station binding', d.binding, 'd-binding'), row('Runtime path', d.runtimePath, 'd-runtime'),
      row('API endpoint', d.apiEndpoint, 'd-api'), row('Calibration', d.calibration, 'd-calibration'), row('Xác minh STOP', d.stop === 'PASS' ? 'Đã quan sát' : 'Chưa xác minh', 'd-stop'),
      row('Chạy robot thật', d.physicalExecution === 'enabled' ? 'Đã bật' : 'TẮT', 'd-physical')));
    return details;
  }

  function render() {
    if (!s.open) return;
    if (s.manual) return;
    // Updates while something is loading must not rebuild the page: that would restart the spinner.
    if (s.screen === 'running' && running?.node.isConnected) return paintRunning();
    if (s.screen === 'form' && s.connecting && page.querySelector('[data-id="connect"] .rw-swirl')) return;
    const top = h('header', { class: 'op-head' }, h('div', {}, h('h1', {}, 'Thiết lập robot'), h('p', { class: 'view-subline' }, 'Gắn SO-101 của máy này với robot của trường.')),
      button('Đóng', close, { id: 'close', disabled: s.screen === 'running' }));
    const body = { form: formScreen, running: runningScreen, success: successScreen, failed: failedScreen, confirm: confirmScreen }[s.screen]();
    // The station card (status, unbind, resume) is technician material; it comes to the front only when the station needs attention.
    const attention = s.screen === 'form' && (s.station?.state === 'invalid' || s.unbind || s.unbinding || s.resuming || Boolean(s.notice));
    const tech = ['form', 'success'].includes(s.screen) ? h('div', { class: 'rw-tech' },
      h('button', { type: 'button', class: 'link-btn', 'data-id': 'tech-toggle', onclick: () => { s.tech = !s.tech; if (s.tech) { s.diagOpen = true; loadDiagnostics(); } else render(); } }, s.tech ? 'Ẩn mục kỹ thuật viên' : 'Dành cho kỹ thuật viên'),
      s.tech ? h('div', { class: 'rw-tech-body' }, s.screen === 'form' && !attention ? stationCard() : '', diagnostics(),
        h('p', { class: 'setup-hint' }, 'Cần khôi phục cấu hình cũ hoặc bật chạy thật? ',
          h('button', { type: 'button', class: 'link-btn', 'data-id': 'manual', onclick: () => { s.manual = true; stopPolling(); robotSetupManualView({ h, bridge, root, onClose }); } }, 'Cấu hình thủ công'))) : '') : '';
    page.replaceChildren(top, body, attention ? stationCard() : '', tech);
  }

  render();
  api.autoStatus().then((run) => { if (run.running) { s.run = run; s.screen = 'running'; render(); poll(); } }).catch(() => {});
  Promise.resolve(api.resumeSession?.()).catch(() => {}).then(() => api.status()).then((x) => { if (x.account.signedIn) { s.account = x.account.email; } if (!x.configured) { s.error = reasonText('station_not_configured'); } render(); loadStation(); }).catch(() => {});
}
