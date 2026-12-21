'use strict';
/**
 * Robot Setup: which Robot Resource this station serves, switched reversibly. The server never stores the arm's USB serial, so the binding of a
 * physical SO-101 to a resource is ONLY this station's configuration. This is the Desktop form of station_profile.py and uses the same layout:
 *   <userData>/execution.json, so101-pair.json     the two files the station reads
 *   <userData>/profiles/<name>/                    saved copies (byte exact) that can be activated again
 *   <userData>/profile-switch.json                 journal: present only while a switch is unfinished
 *   <userData>/edge-identities/<deviceId>.json     Edge device keys enrolled from this screen (0600)
 *
 * It reads and writes configuration files and talks to the Education API. It opens no serial port, starts no process, never writes a calibration
 * file or a motor limit, never replaces the Edge runtime and never revokes or deletes a server record.
 * A new binding starts with physical execution DISABLED (no `commissioning` in execution.json).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { readCalibrationFile } = require('./so101-onboarding');

const ACTIVE = Object.freeze(['execution.json', 'so101-pair.json']);
const JOURNAL = 'profile-switch.json';
const EVIDENCE = 'stop-evidence.json';
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OVERRIDES = Object.freeze(['VISTA_EXECUTION_AGENT_DIR', 'VISTA_EXECUTION_PYTHON', 'VISTA_EXECUTION_IDENTITY', 'VISTA_EXECUTION_COMMISSIONING', 'VISTA_SO101_PAIR']);
const SESSION_CHECK_VALID_MS = 30 * 60000;

/** Whole-file replacement: a reader sees the old bytes or the new bytes, never half of a file. */
function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const handle = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(handle, data); fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
  fs.renameSync(temp, file);
}

const readBytes = (file) => { try { return fs.readFileSync(file); } catch { return null; } };
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const toJson = (value) => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const check = (id, label, state, detail) => ({ id, label, state, detail });

/** The commissioning record of a configuration: the one in force, or the one kept for a binding where physical execution is still off. */
const recordFile = (execution) => execution?.commissioning || execution?.commissioningRecord || '';

/** The pinned calibration must still exist, be unchanged and describe all six joints. Read-only. */
function calibrationState(pair, record) {
  const side = pair?.follower;
  if (!side?.calibrationDir || !Array.isArray(side.acceptedConfigNames)) return { ok: false, reason: 'pair_not_configured' };
  const files = side.acceptedConfigNames.map((n) => path.join(side.calibrationDir, n.endsWith('.json') ? n : `${n}.json`));
  const present = files.filter((file) => readBytes(file) !== null);
  if (!present.length) return { ok: false, reason: 'calibration_missing' };
  const file = present.find((candidate) => sha256(readBytes(candidate)) === side.calibrationSha256);
  if (!file) return { ok: false, reason: 'calibration_changed' };
  if (record) {
    const data = readBytes(record.calibrationFile || '');
    if (data === null) return { ok: false, reason: 'calibration_missing' };
    if (sha256(data) !== record.calibrationSha256) return { ok: false, reason: 'calibration_changed' };
  }
  const joints = readCalibrationFile(record?.calibrationFile || file);
  return { ok: true, file, jointsOk: joints.ok, jointsError: joints.ok ? null : joints.error };
}

/** Checked for every physical run by the Operator screen, the server or the Edge runtime. Setup cannot verify them in advance. */
const PER_RUN = [
  'Đăng nhập Operator bằng tài khoản instructor hoặc school_admin (robot.control) của trường đang gắn.',
  'Có lệnh chạy robot THẬT đã được Instructor duyệt cho đúng Resource, trong Lab Session đang mở. Máy chủ phải cho phép chạy thật.',
  'Bấm "Kiểm tra tư thế (torque tắt)" đạt trong 60 giây trước khi chạy, đỡ tay máy và xác nhận.',
  'Edge runtime kiểm lại calibration, giới hạn khớp, va chạm và cổng motor ngay trước khi chạy.',
];

/** What this machine's configuration still lacks for a physical run. Reporting only: nothing here enables anything. */
function physicalState(now, enabled, overall) {
  const blockers = [], block = (code, text) => blockers.push({ code, text });
  if (overall !== 'PASS') block('binding_not_ready', 'Station binding chưa đạt (xem các mục ở trên).');
  if (!now.record || now.record.robotId !== now.robotId || now.record.followerSerial !== now.followerSerial) block('commissioning_record_mismatch', 'Bản ghi commissioning không khớp Resource hoặc serial đang gắn.');
  if (!enabled) block('physical_disabled', 'Chạy thật đang TẮT. Chủ sở hữu bật bằng "Bật chạy thật".');
  return { enabled, configured: enabled && !blockers.length, blockers, perRun: PER_RUN,
    note: enabled ? 'Mỗi lần chạy thật vẫn bắt buộc kiểm tra tư thế (torque tắt) và xác nhận đỡ tay máy.' : 'Chạy thật đang TẮT cho binding này.' };
}

class StationBinding {
  constructor({ configDir, api, discover, busyReason = () => null, env = process.env, writeFile = atomicWrite, now = () => Date.now(), log = () => {}, pinnedOrganization = null }) {
    Object.assign(this, { configDir, api, discover, busyReason, env, writeFile, now, log, pinnedOrganization });
    this.sessionCheck = null; this.working = false;
  }

  _path(...parts) { return path.join(this.configDir, ...parts); }
  _stamp() { return new Date(this.now()).toISOString().replace(/\D/g, '').slice(0, 14); }
  _overrides() { return OVERRIDES.filter((name) => this.env[name]); }
  _journal() { return fs.existsSync(this._path(JOURNAL)) ? (readJson(this._path(JOURNAL)) || { from: null, to: null }) : null; }
  _present(serial) { return Boolean(serial) && this.discover().adapters.some((a) => a.serial === serial); }

  _configuration(dir) {
    const execution = readJson(path.join(dir, 'execution.json')), pair = readJson(path.join(dir, 'so101-pair.json'));
    const record = recordFile(execution) ? readJson(recordFile(execution)) : null;
    const identity = execution?.identity ? readJson(execution.identity) : null;
    return { execution, pair, record, identity,
      robotId: record?.robotId || execution?.boundRobotId || null, organizationId: pair?.operatorOrganizationId || null,
      deviceId: identity?.deviceId || null, followerSerial: pair?.follower?.usbSerial || null };
  }

  _profileNames() {
    try { return fs.readdirSync(this._path('profiles'), { withFileTypes: true }).filter((e) => e.isDirectory() && PROFILE_RE.test(e.name)).map((e) => e.name).sort(); } catch { return []; }
  }

  _matchingProfile() {
    const current = ACTIVE.map((name) => readBytes(this._path(name)));
    if (current.some((data) => data === null)) return null;
    return this._profileNames().find((profile) => ACTIVE.every((name, i) => readBytes(this._path('profiles', profile, name))?.equals(current[i]))) || null;
  }

  /** Everything approved in the open Lab Session of the bound robot, from the server. Needs the device key and the Operator's token; read only. */
  async labSession(operatorToken) {
    const now = this._configuration(this.configDir);
    if (!now.identity || !operatorToken) return { available: false, reason: 'edge_identity_missing' };
    try {
      const session = await this.api.deviceSession(now.identity);
      if (session.state !== 'active') return { available: false, reason: session.state === 'unreachable' ? 'server_unreachable' : 'edge_identity_rejected' };
      const data = await session.labSession(operatorToken);
      // Ended runs outlive the Lab Session. A server without this endpoint (or a failed read) leaves `history` null: the open sessions are still shown.
      const history = await Promise.resolve(session.history?.(operatorToken)).catch(() => null);
      return { available: true, sessions: data.sessions || [], executions: data.executions || [], truncated: data.truncated === true,
        history: history ? history.executions || [] : null, historyTruncated: history?.truncated === true };
    } catch (error) {
      return { available: false, reason: error.status === 404 ? 'server_not_updated' : [401, 403].includes(error.status) ? 'not_authorized' : 'server_unreachable' };
    }
  }

  /** Ask the server to queue one more run of an approved program. The server decides; its refusal code is passed on. Starts nothing. */
  async rerun(operatorToken, executionId) {
    const now = this._configuration(this.configDir);
    if (!now.identity || !operatorToken) throw new Error('edge_identity_missing');
    const session = await this.api.deviceSession(now.identity);
    if (session.state !== 'active') throw new Error(session.state === 'unreachable' ? 'server_unreachable' : 'edge_identity_rejected');
    return session.rerun(operatorToken, executionId);
  }

  // ---- read only ----------------------------------------------------------------------------------------------------------------------------
  current() {
    const now = this._configuration(this.configDir);
    const calibration = calibrationState(now.pair, now.record);
    const meta = this._matchingProfile();
    const profiles = this._profileNames().map((name) => {
      const folder = this._path('profiles', name), saved = this._configuration(folder), info = readJson(path.join(folder, 'meta.json')) || {};
      return { name, robotId: saved.robotId, organizationId: saved.organizationId, deviceId: saved.deviceId, robotName: info.robotName || null, serialNo: info.serialNo || null, schoolName: info.schoolName || null, active: name === meta };
    });
    const info = meta ? readJson(this._path('profiles', meta, 'meta.json')) : null;
    return {
      configured: Boolean(now.execution && now.pair),
      binding: { robotId: now.robotId, organizationId: now.organizationId, deviceId: now.deviceId, profile: meta, robotName: info?.robotName || null, serialNo: info?.serialNo || null,
        schoolName: info?.schoolName || null, physicalEnabled: Boolean(now.execution?.commissioning), apiBase: now.identity?.apiBase || null },
      follower: { model: 'SO-101 Follower', expected: now.followerSerial, present: this._present(now.followerSerial) },
      calibration: { ok: calibration.ok, reason: calibration.reason || null, file: calibration.file || now.record?.calibrationFile || null },
      runtime: { agentDir: now.execution?.agentDir || null, version: (String(now.execution?.agentDir || '').match(/release-[A-Za-z0-9._-]+/) || [null])[0],
        available: Boolean(now.execution?.agentDir && now.execution?.python && fs.existsSync(now.execution.agentDir) && fs.existsSync(now.execution.python)) },
      profiles, interrupted: this._journal(), overrides: this._overrides(), sessions: this.sessionCheck && this.sessionCheck.deviceId === now.deviceId ? this.sessionCheck : null,
    };
  }

  /** The station serves exactly one resource. A configuration that names none (made before Robot Setup) is left as it was. */
  allows(robotId) {
    const bound = this._configuration(this.configDir).robotId;
    return !bound || robotId === bound;
  }

  /**
   * SEC-1 (F-A): before an Operator lists, preflights or starts a program, the school of the Edge Identity (asked of the BACKEND with that
   * identity's own key: /devices/me), the school pinned for this Station, the school the Operator was verified in and the Robot Resource bound
   * here must be one and the same. Nothing is taken from a local file alone, and any doubt (no identity, no pin, server unreachable, rejected,
   * unbound device) fails closed: an unpinned station never picks a school for itself. Returns { ok, reason } and never any secret.
   */
  async reconcile({ operatorOrganizationId } = {}) {
    const fail = (reason) => { this.log({ event: 'station_reconcile_denied', reason }); return { ok: false, reason }; };
    const now = this._configuration(this.configDir);
    // P2-3: the school is read from the SAME source the Operator login uses (a finalized so101-pair.json, else the so101-devices.json of a Station that has just been onboarded),
    // so a freshly onboarded Station is not logged in for one school and pinned to none. Nothing is assumed: no pin from either file = denied.
    if (this.pinnedOrganization) { try { now.organizationId = this.pinnedOrganization() || null; } catch { now.organizationId = null; } }
    if (!now.organizationId) return fail('station_school_not_pinned');
    if (!now.identity || !now.deviceId) return fail('edge_identity_missing');
    if (!operatorOrganizationId) return fail('operator_school_unknown');
    if (operatorOrganizationId !== now.organizationId) return fail('operator_wrong_school');
    let session;
    try { session = await this.api.deviceSession(now.identity); } catch { session = { state: 'unreachable' }; }
    if (session.state === 'unreachable') return fail(session.reason === 'rate_limited' ? 'edge_identity_rate_limited' : 'edge_identity_unverifiable');
    if (session.state !== 'active' || !session.device) return fail('edge_identity_rejected');
    if (session.device.id && session.device.id !== now.deviceId) return fail('edge_identity_mismatch');
    if (session.device.organizationId !== now.organizationId) return fail('edge_identity_wrong_school');
    if (!session.device.robotId) return fail('edge_identity_not_bound_to_resource');
    if (now.robotId && session.device.robotId !== now.robotId) return fail('edge_identity_wrong_resource');
    return { ok: true, organizationId: now.organizationId, robotId: session.device.robotId };
  }

  async acceptance({ robots = null } = {}) {
    const now = this._configuration(this.configDir), view = this.current(), calibration = calibrationState(now.pair, now.record);
    const serial = now.followerSerial, present = view.follower.present;
    // proving the device key and reading the school's robots are independent: ask both at once
    const signedInSchool = this.api.status().organizations.some((o) => o.organizationId === now.organizationId);
    const listed = robots || (signedInSchool ? this.api.resources(now.organizationId) : null);
    listed?.catch(() => {});   // reported below
    const startedAt = Date.now(), timing = this.timing = {};
    const timed = (name, work) => Promise.resolve(work).finally(() => { timing[name] = Date.now() - startedAt; });
    listed && timed('robotsMs', listed).catch(() => {});
    const busyCheck = timed('busyMs', this.busyReason()); busyCheck.catch(() => {});
    const session = now.identity ? await this.api.deviceSession(now.identity, { fresh: true }) : { state: 'missing' };
    const sessionState = { active: ['PASS', 'Máy chủ chấp nhận Edge Device'], inactive: ['FAIL', 'Máy chủ từ chối Edge Device (tạm ngưng, thu hồi hoặc sai khóa)'],
      unreachable: ['BLOCKED', 'Không liên lạc được máy chủ'], missing: ['FAIL', 'Chưa có danh tính Edge Device'] }[session.state];
    const checks = [
      check('usb_serial', 'USB serial', present ? 'PASS' : 'FAIL', present ? `Thấy ${serial}` : `Không thấy Follower ${serial || '(chưa cấu hình)'}`),
      check('follower_identity', 'Follower identity', !serial || (now.record && now.record.followerSerial !== serial) ? 'FAIL' : present ? 'PASS' : 'BLOCKED',
        'So khớp serial trong cặp thiết bị, commissioning và USB'),
      check('calibration', 'Calibration', calibration.ok ? 'PASS' : 'FAIL', calibration.ok ? 'File calibration đúng mã SHA-256 đã ghim' : calibration.reason),
      check('joint_limits', 'Joint limits', calibration.ok && calibration.jointsOk ? 'PASS' : 'FAIL', calibration.ok ? (calibration.jointsError || (now.record?.jointLimitsDeg ? 'Giới hạn commissioning và calibration hợp lệ' : 'Giới hạn lấy từ calibration 6 khớp')) : 'Cần calibration hợp lệ'),
      check('station_auth', 'Station authentication', ...sessionState),
    ];
    timing.deviceMs = Date.now() - startedAt;
    const device = session.device;
    checks.push(check('resource_match', 'Resource matching', !device ? 'BLOCKED' : now.robotId && device.organizationId === now.organizationId && device.robotId === now.robotId ? 'PASS' : 'FAIL',
      !device ? 'Cần xác thực Station' : !device.robotId ? 'Edge Device chưa gắn Resource nên không nhận được chương trình' : device.robotId === now.robotId ? 'Edge Device thuộc đúng Resource' : 'Edge Device gắn Resource khác'));
    let school = ['BLOCKED', 'Đăng nhập Setup bằng tài khoản của trường này để kiểm tra'];
    if (this.api.status().organizations.some((o) => o.organizationId === now.organizationId)) {
      try {
        const robot = (await listed).find((r) => r.robotId === now.robotId);
        school = robot?.entitled ? ['PASS', `${robot.name} được cấp cho trường`] : ['FAIL', 'Resource không được cấp cho trường này'];
      } catch (error) { school = ['BLOCKED', error.message]; }
    }
    checks.push(check('school_authorization', 'School authorization', ...school));
    checks.push(check('edge_device', 'Edge Device status', session.state === 'active' ? 'PASS' : session.state === 'unreachable' ? 'BLOCKED' : 'FAIL', session.state === 'active' ? `active · ${device.name}` : session.state));
    const failed = checks.some((c) => c.state === 'FAIL'), blocked = checks.some((c) => c.state === 'BLOCKED');
    const busy = await busyCheck;
    const runnable = view.runtime.available && !view.interrupted && !busy;
    checks.push(check('execution_readiness', 'Execution readiness', failed || view.interrupted || !view.runtime.available ? 'FAIL' : blocked || !runnable ? 'BLOCKED' : 'PASS',
      !view.runtime.available ? 'Không thấy Edge runtime' : failed || blocked ? 'Còn mục chưa đạt ở trên' : runnable ? 'Chạy được Approved Programs (Follower giả). Chạy thật được xét riêng.' : `Đang bận: ${busy || 'chuyển dở'}`));
    // `overall` is the binding only. STOP verification and physical execution are separate questions and never change it.
    const states = checks.map((c) => c.state);
    const overall = states.includes('FAIL') ? 'FAIL' : states.includes('BLOCKED') ? 'BLOCKED' : 'PASS';
    const observed = this._evidence(now);
    const stop = check('stop_availability', 'Xác minh STOP', observed ? 'PASS' : 'UNVERIFIED',
      observed ? `STOP đã được quan sát trên binding này lúc ${observed}` : 'Chưa quan sát STOP trên binding này. Chỉ để thông tin, không khóa binding hay chạy thật.');
    return { checks, overall, stop, physical: physicalState(now, view.binding.physicalEnabled, overall) };
  }

  resources(organizationId) { return this.api.resources(organizationId); }

  async _target(organizationId, robotId) {
    const robot = (await this.api.resources(organizationId)).find((r) => r.robotId === robotId);
    if (!robot || !robot.entitled) throw new Error('resource_not_authorized');
    return robot;
  }

  // ---- Edge identity ------------------------------------------------------------------------------------------------------------------------
  _identityFile(deviceId) {
    if (!UUID_RE.test(String(deviceId || ''))) throw new Error('edge_identity_invalid');
    return this._path('edge-identities', `${deviceId}.json`);
  }

  _loadIdentity(deviceId) {
    const file = this._identityFile(deviceId);
    if (!fs.existsSync(file)) throw new Error('edge_identity_missing');
    const identity = readJson(file);
    if (identity?.deviceId !== deviceId || !identity.privateKeyPem || !identity.apiBase) throw new Error('edge_identity_invalid');
    return { file, identity };
  }

  async _verifyIdentity(identity, organizationId, robotId) {
    const session = await this.api.deviceSession(identity, { fresh: true });
    if (session.state !== 'active') return { state: session.state === 'unreachable' ? 'BLOCKED' : 'FAIL', detail: session.state === 'unreachable' ? 'server_unreachable' : 'edge_identity_rejected' };
    if (session.device.organizationId !== organizationId) return { state: 'FAIL', detail: 'edge_identity_wrong_school' };
    if (!session.device.robotId) return { state: 'FAIL', detail: 'edge_identity_not_bound_to_resource' };
    if (session.device.robotId !== robotId) return { state: 'FAIL', detail: 'edge_identity_wrong_resource' };
    return { state: 'PASS', detail: `active · ${session.device.name}` };
  }

  /** A NEW Edge identity for the target school. A School Admin registers it here; others paste a one-time code made on the Web. */
  async enrollIdentity({ organizationId, robotId, enrollmentCode, name } = {}) {
    const membership = this.api.requireSchool(organizationId);
    await this._target(organizationId, robotId);
    let code = String(enrollmentCode || '').trim();
    if (!code) {
      if (!membership.canManageDevices) throw new Error('enrollment_code_required');
      const label = String(name || '').trim().slice(0, 120) || `VISTA Lab Station ${this._stamp()}`;
      code = (await this.api.registerDevice(organizationId, { name: label, robotId })).enrollmentCode;
    }
    fs.mkdirSync(this._path('edge-identities'), { recursive: true, mode: 0o700 });
    let file = null, identity = null;
    try {
      // `file` is set only after OUR write succeeded: if the file already exists (flag 'wx' refuses) it belongs to an earlier enrolment of that device and must survive the failure.
      await this.api.enroll(code, (value) => {
        identity = value;
        const target = this._identityFile(value.deviceId);
        try { fs.writeFileSync(target, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); }
        catch (error) { throw new Error(error.code === 'EEXIST' ? 'edge_identity_already_exists' : error.message); }
        file = target;
      });
      const verdict = await this._verifyIdentity(identity, organizationId, robotId);
      if (verdict.state !== 'PASS') throw new Error(verdict.detail);
    } catch (error) {
      if (file) fs.rmSync(file, { force: true });                       // only the key written by this attempt
      throw error;
    }
    this.log({ event: 'setup_identity_enrolled', deviceId: identity.deviceId, organizationId });
    return { deviceId: identity.deviceId };
  }

  /**
   * An Edge identity that may be reused for this school and this Resource, or null. Only two places are looked at: the identity the station already uses and the ones
   * enrolled by Robot Setup. Each must be accepted by the server AND already belong to exactly this school and this Resource; an identity of another robot, or one that is
   * not bound to any Resource, is never reused. No file is written.
   */
  async findReusableIdentity({ organizationId, robotId }) {
    const now = this._configuration(this.configDir);
    const candidates = [];
    if (now.identity?.deviceId && now.execution?.identity) candidates.push({ identity: now.identity, current: true });
    for (const id of this.identities()) { try { candidates.push({ identity: this._loadIdentity(id).identity, current: false }); } catch { /* unusable file: not a candidate */ } }
    for (const { identity, current } of candidates) {
      let session;
      try { session = await this.api.deviceSession(identity, { fresh: true }); } catch { continue; }
      const device = session.state === 'active' ? session.device : null;
      if (device && device.organizationId === organizationId && device.robotId === robotId) return { deviceId: identity.deviceId, current };
    }
    return null;
  }

  /** Identities enrolled from this screen that are not the active one (so an enrolment is not lost if the wizard is closed). */
  identities() {
    let names = []; try { names = fs.readdirSync(this._path('edge-identities')); } catch { /* none yet */ }
    const active = this._configuration(this.configDir).deviceId;
    return names.map((n) => n.replace(/\.json$/, '')).filter((id) => UUID_RE.test(id) && id !== active);
  }

  // ---- the old device and its open work -----------------------------------------------------------------------------------------------------
  /** Asked BEFORE the old device is suspended, while it can still list what is approved for the current resource. */
  async checkSessions() {
    const now = this._configuration(this.configDir);
    let pending = 'unknown', count = 0;
    const session = now.identity ? await this.api.deviceSession(now.identity, { fresh: true }) : { state: 'missing' };
    if (session.state === 'active') {
      try { count = (await session.pending()).filter((e) => !e.robotId || e.robotId === now.robotId).length; pending = count ? 'some' : 'none'; } catch { /* stays unknown */ }
    }
    const labSession = await this._labSession(now);
    const previous = this.sessionCheck;
    if (pending !== 'unknown' || previous?.deviceId !== now.deviceId) this.sessionCheck = { deviceId: now.deviceId, pending, count, at: this.now() };
    this.sessionCheck.labSession = labSession;
    return { ...this.sessionCheck };
  }

  async _labSession(now) {
    if (!this.api.status().organizations.some((o) => o.organizationId === now.organizationId)) return 'unknown';
    try {
      const robot = (await this.api.resources(now.organizationId)).find((r) => r.robotId === now.robotId);
      return !robot ? 'unknown' : ['executing', 'in_lab_session'].includes(robot.usage) ? 'open' : 'none';
    } catch { return 'unknown'; }
  }

  /** Suspend is reversible. Revoke is never called. */
  async suspendCurrentDevice({ confirm } = {}) {
    if (confirm !== true) throw new Error('confirmation_required');
    if (await this.busyReason()) throw new Error('station_busy');
    const now = this._configuration(this.configDir);
    if (!this.api.requireSchool(now.organizationId).canManageDevices) throw new Error('device_permission_required');
    await this.api.setDeviceState(now.organizationId, now.deviceId, 'suspend');
    this.log({ event: 'setup_device_suspended', deviceId: now.deviceId });
    return { deviceId: now.deviceId, status: 'suspended' };
  }

  async resumeCurrentDevice({ confirm } = {}) {
    if (confirm !== true) throw new Error('confirmation_required');
    const now = this._configuration(this.configDir);
    if (!this.api.requireSchool(now.organizationId).canManageDevices) throw new Error('device_permission_required');
    await this.api.setDeviceState(now.organizationId, now.deviceId, 'resume');
    this.log({ event: 'setup_device_resumed', deviceId: now.deviceId });
    return { deviceId: now.deviceId, status: 'active' };
  }

  // ---- preflight and switching --------------------------------------------------------------------------------------------------------------
  async preflight(want = {}, { forApply = false } = {}) {
    const now = this._configuration(this.configDir), calibration = calibrationState(now.pair, now.record);
    const checks = [];
    const add = (id, label, ok, detail, state) => checks.push(check(id, label, state || (ok ? 'PASS' : 'FAIL'), detail));
    const overrides = this._overrides(), journal = this._journal(), busy = await this.busyReason();
    add('env_override', 'Không có biến môi trường ghi đè', !overrides.length, overrides.join(', ') || 'Station đọc đúng các file sẽ đổi');
    add('interrupted', 'Không có lần chuyển dở', !journal, journal ? 'Cần khôi phục trước' : 'OK');
    add('station_idle', 'Station đang rảnh', !busy, busy || 'Không có chương trình hay motor lease');
    add('usb_serial', 'Đúng USB serial của Follower', this._present(now.followerSerial), now.followerSerial || 'chưa cấu hình');
    add('calibration', 'Calibration còn nguyên', calibration.ok, calibration.ok ? 'SHA-256 khớp' : calibration.reason);
    add('joint_limits', 'Giới hạn khớp hợp lệ', calibration.ok && calibration.jointsOk, calibration.jointsError || 'Không thay đổi');
    add('runtime', 'Edge runtime hiện có', this.current().runtime.available, now.execution?.agentDir || 'không thấy');
    // An Edge Device bound to no Resource is shown nothing and can claim nothing (SEC-1), so leaving it active is harmless. It may be the identity the
    // Simulation Edge of this computer also uses, which must keep running.
    const old = now.identity ? await this.api.deviceSession(now.identity, { fresh: true }) : { state: 'inactive' };
    const oldUnbound = old.state === 'active' && Boolean(old.device) && !old.device.robotId;
    // Same Resource, new Edge identity: allowed when the old one cannot receive anything any more, because it is bound to no Resource or because
    // the server refuses it (withdrawn or suspended, e.g. after "Change robot" issued a new code). Nothing moves to another Resource.
    const sameResource = want.robotId === now.robotId && want.organizationId === now.organizationId && want.deviceId !== now.deviceId;
    // The identity file the station points at is gone (deleted or never written): nothing can authenticate with it, so it cannot receive anything either.
    const identityGone = Boolean(now.execution?.identity) && !now.identity;
    const repair = sameResource && (oldUnbound || identityGone || (Boolean(now.identity) && old.state === 'inactive'));
    add('target_differs', 'Đích khác binding hiện tại', repair || (Boolean(want.robotId) && want.robotId !== now.robotId && want.deviceId !== now.deviceId),
      repair ? 'Cùng Resource: chỉ thay Edge identity cũ không còn nhận lệnh' : 'Resource và Edge Device đều phải mới');

    let robot = null, authorized = ['FAIL', 'school_not_authorized'];
    try { this.api.requireSchool(want.organizationId); authorized = ['PASS', 'Tài khoản Setup có quyền robot.control']; } catch (error) { authorized = ['FAIL', error.message]; }
    checks.push(check('school_authorization', 'Quyền ở trường đích', ...authorized));
    if (authorized[0] === 'PASS') {
      try { robot = await this._target(want.organizationId, want.robotId);
        // The server calls a Resource "executing" as soon as one approved program WAITS for it. On the station's own Resource that is the very work
        // this station has to receive; only a move to another Resource is refused.
        const usable = robot.adminState === 'available' && (robot.robotId === now.robotId || robot.usage !== 'executing');
        add('target_resource', 'Resource đích được cấp và không bận', usable, `${robot.name} · ${robot.adminState} · ${robot.usage}`);
      } catch (error) { add('target_resource', 'Resource đích được cấp và không bận', false, error.message, error.message === 'server_unreachable' ? 'BLOCKED' : 'FAIL'); }
    } else add('target_resource', 'Resource đích được cấp và không bận', false, 'cần quyền ở trường đích', 'BLOCKED');

    try {
      const verdict = await this._verifyIdentity(this._loadIdentity(want.deviceId).identity, want.organizationId, want.robotId);
      add('new_identity', 'Edge identity mới hợp lệ', verdict.state === 'PASS', verdict.detail, verdict.state);
    } catch (error) { add('new_identity', 'Edge identity mới hợp lệ', false, error.message); }

    const labSession = await this._labSession(now);
    let pending = 'unknown';
    const cached = this.sessionCheck;
    if (cached && cached.deviceId === now.deviceId && this.now() - cached.at <= SESSION_CHECK_VALID_MS) pending = cached.pending;
    if (old.state === 'active') { try { pending = (await old.pending()).some((e) => !e.robotId || e.robotId === now.robotId) ? 'some' : 'none'; } catch { /* keep */ } }
    const unverified = pending === 'unknown' || labSession === 'unknown';
    const acknowledged = want.acknowledgeSessionsUnverified === true;
    if (repair) add('current_sessions', 'Session/job của Resource cũ đã dừng', true, 'Không chuyển Resource: lệnh đã duyệt và Lab Session giữ nguyên');
    else if (pending === 'some' || labSession === 'open') add('current_sessions', 'Session/job của Resource cũ đã dừng', false, pending === 'some' ? 'Còn lệnh đã duyệt đang chờ' : 'Lab Session hoặc lệnh còn mở trên Resource cũ');
    else add('current_sessions', 'Session/job của Resource cũ đã dừng', !unverified || acknowledged, unverified ? (acknowledged ? 'Người vận hành xác nhận đã dừng (không tự kiểm được)' : 'Không tự kiểm được: cần xác nhận thủ công') : 'Không còn lệnh chờ hay Lab Session');
    if (oldUnbound) add('old_device', 'Edge Device cũ đã tạm ngưng', true, 'Không gắn Resource nên không nhận được lệnh: giữ nguyên, không cần tạm ngưng');
    else add('old_device', 'Edge Device cũ đã tạm ngưng', old.state === 'inactive', { active: 'Còn active: tạm ngưng (Suspend) trước, không Revoke', inactive: 'Máy chủ không còn chấp nhận', unreachable: 'Không kiểm được vì mất mạng' }[old.state], old.state === 'unreachable' ? 'BLOCKED' : undefined);

    if (forApply) add('confirmation', 'Xác nhận của chủ sở hữu/người vận hành', want.confirmSerial === now.followerSerial && Boolean(String(want.approvedBy || '').trim()), 'Nhập đúng serial Follower và tên người phê duyệt');
    return { ok: checks.every((c) => c.state === 'PASS'), checks, robot, needsAcknowledgement: !repair && unverified && pending !== 'some' && labSession !== 'open' };
  }

  _saveProfile(name, files, meta, extra = {}) {
    const folder = this._path('profiles', name);
    fs.mkdirSync(this._path('profiles'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(folder, { mode: 0o700 });                              // never overwrites an existing profile
    for (const [file, data] of Object.entries({ ...files, ...extra, ...(meta ? { 'meta.json': toJson(meta) } : {}) })) this.writeFile(path.join(folder, file), data);
    return folder;
  }

  _freshName(prefix) {
    let name = `${prefix}-${this._stamp()}`;
    for (let n = 2; fs.existsSync(this._path('profiles', name)); n += 1) name = `${prefix}-${this._stamp()}-${n}`;
    return name;
  }

  /** The profile that holds the current bytes, creating a backup when there is none. */
  _backup() {
    const existing = this._matchingProfile();
    if (existing) return existing;
    const now = this._configuration(this.configDir);
    const files = Object.fromEntries(ACTIVE.map((name) => [name, fs.readFileSync(this._path(name))]));
    const snapshot = recordFile(now.execution) ? readBytes(recordFile(now.execution)) : null;
    const name = this._freshName('backup');
    this._saveProfile(name, files, { robotId: now.robotId, organizationId: now.organizationId, deviceId: now.deviceId, createdAt: new Date(this.now()).toISOString() },
      snapshot ? { 'commissioning.snapshot.json': snapshot } : {});
    return name;
  }

  _copyProfile(name) { for (const file of ACTIVE) this.writeFile(this._path(file), fs.readFileSync(this._path('profiles', name, file))); }

  /** Journaled replacement of the active files; any failure puts the previous profile back. */
  _switch(from, to) {
    this.writeFile(this._path(JOURNAL), toJson({ from, to }));
    try {
      this._copyProfile(to);
      fs.rmSync(this._path(JOURNAL));
    } catch (error) {
      this.log({ event: 'setup_switch_failed', from, to, reason: error.message });
      try { this._copyProfile(from); fs.rmSync(this._path(JOURNAL)); } catch { throw new Error('switch_failed_rollback_incomplete'); }
      throw new Error('switch_failed_rolled_back');
    }
  }

  /** Run at start-up: an unfinished switch (crash, power loss) goes back to where it came from. */
  recover() {
    const journal = this._journal();
    if (!journal) return { recovered: false };
    try {
      if (!PROFILE_RE.test(journal.from || '') || !ACTIVE.every((f) => fs.existsSync(this._path('profiles', journal.from, f)))) throw new Error('backup_missing');
      this._copyProfile(journal.from);
      fs.rmSync(this._path(JOURNAL));
      this.log({ event: 'setup_switch_recovered', profile: journal.from });
      return { recovered: true, profile: journal.from };
    } catch (error) { return { recovered: false, error: error.message }; }
  }

  async _exclusive(work) {
    if (this.working) throw new Error('setup_operation_running');
    this.working = true;
    try { return await work(); } finally { this.working = false; }
  }

  apply(want = {}) {
    return this._exclusive(async () => {
      if (this._journal()) throw new Error('preflight_failed:interrupted');
      const { file: identityFile } = this._loadIdentity(want.deviceId);
      const report = await this.preflight(want, { forApply: true });
      if (!report.ok) throw new Error(`preflight_failed:${report.checks.filter((c) => c.state !== 'PASS').map((c) => c.id).join(',')}`);
      if (await this.busyReason()) throw new Error('station_busy');       // it can have changed while the server was being asked
      const now = this._configuration(this.configDir);
      const previousProfile = this._backup();
      const name = this._freshName(`r-${want.robotId.slice(0, 8)}`);
      const folder = this._path('profiles', name);
      const execution = { ...now.execution, identity: identityFile, boundRobotId: want.robotId };
      delete execution.commissioning; delete execution.commissioningRecord;   // physical execution is off until it is enabled on purpose
      if (now.record) execution.commissioningRecord = path.join(folder, 'commissioning.json');
      const meta = { robotId: want.robotId, organizationId: want.organizationId, deviceId: want.deviceId, robotName: report.robot?.name || null, serialNo: report.robot?.serialNo || null,
        schoolName: report.robot?.schoolName || null, createdAt: new Date(this.now()).toISOString() };
      this._saveProfile(name, { 'execution.json': toJson(execution), 'so101-pair.json': toJson({ ...now.pair, operatorOrganizationId: want.organizationId }) }, meta,
        // calibration file, SHA-256 and joint limits are carried over unchanged
        now.record ? { 'commissioning.json': toJson({ ...now.record, robotId: want.robotId, ownerApprovedBy: String(want.approvedBy).trim().slice(0, 120) }) } : {});
      this._switch(previousProfile, name);
      this.sessionCheck = null;
      this.log({ event: 'setup_binding_applied', profile: name, previousProfile, robotId: want.robotId });
      const after = this.current().binding;
      return { profile: name, previousProfile, verified: after.robotId === want.robotId && after.deviceId === want.deviceId && after.organizationId === want.organizationId && after.profile === name };
    });
  }

  restore({ profile, confirmSerial, acknowledgeUnverified } = {}) {
    return this._exclusive(async () => {
      if (!PROFILE_RE.test(String(profile || ''))) throw new Error('profile_invalid');
      const folder = this._path('profiles', profile);
      if (!ACTIVE.every((f) => fs.existsSync(path.join(folder, f)))) throw new Error('profile_missing');
      if (this._overrides().length) throw new Error('env_override');
      if (this._journal()) throw new Error('interrupted');
      if (await this.busyReason()) throw new Error('station_busy');
      const now = this._configuration(this.configDir), target = this._configuration(folder);
      if (!this.api.status().organizations.some((o) => [now.organizationId, target.organizationId].includes(o.organizationId))) throw new Error('setup_sign_in_required');
      if (!confirmSerial || confirmSerial !== now.followerSerial || confirmSerial !== target.followerSerial) throw new Error('serial_confirmation_mismatch');
      if (!this._present(confirmSerial)) throw new Error('follower_not_detected');
      const snapshot = readBytes(path.join(folder, 'commissioning.snapshot.json'));
      if (snapshot && !readBytes(recordFile(target.execution))?.equals(snapshot)) throw new Error('commissioning_changed');
      const calibration = calibrationState(target.pair, target.record);
      if (!calibration.ok || (recordFile(target.execution) && !target.record)) throw new Error(calibration.reason || 'commissioning_missing');
      if (!target.identity) throw new Error('edge_identity_missing');
      if (now.identity && now.deviceId !== target.deviceId) {
        const session = await this.api.deviceSession(now.identity, { fresh: true });
        if (session.state === 'active') throw new Error('new_device_still_active');
        if (session.state === 'unreachable' && acknowledgeUnverified !== true) throw new Error('new_device_unverified');
      }
      if (await this.busyReason()) throw new Error('station_busy');
      this._switch(this._backup(), profile);
      this.sessionCheck = null;
      const restored = await this.api.deviceSession(target.identity, { fresh: true });
      this.log({ event: 'setup_binding_restored', profile });
      return { profile, deviceState: restored.state };
    });
  }

  // ---- STOP evidence and physical execution -----------------------------------------------------------------------------------------------
  _evidence(now) { return (readJson(this._path(EVIDENCE)) || {})[`${now.deviceId}:${now.robotId}`] || null; }

  /** Called with every finished program run. Only a run of the BOUND resource that really ended STOPPED counts. */
  recordRun(last) {
    const now = this._configuration(this.configDir);
    if (last?.state !== 'STOPPED' || !now.robotId || last.program?.robotId !== now.robotId || this._evidence(now)) return;
    this.writeFile(this._path(EVIDENCE), toJson({ ...(readJson(this._path(EVIDENCE)) || {}), [`${now.deviceId}:${now.robotId}`]: new Date(this.now()).toISOString() }));
  }

  /** The owner's one confirmed action: turns physical execution on for a switched binding. No STOP test is required first. Every physical run still needs the torque-off pose check and the Operator's confirmation. */
  enablePhysical({ confirmSerial } = {}) {
    return this._exclusive(async () => {
      const now = this._configuration(this.configDir);
      if (await this.busyReason()) throw new Error('station_busy');
      if (this._journal() || this._overrides().length) throw new Error('station_not_switchable');
      this.api.requireSchool(now.organizationId);
      if (now.execution?.commissioning) throw new Error('physical_already_enabled');
      if (!confirmSerial || confirmSerial !== now.followerSerial) throw new Error('serial_confirmation_mismatch');
      if (!this._present(now.followerSerial)) throw new Error('follower_not_detected');
      if (!now.record || now.record.robotId !== now.robotId || now.record.followerSerial !== now.followerSerial) throw new Error('commissioning_record_mismatch');
      const calibration = calibrationState(now.pair, now.record);
      if (!calibration.ok || !calibration.jointsOk) throw new Error(calibration.reason || 'joint_limits_invalid');
      const profile = this._matchingProfile();
      if (!profile) throw new Error('profile_missing');
      const execution = { ...now.execution, commissioning: now.execution.commissioningRecord };
      delete execution.commissioningRecord;
      const saved = this._path('profiles', profile, 'execution.json'), previous = fs.readFileSync(saved);
      this.writeFile(saved, toJson(execution));
      try { this.writeFile(this._path('execution.json'), toJson(execution)); }
      catch (error) { this.writeFile(saved, previous); throw error; }
      this.log({ event: 'setup_physical_enabled', robotId: now.robotId });
      return { physicalEnabled: true };
    });
  }
}

module.exports = { StationBinding, atomicWrite, calibrationState, ACTIVE, OVERRIDES };
