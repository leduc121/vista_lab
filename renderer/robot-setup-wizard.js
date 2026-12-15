// Robot Setup, one click. Display and the setup:* calls only: the whole configuration (hardware, school, Resource, Edge identity, binding, verification) is run and
// checked by the main process (robot-setup-auto.js) with the existing Robot Setup contracts. Nothing here opens the robot, moves it or keeps the password.
import { robotSetupManualView, setupError } from './robot-setup.js';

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
const RESOURCE_REASON = { resource_not_authorized: 'chưa được cấp cho trường', resource_not_available: 'không ở trạng thái sẵn sàng', resource_busy: 'đang bận' };

const ARM = `<svg class="rw-arm" viewBox="0 0 240 200" role="img" aria-label="SO-101 robot arm" xmlns="http://www.w3.org/2000/svg">
  <ellipse cx="120" cy="184" rx="78" ry="9" fill="#0c1011" stroke="#2a3738"/>
  <rect x="86" y="164" width="68" height="20" rx="6" fill="#1b2324" stroke="#435153"/>
  <g class="rw-j1"><rect x="108" y="130" width="24" height="36" rx="6" fill="#202a2b" stroke="#62b7a6" stroke-width="2"/>
    <g class="rw-j2" style="transform-origin:120px 134px"><rect x="112" y="68" width="16" height="68" rx="7" fill="#1b2324" stroke="#62b7a6" stroke-width="2"/>
      <circle cx="120" cy="134" r="9" fill="#13191a" stroke="#62b7a6" stroke-width="2"/>
      <g class="rw-j3" style="transform-origin:120px 70px"><rect x="113" y="20" width="14" height="56" rx="6" fill="#202a2b" stroke="#62b7a6" stroke-width="2" transform="rotate(-24 120 70)"/>
        <circle cx="120" cy="70" r="8" fill="#13191a" stroke="#62b7a6" stroke-width="2"/>
        <g class="rw-grip" style="transform-origin:96px 22px"><path d="M88 22 l-14 -12 M104 22 l14 -12" stroke="#f1b75b" stroke-width="4" stroke-linecap="round" fill="none"/><circle cx="96" cy="26" r="6" fill="#13191a" stroke="#62b7a6" stroke-width="2"/></g>
      </g></g></g>
</svg>`;

export function robotSetupView({ h, bridge, root, onClose }) {
  const api = bridge.setup;
  const s = { screen: 'form', email: '', password: '', account: null, resources: [], organizationId: '', robotId: '', run: null, outcome: null, confirm: { suspendOld: false, acknowledgeSessions: false },
    error: '', busy: false, open: true, diagnostics: null, diagOpen: false, manual: false,
    station: null, stationLoading: false, code: '', unbind: false, unbinding: false, resuming: false, notice: '' };
  const page = h('div', { class: 'setup-page rw-page' });
  root.replaceChildren(page);
  let timer = null;
  const stopPolling = () => { if (timer) { clearInterval(timer); timer = null; } };

  const close = () => { s.open = false; stopPolling(); api.logout().catch(() => {}); onClose(); };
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

  /** The single button: sign in when needed, pick the Resource when it is unambiguous, then run. */
  async function connect() {
    if (s.busy) return;
    s.busy = true; s.error = ''; render();
    try {
      await ensureLogin();
      const prepared = await api.autoPrepare();
      s.resources = prepared.resources;
      const ok = usable();
      if (!ok.length) throw new Error('resource_not_usable');
      if (!selected() || !selected().usable) {
        const only = prepared.selected;
        if (only) { s.organizationId = only.organizationId; s.robotId = only.robotId; } else { s.organizationId = ''; s.robotId = ''; }
      }
      if (!selected()) { s.busy = false; render(); return; }          // several Resources: the person chooses, nothing is guessed
      await begin();
    } catch (error) { s.error = reasonText(String(error?.message || error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '')); s.account = (await api.status().then((x) => x.account.signedIn ? x.account.email : null).catch(() => null)); }
    s.busy = false; render();
  }

  async function begin() {
    s.outcome = null; s.notice = ''; s.confirm = s.confirm || { suspendOld: false, acknowledgeSessions: false };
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
          stopPolling(); s.outcome = s.run.outcome;
          s.screen = s.outcome.state === 'success' ? 'success' : s.outcome.state === 'needs_confirmation' ? 'confirm' : s.outcome.state === 'cancelled' ? 'form' : 'failed';
          if (s.outcome.state === 'cancelled') s.error = reasonText('cancelled');
          if (s.screen === 'success') api.logout().catch(() => {});      // the setup account is only needed for configuration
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

  function arm(state) { const box = h('div', { class: `rw-stage rw-${state}` }); box.innerHTML = ARM; return box; }

  function stepList(steps) {
    const ICON = { pending: '○', running: '◐', ok: '✓', skipped: '✓', warn: '!', fail: '✕', blocked: '!' };
    return h('ol', { class: 'rw-steps', 'data-id': 'steps' }, steps.map((x) => h('li', { class: `rw-step rw-${x.state}`, 'data-step': x.id, 'data-state': x.state },
      h('span', { class: 'rw-mark', 'aria-hidden': 'true' }, ICON[x.state] || '○'), h('span', { class: 'rw-label' }, x.label),
      x.detail && x.state !== 'pending' ? h('span', { class: 'rw-detail' }, ['fail', 'blocked', 'warn'].includes(x.state) ? reasonText(x.detail.replace(/^preflight_failed:.*/, 'preflight_failed')) : x.detail) : '')));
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

  function formScreen() {
    const email = h('input', { type: 'email', placeholder: 'Email Instructor hoặc School Admin', autocomplete: 'username', 'data-id': 'email', value: s.email, disabled: Boolean(s.account) });
    const password = h('input', { type: 'password', placeholder: 'Mật khẩu', autocomplete: 'current-password', 'data-id': 'password', disabled: Boolean(s.account) });
    const sync = () => { for (const name of ['connect', 'unbind-confirm-go', 'resume']) { const b = page.querySelector(`[data-id="${name}"]`); if (b) b.disabled = s.busy || (!s.account && (!s.email.trim() || !s.password)); } };
    email.addEventListener('input', () => { s.email = email.value; sync(); });
    password.addEventListener('input', () => { s.password = password.value; sync(); });
    password.addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
    const code = h('input', { type: 'text', placeholder: 'Dán mã đăng ký (vd. vd_…)', autocomplete: 'off', spellcheck: 'false', 'data-id': 'code', 'aria-label': 'Mã đăng ký', value: s.code });
    code.addEventListener('input', () => { s.code = code.value; });
    const codeBox = h('details', { class: 'rw-code', open: Boolean(s.code) }, h('summary', {}, 'Có mã đăng ký từ School Admin? (không bắt buộc)'),
      h('p', { class: 'setup-hint' }, 'School Admin tạo mã trên Web: School → Edge devices → Change robot. Dùng khi tài khoản của bạn không được tự tạo thiết bị. Mã chỉ dùng một lần và không được lưu.'), code);
    const several = s.account && usable().length > 1;
    const picker = several ? (() => {
      const select = h('select', { 'data-id': 'resource', 'aria-label': 'Robot Resource' },
        h('option', { value: '' }, 'Chọn Robot Resource…'),
        s.resources.map((r) => h('option', { value: key(r), disabled: !r.usable, selected: `${s.organizationId}:${s.robotId}` === key(r) },
          `${r.name} · ${r.serialNo || '—'}${r.schoolName ? ` · ${r.schoolName}` : ''}${r.usable ? '' : ` (${RESOURCE_REASON[r.reason] || r.reason})`}`)));
      select.addEventListener('change', () => { const r = s.resources.find((x) => key(x) === select.value); s.organizationId = r?.organizationId || ''; s.robotId = r?.robotId || ''; render(); });
      return h('label', { class: 'setup-field' }, h('span', {}, 'Robot Resource'), select);
    })() : '';
    return h('section', { class: 'rw-card' },
      h('div', { class: 'rw-hero' }, arm('idle'), h('div', {}, h('h2', {}, 'Kết nối SO-101 Follower / đổi robot của trạm'), h('p', { class: 'setup-hint' }, 'Nhập tài khoản, chọn robot (nếu có nhiều), rồi bấm nút. Phần còn lại tự động: phần cứng, trường, Resource, Edge identity, preflight, cấu hình và xác minh.'))),
      s.account ? h('p', { class: 'rw-account', 'data-id': 'account' }, `Đã đăng nhập: ${s.account}`) : h('div', { class: 'rw-fields' }, email, password), picker, codeBox,
      s.error ? h('div', { class: 'setup-alert', role: 'alert', 'data-id': 'error' }, s.error) : '',
      h('div', { class: 'setup-row' }, button('Connect & Configure Robot', connect, { primary: true, id: 'connect', disabled: (!s.account && (!s.email.trim() || !s.password)) || (several && !selected()) }),
        s.account ? button('Đổi tài khoản', async () => { await api.logout().catch(() => {}); Object.assign(s, { account: null, resources: [], organizationId: '', robotId: '', error: '' }); render(); }, { id: 'switch-account' }) : ''),
      h('p', { class: 'setup-hint' }, 'Mật khẩu chỉ dùng để đăng nhập một lần, không được lưu. Màn hình này không mở cổng motor và không gửi lệnh chuyển động.'));
  }

  function runningScreen() {
    const done = s.run?.steps.filter((x) => ['ok', 'skipped'].includes(x.state)).length || 0, current = s.run?.steps.find((x) => x.state === 'running');
    return h('section', { class: 'rw-card', 'data-screen': 'running' },
      h('div', { class: 'rw-hero' }, arm('busy'), h('div', {}, h('h2', {}, current ? current.label : 'Đang cấu hình…'), h('p', { class: 'setup-hint', 'aria-live': 'polite' }, `Hoàn tất ${done}/${s.run?.steps.length || 7} bước`))),
      stepList(s.run.steps),
      h('div', { class: 'setup-row' }, button('Hủy', async () => { const r = await api.autoCancel(); if (!r.cancelled) s.error = r.reason === 'applying' ? 'Đang ghi cấu hình: bước này tự hoàn tất hoặc tự khôi phục, không hủy giữa chừng.' : ''; render(); }, { id: 'cancel', disabled: !s.run.cancellable })),
      s.error ? h('div', { class: 'setup-note' }, s.error) : '');
  }

  function successScreen() {
    const m = s.outcome.summary, fact = (label, value, id) => h('div', { class: 'setup-fact' }, h('dt', {}, label), h('dd', { 'data-id': id }, value));
    return h('section', { class: 'rw-card rw-success', 'data-screen': 'success' },
      h('div', { class: 'rw-hero' }, arm('done'), h('div', {}, h('h2', { 'data-id': 'result-title' }, 'ROBOT CONNECTED'), h('p', { class: 'setup-hint' }, s.outcome.reused ? 'Done. Dùng lại Edge identity đã đăng ký cho Resource này.' : 'Done. Đã cấu hình và xác minh.'))),
      h('dl', { class: 'setup-facts' }, fact('Robot', m.model, 'model'), fact('Organization', m.schoolName || m.organizationId, 'organization'), fact('Robot Resource', `${m.robotName} · ${m.robotSerial || '—'}`, 'resource'),
        fact('Station', m.stationStatus, 'station'), fact('Edge', m.edgeStatus, 'edge'), fact('Configuration', m.configuration, 'configuration')),
      h('p', { class: 'setup-hint' }, 'Chạy robot thật vẫn TẮT cho tới khi chủ sở hữu bật riêng và STOP được kiểm tra.'),
      h('div', { class: 'setup-row' }, button('Open Operator Dashboard', close, { primary: true, id: 'open-dashboard' }),
        button('View Diagnostics', () => { s.diagOpen = true; loadDiagnostics(); setTimeout(() => page.querySelector('.rw-diag')?.scrollIntoView({ block: 'nearest' }), 0); }, { id: 'view-diagnostics' })));
  }

  function failedScreen() {
    const o = s.outcome, step = s.run?.steps.find((x) => x.id === o.step);
    return h('section', { class: 'rw-card rw-failed', 'data-screen': 'failed' },
      h('div', { class: 'rw-hero' }, arm('fail'), h('div', {}, h('h2', { 'data-id': 'result-title' }, 'Chưa kết nối được'), h('p', { class: 'setup-alert', role: 'alert', 'data-id': 'failure' }, reasonText(o.code.startsWith('preflight_failed') ? 'preflight_failed' : o.code)))),
      stepList(s.run.steps),
      h('dl', { class: 'setup-facts' }, h('div', { class: 'setup-fact' }, h('dt', {}, 'Bước lỗi'), h('dd', { 'data-id': 'failed-step' }, step?.label || o.step)),
        h('div', { class: 'setup-fact' }, h('dt', {}, 'Cách khắc phục'), h('dd', { 'data-id': 'recovery' }, RECOVERY_BY_CODE[o.code] || STEP_HELP[o.step] || 'Thử lại.'))),
      o.code.startsWith('preflight_failed:') ? h('p', { class: 'setup-hint' }, setupError(new Error(o.code))) : '',
      h('p', { class: 'setup-hint' }, 'Cấu hình trước đó được giữ nguyên hoặc đã được khôi phục tự động.'),
      h('div', { class: 'setup-row' }, button('Retry', () => { s.error = ''; s.confirm = { suspendOld: false, acknowledgeSessions: false }; begin().catch((e) => { s.error = setupError(e); s.screen = 'form'; render(); }); }, { primary: true, id: 'retry' }),
        button('Quay lại', () => { s.screen = 'form'; s.error = ''; render(); }, { id: 'back' })));
  }

  function confirmScreen() {
    const actions = s.outcome.actions || [];
    return h('section', { class: 'rw-card', 'data-screen': 'confirm' },
      h('div', { class: 'rw-hero' }, arm('wait'), h('div', {}, h('h2', {}, 'Cần bạn xác nhận'), h('p', { class: 'setup-hint' }, 'Để chuyển station sang Robot Resource mới, các việc sau phải được xác nhận rõ ràng. Không có gì được làm thay bạn.'))),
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
    details.append(h('summary', {}, 'Advanced Diagnostics (chỉ đọc)'));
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
    const top = h('header', { class: 'op-head' }, h('div', {}, h('h1', {}, 'Thiết lập robot'), h('p', { class: 'view-subline' }, 'Một lần bấm để gắn SO-101 của máy này với Robot Resource của trường.')),
      button('Đóng', close, { id: 'close', disabled: s.screen === 'running' }));
    const body = { form: formScreen, running: runningScreen, success: successScreen, failed: failedScreen, confirm: confirmScreen }[s.screen]();
    const station = s.screen === 'form' ? stationCard() : '';
    const manual = h('p', { class: 'setup-hint' }, 'Cần khôi phục cấu hình cũ hoặc bật chạy thật? ',
      h('button', { type: 'button', class: 'link-btn', 'data-id': 'manual', disabled: s.screen === 'running', onclick: () => { s.manual = true; stopPolling(); robotSetupManualView({ h, bridge, root, onClose }); } }, 'Cấu hình thủ công (nâng cao)'));
    page.replaceChildren(top, station, body, diagnostics(), manual);
  }

  render();
  api.autoStatus().then((run) => { if (run.running) { s.run = run; s.screen = 'running'; render(); poll(); } }).catch(() => {});
  api.status().then((x) => { if (x.account.signedIn) { s.account = x.account.email; } if (!x.configured) { s.error = reasonText('station_not_configured'); } render(); loadStation(); }).catch(() => {});
}
