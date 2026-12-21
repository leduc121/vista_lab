'use strict';
/**
 * The Education API calls Robot Setup needs, and nothing else.
 *  - The SETUP sign-in is separate from the Operator session: the Operator is pinned to the school the station already serves, so an account of the
 *    school being switched TO could never use it. It authorizes configuration only; it never arms or moves anything. The token stays in memory.
 *  - Device calls use the device's own Ed25519 key. The private key signs locally and is never sent.
 *  - There is deliberately no revoke and no delete call.
 */
const crypto = require('node:crypto');
const { trustedBase } = require('./api');

const STAFF_ROLES = Object.freeze(['instructor', 'school_admin']);
const MANAGE = 'education.devices.manage';
const USABLE_OWNERSHIP = ['assigned', 'unconfirmed'];

/**
 * The Operator's approved-programs queue: EVERY page of GET /devices/me/robot-executions (keyset cursor), not just the first. A class with more approvals
 * than one page used to show only the first ones. Rows repeated across pages are kept once; the page count is bounded so a misbehaving server cannot loop forever.
 */
/** This station knows both kinds of approved program. A server (or Edge client) that does not know the parameter simply sends assignments, as before. */
const QUEUE_SOURCES = 'ASSIGNMENT,CODING_STUDIO';
const QUEUE_PAGE_SIZE = 50;
const QUEUE_MAX_PAGES = 40;
async function readApprovedQueue(request, url) {
  const seen = new Map();
  let cursor = null;
  for (let page = 0; page < QUEUE_MAX_PAGES; page += 1) {
    const query = `limit=${QUEUE_PAGE_SIZE}&sources=${QUEUE_SOURCES}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const data = await request(`${url}?${query}`);
    for (const execution of data.executions || []) if (execution && execution.id && !seen.has(execution.id)) seen.set(execution.id, execution);
    cursor = data.nextCursor || null;
    if (!cursor) break;
  }
  return [...seen.values()];
}

class StationApi {
  constructor({ getConfig, fetchImpl = (...a) => fetch(...a), now = () => Date.now() }) {
    this.getConfig = getConfig; this.fetchImpl = fetchImpl; this.now = now; this.session = null;
  }

  base() { return trustedBase(String(this.getConfig().educationApi || '').replace(/\/+$/, ''), '/api/v1', 'VISTA_EDUCATION_API'); }

  async _request(url, { method = 'GET', token, body, headers = {} } = {}) {
    let response;
    try {
      response = await this.fetchImpl(url, { method, redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}) });
    } catch { throw new Error('server_unreachable'); }
    const data = await response.json().catch(() => null);
    if (!response.ok) { const error = new Error(`api_error:${response.status}`); error.status = response.status; throw error; }
    return data;
  }

  // ---- setup account ------------------------------------------------------------------------------------------------------------------------
  async login({ email, password } = {}) {
    if (typeof email !== 'string' || !/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email) || typeof password !== 'string' || !password || password.length > 256) throw new Error('setup_credentials_invalid');
    const cfg = this.getConfig();
    if (!cfg.supabaseAnonKey) throw new Error('setup_auth_not_configured');
    this.logout();
    let data;
    try { data = await this._request(`${trustedBase(cfg.supabaseUrl, '', 'VISTA_SUPABASE_URL')}/auth/v1/token?grant_type=password`, { method: 'POST', body: { email, password }, headers: { apikey: cfg.supabaseAnonKey } }); }
    catch (error) { throw new Error(error.message === 'server_unreachable' ? 'server_unreachable' : 'setup_login_denied'); }
    if (typeof data?.access_token !== 'string') throw new Error('setup_login_denied');
    const expiresAt = Number.isFinite(data.expires_at) ? data.expires_at * 1000 : this.now() + (Number(data.expires_in) || 0) * 1000;
    const permissions = await this._request(`${this.base()}/me/permissions`, { token: data.access_token });
    const organizations = this._organizations(permissions);
    if (!organizations.length) throw new Error('setup_access_denied');
    this.session = { token: data.access_token, refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null, expiresAt, email, organizations };
    return this.status();
  }

  /** Continue an Operator session that is already verified: same school and permission filter as a password sign-in, asked from the server again. Memory only. */
  async adopt({ token, refreshToken = null, expiresAt, email = null, permissions: justAsked = null } = {}) {
    if (!token || !(expiresAt > this.now())) throw new Error('setup_sign_in_required');
    // `justAsked`: the server's answer for this very token a moment ago (main process only, never from the renderer)
    const permissions = justAsked || await this._request(`${this.base()}/me/permissions`, { token });
    const organizations = this._organizations(permissions);
    if (!organizations.length) throw new Error('setup_access_denied');
    this.session = { token, refreshToken, expiresAt, email, organizations };
    return this.status();
  }

  /** The signed-in session, for the main process only (never sent over IPC): it becomes the Operator session when the dashboard opens. */
  handover() {
    if (!this.status().signedIn) return null;
    const { token, refreshToken, expiresAt, email } = this.session;
    return { token, refreshToken, expiresAt, email };
  }

  _organizations(permissions) {
    return (Array.isArray(permissions?.memberships) ? permissions.memberships : [])
      .filter((m) => m?.status === 'active' && STAFF_ROLES.includes(m.roleCode) && m.permissionCodes?.includes('robot.control'))
      .map((m) => ({ organizationId: m.organizationId, roleCode: m.roleCode, canManageDevices: m.permissionCodes.includes(MANAGE) }));
  }

  logout() { this.session = null; return this.status(); }

  status() {
    if (this.session && this.now() >= this.session.expiresAt) this.session = null;
    return this.session ? { signedIn: true, email: this.session.email, organizations: this.session.organizations.map((o) => ({ ...o })) } : { signedIn: false, email: null, organizations: [] };
  }

  /** The membership that authorizes a school, or a refusal. */
  requireSchool(organizationId) {
    if (!this.status().signedIn) throw new Error('setup_sign_in_required');
    const found = this.session.organizations.find((o) => o.organizationId === organizationId);
    if (!found) throw new Error('school_not_authorized');
    return found;
  }

  async _user(route, options) {
    if (!this.status().signedIn) throw new Error('setup_sign_in_required');
    try { return await this._request(`${this.base()}${route}`, { ...options, token: this.session.token }); }
    catch (error) {
      if (error.status === 401) { this.logout(); throw new Error('setup_session_expired'); }
      throw error;
    }
  }

  /** Robot resources of one school as this account is allowed to see them. School Admin: the school list; Instructor: their classrooms' robots. */
  async resources(organizationId) {
    this.requireSchool(organizationId);
    const id = encodeURIComponent(organizationId);
    // The school list is a School Administrator route: asking it as an Instructor is always refused, so it is not asked. The server decides either way.
    if (this.session.organizations.some((o) => o.organizationId === organizationId && o.roleCode === 'school_admin')) try {
      const robots = await this._user(`/education-admin/organizations/${id}/robots`);
      return robots.map((r) => ({ robotId: r.id, name: r.name, serialNo: r.serialNo, schoolName: r.school?.name || null, ownership: r.ownership,
        entitled: USABLE_OWNERSHIP.includes(r.ownership), adminState: r.adminState, usage: r.usage }));
    } catch (error) { if (![403, 404].includes(error.status)) throw error; }
    const classrooms = (await this._user('/me/teaching-classrooms')).filter((c) => c.organization_id === organizationId);
    const found = new Map();
    // the classrooms are independent reads: a few at a time instead of one after another, merged in the classroom order
    const listed = [];
    for (let i = 0; i < classrooms.length; i += 6) listed.push(...await Promise.all(classrooms.slice(i, i + 6).map((c) => this._user(`/classrooms/${encodeURIComponent(c.id)}/lab-robots`))));
    for (const [index, classroom] of classrooms.entries()) {
      for (const r of listed[index]) {
        const previous = found.get(r.robotId);
        found.set(r.robotId, { robotId: r.robotId, name: r.name, serialNo: r.serialNo, schoolName: classroom.organization_name || null, ownership: null,
          entitled: Boolean(r.entitled), adminState: r.operationalStatus === 'available' || !r.operationalStatus ? 'available' : r.operationalStatus,
          usage: r.labSessionId || previous?.usage === 'in_lab_session' ? 'in_lab_session' : 'allocated' });
      }
    }
    return [...found.values()];
  }

  devices(organizationId) { this.requireSchool(organizationId); return this._user(`/education-admin/organizations/${encodeURIComponent(organizationId)}/devices`); }
  registerDevice(organizationId, { name, robotId }) {
    this.requireSchool(organizationId);
    return this._user(`/education-admin/organizations/${encodeURIComponent(organizationId)}/devices`, { method: 'POST', body: { name, deviceKind: 'edge_runtime', robotId } });
  }
  /** `action` is suspend or resume only: both are reversible. */
  setDeviceState(organizationId, deviceId, action) {
    this.requireSchool(organizationId);
    if (!['suspend', 'resume'].includes(action)) throw new Error('device_action_invalid');
    return this._user(`/education-admin/organizations/${encodeURIComponent(organizationId)}/devices/${encodeURIComponent(deviceId)}/${action}`,
      { method: 'POST', body: action === 'suspend' ? { reason: 'Robot Setup: station resource switch' } : {} });
  }

  // ---- device identity ----------------------------------------------------------------------------------------------------------------------
  /** Enrolment with a new key. `save(identity)` must persist the private key BEFORE the server is told the public key. */
  async enroll(enrollmentCode, save) {
    const base = this.base();
    if (typeof enrollmentCode !== 'string' || !/^[A-Za-z0-9_-]{24,80}$/.test(enrollmentCode)) throw new Error('enrollment_code_invalid');
    let start;
    try { start = await this._request(`${base}/devices/enroll/start`, { method: 'POST', body: { enrollmentCode } }); }
    catch (error) { throw new Error(error.status === 404 || error.status === 400 ? 'enrollment_code_invalid' : error.message); }
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const identity = { apiBase: base, deviceId: start.deviceId, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    save(identity);
    const signature = crypto.sign(null, Buffer.from(`vista-device-enroll:v1:${start.deviceId}:${start.nonce}`), privateKey).toString('base64url');
    await this._request(`${base}/devices/enroll/complete`, { method: 'POST', body: { deviceId: start.deviceId, nonce: start.nonce, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'), signature } });
    return identity.deviceId;
  }

  /**
   * What the server says about a device identity, using that identity's key:
   * `active` (with its record), `inactive` (the server refuses it: suspended, revoked or wrong key) or `unreachable`.
   */
  async deviceSession(identity, { fresh = false } = {}) {
    const cacheKey = `${identity?.deviceId}:${crypto.createHash('sha256').update(String(identity?.privateKeyPem || '')).digest('hex').slice(0, 16)}`;   // another key for the same device never reuses a token
    try {
      const base = trustedBase(String(identity.apiBase || '').replace(/\/+$/, ''), '/api/v1', 'device apiBase');
      const cache = this.deviceTokens || (this.deviceTokens = new Map());
      let accessToken = null, device = null;
      // P2-4: the device ACCESS token (15 min, memory only) is reused so that every guarded call does not spend two of the device's few authentications per minute.
      // This caches no authorization: /devices/me is asked every time and the server re-reads the device (status, credential version, school) on each request.
      const cached = fresh ? null : cache.get(cacheKey);   // Setup (enrol / apply / acceptance) always proves possession of the key afresh
      if (cached && cached.expiresAt > this.now()) {
        try { device = await this._request(`${base}/devices/me`, { token: cached.token }); accessToken = cached.token; }
        catch (error) { cache.delete(cacheKey); if (error.status !== 401) throw error; }
      }
      if (!device) {
        const challenge = await this._request(`${base}/devices/auth/challenge`, { method: 'POST', body: { deviceId: identity.deviceId } });
        const signature = crypto.sign(null, Buffer.from(`vista-device-auth:v1:${identity.deviceId}:${challenge.nonce}`), crypto.createPrivateKey(identity.privateKeyPem)).toString('base64url');
        const issued = await this._request(`${base}/devices/auth/token`, { method: 'POST', body: { deviceId: identity.deviceId, nonce: challenge.nonce, signature } });
        accessToken = issued.accessToken;
        cache.set(cacheKey, { token: accessToken, expiresAt: this.now() + Math.max(0, (Number(issued.expiresIn) || 0) - 60) * 1000 });
        device = await this._request(`${base}/devices/me`, { token: accessToken });
      }
      return { state: 'active', device,
        labSession: (operatorToken) => this._request(`${base}/devices/me/robot-executions/lab-session?sources=${QUEUE_SOURCES}`, { token: accessToken, headers: { 'X-Operator-Token': operatorToken } }),
        history: (operatorToken) => this._request(`${base}/devices/me/robot-executions/history?sources=${QUEUE_SOURCES}`, { token: accessToken, headers: { 'X-Operator-Token': operatorToken } }),
        rerun: (operatorToken, id) => this._request(`${base}/devices/me/robot-executions/${encodeURIComponent(id)}/rerun`, { method: 'POST', token: accessToken, body: {}, headers: { 'X-Operator-Token': operatorToken } }),
        pending: () => readApprovedQueue((url) => this._request(url, { token: accessToken }), `${base}/devices/me/robot-executions`) };
    } catch (error) {
      this.deviceTokens?.delete(cacheKey);
      if (error.status === 401) return { state: 'inactive' };
      // a refusal because of the rate limit is told apart from a dead server; BOTH stay fail-closed and nothing is retried here
      return { state: 'unreachable', reason: error.status === 429 ? 'rate_limited' : 'unreachable' };
    }
  }
}

module.exports = { StationApi, STAFF_ROLES, readApprovedQueue };
