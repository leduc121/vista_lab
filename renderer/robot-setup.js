// Robot Setup / Thiết lập robot. Display and the setup:* calls only: every rule (permission, serial, calibration, sessions, rollback) is enforced in the
// main process. Nothing here opens the robot or starts a motion.

const REASONS = {
  setup_login_denied: 'Email hoặc mật khẩu không đúng.',
  setup_access_denied: 'Tài khoản không có quyền robot.control với vai trò instructor hoặc school_admin ở trường nào.',
  setup_auth_not_configured: 'Desktop chưa cấu hình Supabase (environment.json).',
  setup_sign_in_required: 'Cần đăng nhập Setup bằng tài khoản có quyền ở trường liên quan.',
  setup_session_expired: 'Phiên Setup đã hết hạn. Đăng nhập lại.',
  server_unreachable: 'Không liên lạc được máy chủ. Kiểm tra mạng rồi thử lại.',
  school_not_authorized: 'Tài khoản không được phép cấu hình trường này.',
  resource_not_authorized: 'Resource không được cấp cho trường này.',
  enrollment_code_required: 'Tài khoản không được đăng ký thiết bị. Nhờ School Admin vào Web (School → Edge devices), chọn đúng robot, tạo mã rồi dán vào Cấu hình thủ công ở đây.',
  edge_identity_not_bound_to_resource: 'Thiết bị Edge này chưa gắn robot. Nhờ School Admin tạo mã mới trên Web (School → Edge devices) và nhớ chọn robot.',
  enrollment_code_invalid: 'Mã đăng ký sai, đã dùng hoặc hết hạn.',
  edge_identity_wrong_school: 'Mã này thuộc trường khác. Nhờ School Admin của trường đó Suspend thiết bị vừa được kích hoạt.',
  edge_identity_wrong_resource: 'Edge Device này được ghim cho Resource khác.',
  edge_identity_rejected: 'Máy chủ từ chối Edge identity.',
  edge_identity_invalid: 'Edge identity không hợp lệ.',
  edge_identity_missing: 'Không tìm thấy file Edge identity.',
  station_busy: 'Station đang bận (chương trình, teleoperation, calibration hoặc robot đang kết nối). Dừng hẳn rồi thử lại.',
  confirmation_required: 'Cần tích ô xác nhận.',
  serial_confirmation_mismatch: 'Serial nhập vào không khớp Follower của cấu hình.',
  follower_not_detected: 'Không thấy Follower trên USB.',
  device_permission_required: 'Tài khoản không có quyền quản lý Edge Device của trường hiện tại.',
  new_device_still_active: 'Edge Device đang dùng vẫn active. Tạm ngưng (Suspend) nó trước.',
  new_device_unverified: 'Không kiểm được Edge Device đang dùng (mất mạng). Tích ô xác nhận khôi phục khi không kiểm được.',
  commissioning_changed: 'File commissioning đã đổi so với bản sao lưu. Không khôi phục tự động.',
  commissioning_missing: 'Không thấy file commissioning của cấu hình này.',
  calibration_changed: 'File calibration đã thay đổi so với mã đã ghim.',
  calibration_missing: 'Không thấy file calibration.',
  env_override: 'Biến môi trường VISTA_EXECUTION_* hoặc VISTA_SO101_PAIR đang ghi đè cấu hình. Mở app không có các biến đó.',
  interrupted: 'Có lần chuyển chưa hoàn tất. Đóng và mở lại app để tự khôi phục.',
  switch_failed_rolled_back: 'Chuyển thất bại. Cấu hình cũ đã được khôi phục.',
  switch_failed_rollback_incomplete: 'Chuyển thất bại và chưa khôi phục xong. Đừng chạy chương trình; đóng và mở lại app.',
  physical_already_enabled: 'Chạy thật đã bật.',
  sim_worker_not_installed: 'Máy chưa cài Edge simulation agent (~/.local/share/vista-edge).',
};

const CHECK_NAMES = { env_override: 'biến môi trường', interrupted: 'lần chuyển dở', station_idle: 'station đang bận', usb_serial: 'USB serial', calibration: 'calibration',
  joint_limits: 'giới hạn khớp', runtime: 'Edge runtime', target_differs: 'đích trùng hiện tại', school_authorization: 'quyền trường đích', target_resource: 'Resource đích',
  new_identity: 'Edge identity mới', current_sessions: 'session/job cũ', old_device: 'Edge Device cũ còn active', confirmation: 'xác nhận' };

export function setupError(error) {
  const raw = String(error?.message || error || '').replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
  if (raw.startsWith('preflight_failed:')) return `Preflight chưa đạt: ${raw.slice(17).split(',').map((id) => CHECK_NAMES[id] || id).join(', ')}.`;
  return REASONS[raw] || `Không thực hiện được (${raw || 'lỗi không xác định'}).`;
}

const BADGE = { PASS: 'ok', FAIL: 'bad', BLOCKED: 'warn' };
const STATE_TEXT = { UNVERIFIED: 'CHƯA XÁC MINH' };
const short = (id) => (id ? String(id).slice(0, 8) : '—');

export function robotSetupManualView({ h, bridge, root, onClose }) {
  const api = bridge.setup;
  const s = { status: null, acceptance: null, resources: [], school: '', robotId: '', deviceId: '', preflight: null, sessions: null, ack: false, confirmSerial: '', approvedBy: '',
    confirmed: false, suspendOk: false, applied: null, restore: { profile: '', serial: '', ok: false, unverified: false }, physical: { serial: '', ok: false }, code: '', error: '', note: '', busy: '', open: true };
  const page = h('div', { class: 'setup-page' });
  root.replaceChildren(page);

  const run = async (label, work) => {
    if (s.busy) return;
    s.busy = label; s.error = ''; s.note = ''; render();
    try { await work(); } catch (error) { s.error = setupError(error); }
    s.busy = '';
    if (!s.open) return;
    try { s.status = await api.status(); } catch (error) { s.error = setupError(error); }
    render();
  };
  const refreshAcceptance = async () => { s.acceptance = await api.acceptance(); };
  const loadResources = async () => { s.resources = s.school ? await api.resources(s.school) : []; };
  const reset = () => { s.preflight = null; s.confirmed = false; };
  const want = () => ({ organizationId: s.school, robotId: s.robotId, deviceId: s.deviceId, confirmSerial: s.confirmSerial.trim(), approvedBy: s.approvedBy.trim(), acknowledgeSessionsUnverified: s.ack });

  const button = (label, onclick, { primary = false, danger = false, disabled = false, id } = {}) =>
    h('button', { type: 'button', class: primary ? 'primary' : danger ? 'danger-action' : 'ghost', onclick, disabled: disabled || Boolean(s.busy), 'data-id': id }, label);
  const field = (label, value, set, attrs = {}) => {
    const input = h('input', { type: 'text', 'aria-label': label, ...attrs });
    input.value = value;
    input.addEventListener('input', () => set(input.value));
    input.addEventListener('change', () => render());
    return h('label', { class: 'setup-field' }, h('span', {}, label), input);
  };
  const tick = (label, value, set, id) => {
    const box = h('input', { type: 'checkbox', checked: value, 'data-id': id });
    box.addEventListener('change', () => { set(box.checked); render(); });
    return h('label', { class: 'setup-tick' }, box, h('span', {}, label));
  };
  const badge = (state) => h('span', { class: `op-badge ${BADGE[state] || ''}` }, STATE_TEXT[state] || state);
  const checks = (list) => h('ul', { class: 'setup-checks' }, list.map((c) => h('li', { 'data-check': c.id }, badge(c.state), h('strong', {}, c.label), h('span', {}, c.detail || ''))));
  const fact = (label, value, id) => h('div', { class: 'setup-fact' }, h('dt', {}, label), h('dd', { 'data-id': id }, value));
  const section = (title, id, ...kids) => h('section', { class: 'setup-section', 'data-section': id }, h('h2', {}, title), ...kids);

  function schoolName(id) {
    if (!id) return '—';
    const known = s.resources.find((r) => s.school === id && r.schoolName)?.schoolName || s.status?.profiles.find((p) => p.organizationId === id && p.schoolName)?.schoolName || s.names?.[id];
    return known ? `${known} (${short(id)})` : id;
  }

  /** Names of the school and resource in force, when the signed-in account may see them. */
  async function nameCurrent() {
    const { binding, account } = s.status;
    if (!account.organizations.some((o) => o.organizationId === binding.organizationId)) return;
    const list = await api.resources(binding.organizationId).catch(() => []);
    const mine = list.find((r) => r.robotId === binding.robotId);
    if (mine) { s.names = { ...(s.names || {}), [binding.organizationId]: mine.schoolName }; s.currentRobot = mine; }
  }

  function accountPanel() {
    const account = s.status.account;
    if (account.signedIn) {
      return h('div', { class: 'setup-account' }, h('span', { 'data-id': 'account' }, `Đã đăng nhập Setup: ${account.email}`),
        button('Đăng xuất', () => run('logout', async () => { await api.logout(); s.school = ''; s.resources = []; s.currentRobot = null; reset(); await refreshAcceptance(); })));
    }
    const email = h('input', { type: 'email', placeholder: 'Email instructor hoặc School Admin', autocomplete: 'username', 'data-id': 'email' });
    const password = h('input', { type: 'password', placeholder: 'Mật khẩu', autocomplete: 'current-password', 'data-id': 'password' });
    const submit = () => run('login', async () => {
      const credentials = { email: email.value.trim(), password: password.value };
      password.value = '';
      s.status.account = await api.login(credentials);
      s.status = await api.status(); await nameCurrent(); await refreshAcceptance();
    });
    password.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    return h('div', { class: 'setup-account' }, email, password, button('Đăng nhập Setup', submit, { primary: true, id: 'login' }),
      h('span', { class: 'setup-hint' }, 'Chỉ để cấu hình. Không cấp quyền điều khiển motor; mật khẩu không được lưu.'));
  }

  function currentSection() {
    const { binding, follower, calibration, runtime } = s.status;
    const robot = s.currentRobot ? `${s.currentRobot.name} · ${s.currentRobot.serialNo}` : binding.robotName ? `${binding.robotName} · ${binding.serialNo}` : null;
    return section('A. Kết nối hiện tại', 'current', h('dl', { class: 'setup-facts' },
      fact('Model robot', follower.model),
      fact('Follower USB serial', `${follower.expected || 'chưa cấu hình'} · ${follower.present ? 'đang cắm' : 'KHÔNG thấy'}`, 'serial'),
      fact('Robot Resource', binding.robotId ? `${robot ? `${robot} — ` : ''}${binding.robotId}` : '—', 'robot'),
      fact('School', schoolName(binding.organizationId), 'school'),
      fact('Edge Device', binding.deviceId || '—', 'device'),
      fact('Station binding', s.acceptance ? s.acceptance.overall : 'chưa kiểm tra', 'overall'),
      fact('Xác minh STOP', !s.acceptance ? 'chưa kiểm tra' : s.acceptance.stop.state === 'PASS' ? 'Đã quan sát' : 'Chưa xác minh', 'stop'),
      fact('Calibration', calibration.ok ? 'Khớp mã đã ghim' : `LỖI: ${calibration.reason}`, 'calibration'),
      fact('Runtime', runtime.version || runtime.agentDir || '—', 'runtime'),
      fact('Chạy thật', binding.physicalEnabled ? 'Đã commissioning (vẫn cần kiểm tra tư thế)' : 'ĐANG TẮT', 'physical'),
      fact('Máy chủ của Edge', binding.apiBase || '—')));
  }

  function acceptanceSection() {
    return section('D. Trạng thái nghiệm thu', 'acceptance',
      h('div', { class: 'setup-row' }, button('Kiểm tra lại', () => run('acceptance', refreshAcceptance), { id: 'acceptance' }), s.acceptance ? h('span', {}, 'Station binding: ', badge(s.acceptance.overall)) : h('span', {}, 'Đang kiểm tra…')),
      s.acceptance ? checks(s.acceptance.checks) : '',
      s.acceptance ? executionStatus(s.acceptance) : '');
  }

  function executionStatus({ stop, physical }) {
    return h('div', { 'data-block': 'physical-status' }, h('h4', {}, 'Chạy thật (tách khỏi trạng thái binding)'),
      checks([stop]),
      h('p', { class: 'setup-hint' }, physical.note),
      physical.blockers.length ? h('div', {}, h('p', {}, 'Cấu hình máy còn thiếu:'), h('ul', {}, physical.blockers.map((b) => h('li', { 'data-blocker': b.code }, b.text))))
        : h('p', {}, 'Cấu hình máy đã đủ để chạy thật. Các điều kiện từng lần chạy vẫn phải đạt.'),
      h('p', {}, 'Kiểm ở mỗi lần chạy (màn hình này không kiểm trước được):'), h('ul', {}, physical.perRun.map((text) => h('li', {}, text))));
  }

  function targetSection() {
    const { account, binding, identities } = s.status;
    if (!account.signedIn) return section('B. Resource đích', 'target', h('p', { class: 'setup-hint' }, 'Đăng nhập Setup để xem trường và Resource được phép.'));
    const school = h('select', { 'aria-label': 'Trường đích', 'data-id': 'school-select' }, h('option', { value: '' }, 'Chọn trường…'),
      account.organizations.map((o) => h('option', { value: o.organizationId }, `${schoolName(o.organizationId)} · ${o.roleCode}`)));
    school.value = s.school;
    school.addEventListener('change', () => run('resources', async () => { s.school = school.value; s.robotId = ''; s.deviceId = ''; s.resources = []; reset(); await loadResources(); }));
    const rows = s.resources.map((r) => {
      const radio = h('input', { type: 'radio', name: 'setup-robot', checked: s.robotId === r.robotId, disabled: !r.entitled || r.robotId === binding.robotId, 'data-robot': r.robotId });
      radio.addEventListener('change', () => { s.robotId = r.robotId; s.deviceId = ''; reset(); render(); });
      return h('label', { class: 'setup-resource' }, radio, h('span', {}, h('strong', {}, `${r.name} · ${r.serialNo}`), h('code', {}, r.robotId)),
        h('span', { class: `op-badge ${r.entitled ? 'ok' : 'bad'}` }, r.entitled ? (r.ownership ? `được cấp · ${r.ownership}` : 'được cấp') : 'không được cấp'),
        h('span', { class: 'op-badge' }, r.robotId === binding.robotId ? 'đang gắn' : `${r.adminState} · ${r.usage}`));
    });
    const membership = account.organizations.find((o) => o.organizationId === s.school);
    const reuse = identities.length ? h('div', { class: 'setup-row' }, h('span', {}, 'Identity đã đăng ký trên máy:'), identities.map((id) =>
      button(`Dùng ${short(id)}${s.deviceId === id ? ' ✓' : ''}`, () => { s.deviceId = id; reset(); render(); }))) : '';
    return section('B. Resource đích', 'target', h('label', { class: 'setup-field' }, h('span', {}, 'Trường được phép'), school),
      s.school ? h('div', { class: 'setup-list' }, rows.length ? rows : h('p', { class: 'setup-hint' }, 'Trường chưa có Resource nào tài khoản này nhìn thấy.')) : '',
      s.robotId ? h('div', { class: 'setup-edge' }, h('h3', {}, 'Edge Device cho Resource này'),
        h('p', { 'data-id': 'enrollment' }, s.deviceId ? `Sẵn sàng: ${s.deviceId}` : 'Chưa chọn hoặc chưa đăng ký'),
        reuse,
        field(membership?.canManageDevices ? 'Mã đăng ký (để trống: tự tạo thiết bị mới)' : 'Mã đăng ký do School Admin tạo', s.code, (v) => { s.code = v; }, { 'data-id': 'enroll-code' }),
        button('Đăng ký Edge Device', () => run('enroll', async () => {
          const result = await api.enroll({ organizationId: s.school, robotId: s.robotId, enrollmentCode: s.code.trim() });
          s.deviceId = result.deviceId; s.code = ''; reset(); s.note = 'Đã đăng ký và xác thực Edge Device mới. Cấu hình đang dùng chưa đổi.';
        }), { primary: true, id: 'enroll' })) : '');
  }

  function wizardSection() {
    const { binding, follower } = s.status;
    const chosen = Boolean(s.school && s.robotId && s.deviceId);
    const find = (id) => s.preflight?.checks.find((c) => c.id === id);
    const step = (n, title, state, ...body) => h('li', { class: 'setup-step', 'data-step': n }, h('div', { class: 'setup-step-head' }, h('span', { class: 'setup-step-no' }, String(n)), h('h3', {}, title), state ? badge(state) : ''), ...body);
    const worst = (...ids) => { const found = ids.map(find).filter(Boolean).map((c) => c.state); return !found.length ? null : found.includes('FAIL') ? 'FAIL' : found.includes('BLOCKED') ? 'BLOCKED' : 'PASS'; };
    const needsAck = Boolean(s.ack || s.preflight?.needsAcknowledgement || (s.sessions && (s.sessions.pending === 'unknown' || s.sessions.labSession === 'unknown')));
    const ready = chosen && s.confirmed && s.confirmSerial.trim() === follower.expected && Boolean(s.approvedBy.trim());
    return section('C. Chuyển binding an toàn', 'wizard', h('ol', { class: 'setup-steps' },
      step(1, 'Preflight', s.preflight ? (s.preflight.ok ? 'PASS' : s.preflight.checks.some((c) => c.state === 'FAIL') ? 'FAIL' : 'BLOCKED') : null,
        button('Chạy preflight', () => run('preflight', async () => { s.preflight = await api.preflight(want()); }), { disabled: !chosen, id: 'preflight' }),
        s.preflight ? checks(s.preflight.checks) : h('p', { class: 'setup-hint' }, 'Chọn Resource và Edge Device ở mục B trước.')),
      step(2, 'Sao lưu cấu hình hiện tại', binding.profile ? 'PASS' : null, h('p', {}, binding.profile ? `Cấu hình hiện tại đã có bản sao: ${binding.profile}` : 'Bản sao được tạo tự động ngay trước khi áp dụng.')),
      step(3, 'Chọn Robot Resource mới', s.robotId ? 'PASS' : null, h('p', {}, s.robotId || 'Chưa chọn')),
      step(4, 'Chuẩn bị Edge identity mới', s.deviceId ? 'PASS' : null, h('p', {}, s.deviceId || 'Chưa có')),
      step(5, 'Calibration và giới hạn khớp', worst('calibration', 'joint_limits'), h('p', {}, 'Chỉ đọc: file calibration và giới hạn được giữ nguyên.')),
      step(6, 'Dừng session/job của Resource cũ', worst('current_sessions', 'old_device'),
        h('p', {}, 'Kết thúc Lab Session và lệnh đang chờ trên Web, kiểm tra, rồi mới tạm ngưng Edge Device cũ.'),
        h('div', { class: 'setup-row' }, button('Kiểm tra lệnh và phiên đang mở', () => run('sessions', async () => { s.sessions = await api.checkSessions(); }), { id: 'sessions' }),
          s.sessions ? h('span', { 'data-id': 'sessions-result' }, `Lệnh chờ: ${{ none: 'không', some: `CÒN (${s.sessions.count})`, unknown: 'không kiểm được' }[s.sessions.pending]} · Lab Session: ${{ none: 'không', open: 'CÒN MỞ', unknown: 'không kiểm được' }[s.sessions.labSession]}`) : ''),
        needsAck ? tick('Tôi đã tự kiểm tra trên Web: không còn Lab Session hay lệnh nào trên Resource cũ', s.ack, (v) => { s.ack = v; s.preflight = null; }, 'ack') : '',
        tick(`Tạm ngưng (Suspend, hoàn tác được) Edge Device ${short(binding.deviceId)}`, s.suspendOk, (v) => { s.suspendOk = v; }, 'suspend-ok'),
        button('Tạm ngưng Edge Device cũ', () => run('suspend', async () => { await api.suspendCurrent(true); s.suspendOk = false; s.preflight = null; s.note = 'Đã tạm ngưng Edge Device cũ. Không thu hồi.'; }), { disabled: !s.suspendOk, id: 'suspend' }),
        h('p', { class: 'setup-hint' }, 'Không có quyền? Nhờ School Admin của trường hiện tại bấm Suspend ở Web (không bấm Revoke).')),
      step(7, 'Xác nhận của chủ sở hữu/người vận hành', ready ? 'PASS' : null,
        field(`Nhập serial Follower (${follower.expected || '—'})`, s.confirmSerial, (v) => { s.confirmSerial = v; }, { 'data-id': 'confirm-serial' }),
        field('Tên người phê duyệt', s.approvedBy, (v) => { s.approvedBy = v; }, { 'data-id': 'approved-by' }),
        tick('Tôi xác nhận đổi binding của SO-101 này sang Resource đã chọn', s.confirmed, (v) => { s.confirmed = v; }, 'confirm')),
      step(8, 'Áp dụng binding', s.applied ? 'PASS' : null,
        button('Áp dụng', () => run('apply', async () => {
          s.applied = await api.apply({ ...want(), confirmed: true });
          s.note = `Đã chuyển. Bản sao cấu hình cũ: ${s.applied.previousProfile}.`;
          s.robotId = ''; s.deviceId = ''; s.confirmed = false; s.confirmSerial = ''; s.ack = false; s.preflight = null; s.sessions = null; s.currentRobot = null;
          s.status = await api.status(); await nameCurrent(); await refreshAcceptance();
        }), { primary: true, disabled: !ready, id: 'apply' })),
      step(9, 'Xác minh liên kết mới', s.applied ? (s.applied.verified && s.acceptance?.overall !== 'FAIL' ? 'PASS' : 'FAIL') : null,
        h('p', {}, 'Xem mục D. Sau đó đăng nhập Operator bằng tài khoản trường đang gắn để chạy Approved Programs.'),
        workerPanel(), physicalPanel()),
      step(10, 'Khôi phục cấu hình trước', null, restorePanel())));
  }

  function workerPanel() {
    const worker = s.status.worker;
    return h('div', { class: 'setup-row' }, h('span', {}, `Mô phỏng Python Practical: ${!worker.available ? 'chưa cài agent' : worker.running ? 'đang chạy' : 'đang tắt'}`),
      worker.running ? button('Tắt mô phỏng', () => run('worker', () => api.workerStop()), { id: 'worker-stop' })
        : button('Bật mô phỏng (MuJoCo)', () => run('worker', () => api.workerStart()), { disabled: !worker.available, id: 'worker-start' }));
  }

  function physicalPanel() {
    const { binding, follower } = s.status;
    if (binding.physicalEnabled) return h('p', { class: 'setup-hint' }, 'Chạy thật: đã commissioning. Mỗi lần chạy vẫn cần kiểm tra tư thế và xác nhận.');
    return h('div', { class: 'setup-physical' }, h('h4', {}, 'Chạy thật đang tắt'),
      h('p', {}, 'Không cần làm lại việc chuyển Resource. Đăng nhập Setup, nhập serial, tích xác nhận rồi bấm "Bật chạy thật". Mỗi lần chạy vẫn kiểm tra tư thế và có nút STOP.'),
      field('Nhập lại serial Follower để bật', s.physical.serial, (v) => { s.physical.serial = v; }, { 'data-id': 'physical-serial' }),
      tick('Tôi là chủ sở hữu và cho phép Resource này chạy trên robot thật', s.physical.ok, (v) => { s.physical.ok = v; }, 'physical-ok'),
      button('Bật chạy thật', () => run('physical', async () => {
        await api.enablePhysical({ confirmSerial: s.physical.serial.trim(), confirmed: true });
        s.physical = { serial: '', ok: false }; await refreshAcceptance();
      }), { danger: true, disabled: !s.physical.ok || s.physical.serial.trim() !== follower.expected, id: 'enable-physical' }));
  }

  function restorePanel() {
    const { profiles, follower, binding } = s.status;
    const others = profiles.filter((p) => !p.active);
    if (!others.length) return h('p', { class: 'setup-hint' }, 'Chưa có cấu hình nào khác để khôi phục.');
    const chosen = others.find((p) => p.name === s.restore.profile);
    return h('div', {},
      h('div', { class: 'setup-list' }, others.map((p) => {
        const radio = h('input', { type: 'radio', name: 'setup-profile', checked: s.restore.profile === p.name, 'data-profile': p.name });
        radio.addEventListener('change', () => { s.restore.profile = p.name; render(); });
        return h('label', { class: 'setup-resource' }, radio, h('span', {}, h('strong', {}, p.name), h('code', {}, `Resource ${p.robotId || '—'}`)), h('span', { class: 'op-badge' }, `Edge ${short(p.deviceId)}`), h('span', { class: 'op-badge' }, `School ${short(p.organizationId)}`));
      })),
      h('p', { class: 'setup-hint' }, `Trước khi khôi phục: tạm ngưng Edge Device đang dùng (${short(binding.deviceId)}) ở bước 6.`),
      field('Nhập serial Follower để khôi phục', s.restore.serial, (v) => { s.restore.serial = v; }, { 'data-id': 'restore-serial' }),
      tick('Tôi xác nhận khôi phục cấu hình đã chọn', s.restore.ok, (v) => { s.restore.ok = v; }, 'restore-ok'),
      tick('Khôi phục cả khi không kiểm được Edge Device đang dùng (mất mạng)', s.restore.unverified, (v) => { s.restore.unverified = v; }, 'restore-unverified'),
      button('Khôi phục', () => run('restore', async () => {
        const result = await api.restore({ profile: s.restore.profile, confirmSerial: s.restore.serial.trim(), acknowledgeUnverified: s.restore.unverified, confirmed: true });
        s.restore = { profile: '', serial: '', ok: false, unverified: false }; s.applied = null; s.currentRobot = null;
        s.note = result.deviceState === 'active' ? 'Đã khôi phục cấu hình cũ.' : 'Đã khôi phục file. Edge Device của cấu hình này đang bị tạm ngưng: bấm "Resume" bên dưới hoặc nhờ School Admin.';
        s.status = await api.status(); await nameCurrent(); await refreshAcceptance();
      }), { primary: true, disabled: !chosen || !s.restore.ok || s.restore.serial.trim() !== follower.expected, id: 'restore' }),
      button('Resume Edge Device đang gắn', () => run('resume', async () => { await api.resumeCurrent(true); await refreshAcceptance(); s.note = 'Đã Resume Edge Device.'; }), { id: 'resume' }));
  }

  function render() {
    if (!s.open) return;
    const scroll = page.scrollTop;
    const head = h('header', { class: 'op-head' }, h('div', {}, h('h1', {}, 'Thiết lập robot'), h('p', { class: 'view-subline' }, 'Robot Setup · gắn SO-101 của máy này với một Robot Resource. Màn hình này không mở cổng motor và không chạy robot.')),
      button('Đóng', () => { s.open = false; api.logout().catch(() => {}); onClose(); }, { id: 'close' }));
    if (!s.status) { page.replaceChildren(head, h('p', {}, s.error || 'Đang đọc cấu hình…')); return; }
    const alerts = [
      s.status.interrupted ? 'Có lần chuyển chưa hoàn tất. Đóng và mở lại app để tự khôi phục.' : '',
      s.status.overrides.length ? `Đang bị ghi đè bởi: ${s.status.overrides.join(', ')}. Không chuyển được.` : '',
    ].filter(Boolean).map((t) => h('div', { class: 'setup-alert', role: 'alert' }, t));
    // messages stay pinned at the top so a refusal is visible whichever step caused it
    const messages = h('div', { class: 'setup-messages', 'aria-live': 'polite' },
      s.busy ? h('div', { class: 'setup-busy' }, 'Đang xử lý…') : '', s.error ? h('div', { class: 'setup-alert', role: 'alert', 'data-id': 'error' }, s.error) : '', s.note ? h('div', { class: 'setup-note', 'data-id': 'note' }, s.note) : '');
    page.replaceChildren(head, messages, ...alerts, ...(s.status.configured ? [accountPanel(), currentSection(), targetSection(), wizardSection(), acceptanceSection()]
      : [h('p', { class: 'setup-alert' }, 'Station chưa được cấu hình lần đầu (thiếu execution.json hoặc so101-pair.json). Hoàn tất cài đặt station trước.')]));
    page.scrollTop = scroll;
  }

  render();
  run('load', async () => { s.status = await api.status(); if (s.status.configured) { await nameCurrent(); render(); await refreshAcceptance(); } });
}
