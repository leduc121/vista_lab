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
    const organizations = (Array.isArray(permissions?.memberships) ? permissions.memberships : [])
      .filter((m) => m?.status === 'active' && STAFF_ROLES.includes(m.roleCode) && m.permissionCodes?.includes('robot.control'))
      .map((m) => ({ organizationId: m.organizationId, roleCode: m.roleCode, canManageDevices: m.permissionCodes.includes(MANAGE) }));
    if (!organizations.length) throw new Error('setup_access_denied');
    this.session = { token: data.access_token, expiresAt, email, organizations };
    return this.status();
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
    try {
      const robots = await this._user(`/education-admin/organizations/${id}/robots`);
      return robots.map((r) => ({ robotId: r.id, name: r.name, serialNo: r.serialNo, schoolName: r.school?.name || null, ownership: r.ownership,
        entitled: USABLE_OWNERSHIP.includes(r.ownership), adminState: r.adminState, usage: r.usage }));
    } catch (error) { if (![403, 404].includes(error.status)) throw error; }
    const classrooms = (await this._user('/me/teaching-classrooms')).filter((c) => c.organization_id === organizationId);
    const found = new Map();
    for (const classroom of classrooms) {
      for (const r of await this._user(`/classrooms/${encodeURIComponent(classroom.id)}/lab-robots`)) {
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
  async deviceSession(identity) {
    try {
      const base = trustedBase(String(identity.apiBase || '').replace(/\/+$/, ''), '/api/v1', 'device apiBase');
      const challenge = await this._request(`${base}/devices/auth/challenge`, { method: 'POST', body: { deviceId: identity.deviceId } });
      const signature = crypto.sign(null, Buffer.from(`vista-device-auth:v1:${identity.deviceId}:${challenge.nonce}`), crypto.createPrivateKey(identity.privateKeyPem)).toString('base64url');
      const { accessToken } = await this._request(`${base}/devices/auth/token`, { method: 'POST', body: { deviceId: identity.deviceId, nonce: challenge.nonce, signature } });
      const device = await this._request(`${base}/devices/me`, { token: accessToken });
      return { state: 'active', device, pending: async () => (await this._request(`${base}/devices/me/robot-executions`, { token: accessToken })).executions };
    } catch (error) {
      return { state: error.status === 401 ? 'inactive' : 'unreachable' };
    }
  }
}

module.exports = { StationApi, STAFF_ROLES };
