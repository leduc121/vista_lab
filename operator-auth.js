'use strict';
/**
 * Operator mode: an authorization session that is INDEPENDENT of the Student session (api.js).
 *  - Signs in through Supabase Auth (password grant, anon key only — anon key only, no privileged key). The password is used for one request and never stored.
 *  - The access token is kept in memory only (never written to disk, never handed to the renderer or to the Student API client).
 *  - Authorization is decided by the Education API (`GET /me/permissions`, which validates the JWT): exact permission code `robot.control`,
 *    in an ACTIVE membership of the organisation pinned in so101-pair.json (`operatorOrganizationId`) whose role is an allow-listed STAFF role
 *    (`operatorRoleCodes`, default instructor + school_admin).
 *  - The Supabase refresh token (memory only) renews the access token shortly before expiry; every refresh is followed by a fresh permission check. A failed refresh fails closed. A Student holds robot.control in production too — the role allow-list is what keeps Students out.
 *    `robot.manage` and `learning.experiment.execute` NEVER satisfy it.
 *  - It is re-verified on a timer and at every guarded operation; token expiry, logout, lost permission or a changed organisation revoke it
 *    (onRevoked fires so the station can stop motion and disarm).
 */
const { trustedBase } = require('./api');

const { normalizeSyncModel } = require('./ai-model-sync');
const REQUIRED = 'robot.control';

const DEFAULT_OPERATOR_ROLES = Object.freeze(['instructor', 'school_admin']);

/** Pure decision. `allowedRoles` is an allow-list of staff role codes; `student` can never be on it, even if the role carries robot.control. */
function evaluatePermissions(perms, requiredOrganizationId, allowedRoles = DEFAULT_OPERATOR_ROLES) {
  // A system-wide `robot.control` is deliberately NOT accepted: a global grant says nothing about THIS school's robots. Only an active membership
  // of the pinned organization counts.
  const memberships = Array.isArray(perms?.memberships) ? perms.memberships : [];
  const withPerm = memberships.filter((m) => Array.isArray(m?.permissionCodes) && m.permissionCodes.includes(REQUIRED));
  if (!withPerm.length) return { ok: false, reason: 'missing_robot_control' };
  const roles = (Array.isArray(allowedRoles) ? allowedRoles : DEFAULT_OPERATOR_ROLES).filter((r) => r !== 'student');
  const staff = withPerm.filter((m) => roles.includes(m.roleCode));
  if (!staff.length) return { ok: false, reason: 'role_not_operator' };
  if (!requiredOrganizationId) return { ok: false, reason: 'organization_not_configured' };
  const hit = staff.find((m) => m.status === 'active' && m.organizationId === requiredOrganizationId);
  return hit ? { ok: true, scope: 'organization', organizationId: hit.organizationId } : { ok: false, reason: 'wrong_organization_or_inactive' };
}

/** One registry row as the Desktop shows it. `usable` is the only "may be used" state: registered or READY alone is not enough. */
function normalizeSchoolModel(row) {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string') return null;
  const text = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : null);
  const status = text(row.status, 20);
  const validation = row.validation && typeof row.validation === 'object' ? row.validation : {};
  return {
    id: row.id, catalogKey: text(row.catalogKey), name: text(row.name), version: text(row.version), source: text(row.source), license: text(row.license, 600),
    robotType: text(row.robotType), runtime: text(row.runtime), status, active: row.active === true, usable: row.active === true && status === 'READY',
    inferenceVerified: validation.inferenceVerified === true, checksumMatches: validation.checksumMatches === true,
    createdAt: text(row.createdAt, 40), updatedAt: text(row.updatedAt, 40),
  };
}

class OperatorAuth {
  constructor({ getConfig, getOrganizationId = () => null, getAllowedRoles = () => DEFAULT_OPERATOR_ROLES, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), recheckMs = 15000, refreshSkewMs = 120000, onRevoked = () => {}, onSession = () => {}, onRefreshRejected = () => {}, log = () => {} }) {
    Object.assign(this, { getConfig, getOrganizationId, getAllowedRoles, fetchImpl, now, recheckMs, refreshSkewMs, onRevoked, onSession, onRefreshRejected, log });
    this.session = null;       // { token, refreshToken, expiresAt } — memory only; the refresh token is never logged, persisted or returned by status()
    this._refreshing = null;
    this.verified = null;      // { at, ok, reason, organizationId, scope }
    this.timer = null;
  }

  _revoke(reason) {
    const had = Boolean(this.session);
    this.session = null; this.verified = { at: this.now(), ok: false, reason };
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (had) { this.log({ event: 'operator_revoked', reason }); try { this.onRevoked(reason); } catch { /* revocation must not throw */ } }
  }

  async login({ email, password }) {
    if (typeof email !== 'string' || !/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(email) || typeof password !== 'string' || !password || password.length > 256) throw new Error('operator_credentials_invalid');
    const cfg = this.getConfig();
    if (!cfg.supabaseAnonKey) throw new Error('operator_auth_not_configured');
    const url = `${trustedBase(cfg.supabaseUrl, '', 'VISTA_SUPABASE_URL')}/auth/v1/token?grant_type=password`;
    let data;
    try {
      const r = await this.fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', apikey: cfg.supabaseAnonKey }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(10000) });
      data = await r.json().catch(() => ({}));
      if (!r.ok || typeof data.access_token !== 'string') throw new Error('x');
    } catch { throw new Error('operator_login_denied'); }
    this._revoke('relogin'); // drop any previous operator before adopting the new token
    const expiresAt = Number.isFinite(data.expires_at) ? data.expires_at * 1000 : this.now() + (Number(data.expires_in) || 0) * 1000;
    return this._accept({ token: data.access_token, refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null, expiresAt, email });
  }

  /** Continue a session signed in by Robot Setup (main process only). It passes exactly the same Operator check as a password sign-in. */
  async adopt({ token, refreshToken = null, expiresAt, email = null } = {}) {
    if (typeof token !== 'string' || !token || !(expiresAt > this.now())) throw new Error('operator_login_denied');
    this._revoke('relogin');
    return this._accept({ token, refreshToken, expiresAt, email });
  }

  async _accept(session) {
    this.session = session;
    this.onSession({ ...session });
    await this.verify(true);
    if (!this.verified?.ok) { const reason = this.verified?.reason || 'denied'; this._revoke(reason); throw new Error(`operator_access_denied:${reason}`); }
    this.timer = setInterval(() => { this.verify(true).catch(() => {}); }, this.recheckMs); this.timer.unref?.();
    this.log({ event: 'operator_authorized', scope: this.verified.scope });
    return this.status();
  }

  /** Supabase refresh-token grant (anon key only). Rotates both tokens. Any failure revokes (fail closed); the caller must sign in again. Never re-arms motors. */
  _refresh() {
    if (this._refreshing) return this._refreshing;
    const sess = this.session;
    this._refreshing = (async () => {
      try {
        if (!sess?.refreshToken) throw new Error('no_refresh_token');
        const cfg = this.getConfig();
        const url = `${trustedBase(cfg.supabaseUrl, '', 'VISTA_SUPABASE_URL')}/auth/v1/token?grant_type=refresh_token`;
        const r = await this.fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', apikey: cfg.supabaseAnonKey }, body: JSON.stringify({ refresh_token: sess.refreshToken }), signal: AbortSignal.timeout(8000) });
        const data = await r.json().catch(() => ({}));
        if ([400, 401, 403].includes(r.status)) this.onRefreshRejected();
        if (!r.ok || typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string') throw new Error('refresh_denied');
        if (this.session !== sess) return false; // logged out / re-logged in while refreshing: drop the result
        const expiresAt = Number.isFinite(data.expires_at) ? data.expires_at * 1000 : this.now() + (Number(data.expires_in) || 0) * 1000;
        if (!(expiresAt > this.now())) throw new Error('refresh_invalid_expiry');
        this.session = { token: data.access_token, refreshToken: data.refresh_token, expiresAt, email: sess.email };
        this.onSession({ ...this.session });
        this.log({ event: 'operator_token_refreshed' });
        return true;
      } catch {
        if (this.session === sess) this._revoke('refresh_failed');
        return false;
      } finally { this._refreshing = null; }
    })();
    return this._refreshing;
  }

  /** Re-asks the Education API. A network failure is NOT treated as "still authorized": it fails closed. */
  async verify(force = false) {
    if (!this.session) return this.verified || { ok: false, reason: 'not_signed_in' };
    if (this.now() >= this.session.expiresAt - this.refreshSkewMs) {
      if (this.session.refreshToken) { await this._refresh(); if (!this.session) return this.verified; force = true; } // new token is re-verified below
      else if (this.now() >= this.session.expiresAt) { this._revoke('token_expired'); return this.verified; }
    }
    if (!this.session) return this.verified || { ok: false, reason: 'not_signed_in' };
    if (!force && this.verified?.ok && this.now() - this.verified.at < this.recheckMs) return this.verified;
    const cfg = this.getConfig();
    let result;
    try {
      const base = trustedBase(String(cfg.educationApi || '').replace(/\/+$/, ''), '/api/v1', 'VISTA_EDUCATION_API'); // same rule as the Student client (api.js)
      const r = await this.fetchImpl(`${base}/me/permissions`, { headers: { Authorization: `Bearer ${this.session.token}` }, redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (r.status === 401 || r.status === 403) { this._revoke('token_rejected'); return this.verified; }
      if (!r.ok) throw new Error('backend');
      this.permissions = await r.json();   // the answer for this token, so the main process need not ask the same question twice in a row
      result = evaluatePermissions(this.permissions, this.getOrganizationId(), this.getAllowedRoles());
    } catch { result = { ok: false, reason: 'verification_unavailable' }; }
    if (!result.ok) { this._revoke(result.reason); return this.verified; }
    this.verified = { at: this.now(), ...result };
    return this.verified;
  }

  /** Synchronous, cached view for hot paths (gateway, guard timer). False once expired or after a failed re-verification. */
  isAuthorized() {
    return Boolean(this.session && this.verified?.ok && this.now() < this.session.expiresAt && this.now() - this.verified.at < this.recheckMs * 3);
  }

  /** Authoritative check used by IPC handlers at the moment of the operation. */
  async assertAuthorized() {
    const v = await this.verify(true);
    if (!v?.ok || !this.isAuthorized()) throw new Error(`operator_required:${v?.reason || 'not_signed_in'}`);
  }

  /**
   * Models the School Admin registered for THIS school (the organisation the Operator was verified against). Read-only; the access token never leaves main.
   * Route: GET /education-admin/organizations/{orgId}/ai-models -> a bare ARRAY. A School Admin sees every status, an Instructor only the active ones.
   */
  async getModelCatalogue() {
    await this.assertAuthorized();
    const organizationId = this.verified?.organizationId;
    if (!organizationId) throw new Error('model_catalogue_organization_missing');
    const cfg = this.getConfig();
    const base = trustedBase(String(cfg.educationApi || '').replace(/\/+$/, ''), '/api/v1', 'VISTA_EDUCATION_API');
    let response;
    try { response = await this.fetchImpl(`${base}/education-admin/organizations/${encodeURIComponent(organizationId)}/ai-models`, { method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${this.session.token}` }, signal: AbortSignal.timeout(10000) }); }
    catch { throw new Error('model_catalogue_unavailable'); }
    if (response.status === 503) throw new Error('model_catalogue_not_available');
    if (!response.ok) throw new Error(response.status === 401 || response.status === 403 || response.status === 404 ? 'model_catalogue_not_authorized' : `model_catalogue_http_${response.status}`);
    const data = await response.json().catch(() => null);
    if (!Array.isArray(data)) throw new Error('model_catalogue_response_invalid');
    return { organizationId, items: data.map(normalizeSchoolModel).filter(Boolean) };
  }

  /**
   * Active, ready models of this school with the pins a station needs to fetch and verify them (GET .../ai-models/sync). Read only; the token stays in main.
   * Needs education.ai_model.view (an Instructor has it); it is independent of robot.control, which `assertAuthorized` already required for this Operator.
   */
  async getModelSync() {
    await this.assertAuthorized();
    const organizationId = this.verified?.organizationId;
    if (!organizationId) throw new Error('model_sync_organization_missing');
    const cfg = this.getConfig();
    const base = trustedBase(String(cfg.educationApi || '').replace(/\/+$/, ''), '/api/v1', 'VISTA_EDUCATION_API');
    let response;
    try { response = await this.fetchImpl(`${base}/education-admin/organizations/${encodeURIComponent(organizationId)}/ai-models/sync`, { method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${this.session.token}` }, signal: AbortSignal.timeout(15000) }); }
    catch { throw new Error('model_sync_unavailable'); }
    if (response.status === 503) throw new Error('model_sync_not_available');
    if (!response.ok) throw new Error(response.status === 401 || response.status === 403 || response.status === 404 ? 'model_sync_not_authorized' : `model_sync_http_${response.status}`);
    const data = await response.json().catch(() => null);
    if (!data || data.organizationId !== organizationId || !Array.isArray(data.models)) throw new Error('model_sync_response_invalid');   // another school's answer is never accepted
    return { organizationId, generatedAt: String(data.generatedAt || ''), models: data.models.map(normalizeSyncModel).filter(Boolean) };
  }

  /**
   * Tell the server what this station computed for a downloaded checkpoint (POST .../ai-models/:id/verifications). Evidence about one file on one station; the server
   * compares it with the registered pin and keeps the outcome per robot. Never carries the checkpoint.
   */
  async reportModelVerification(modelId, body) {
    await this.assertAuthorized();
    const organizationId = this.verified?.organizationId;
    if (!organizationId || !/^[0-9a-f-]{36}$/i.test(String(modelId))) throw new Error('model_verification_invalid');
    const cfg = this.getConfig();
    const base = trustedBase(String(cfg.educationApi || '').replace(/\/+$/, ''), '/api/v1', 'VISTA_EDUCATION_API');
    let response;
    try {
      response = await this.fetchImpl(`${base}/education-admin/organizations/${encodeURIComponent(organizationId)}/ai-models/${encodeURIComponent(modelId)}/verifications`, { method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${this.session.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: body.revision, artifactSha256: body.artifactSha256, robotId: body.robotId, runtime: body.runtime }), signal: AbortSignal.timeout(15000) });
    } catch { throw new Error('model_verification_unavailable'); }
    if (!response.ok) throw new Error(`model_verification_http_${response.status}`);
    return response.json().catch(() => ({}));
  }

  /** For the main process only: lets Robot Setup continue this verified session. */
  handover() { return this.isAuthorized() ? { ...this.session } : null; }

  logout() { this._revoke('logout'); this.verified = null; return this.status(); }
  status() { return { signedIn: Boolean(this.session), authorized: this.isAuthorized(), reason: this.verified?.ok ? null : (this.verified?.reason || 'not_signed_in'), scope: this.verified?.scope || null, expiresAt: this.session?.expiresAt || null }; }
}

module.exports = { OperatorAuth, evaluatePermissions, normalizeSchoolModel, REQUIRED, DEFAULT_OPERATOR_ROLES };
