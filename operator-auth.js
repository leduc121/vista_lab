'use strict';
/**
 * Operator mode: an authorization session that is INDEPENDENT of the Student session (api.js).
 *  - Signs in through Supabase Auth (password grant, anon key only — anon key only, no privileged key). The password is used for one request and never stored.
 *  - The access token is kept in memory only (never written to disk, never handed to the renderer or to the Student API client).
 *  - Authorization is decided by the Education API (`GET /me/permissions`, which validates the JWT): exact permission code `robot.control`,
 *    either system-wide or in an ACTIVE membership of the organisation pinned in so101-pair.json (`operatorOrganizationId`).
 *    `robot.manage` and `learning.experiment.execute` NEVER satisfy it.
 *  - It is re-verified on a timer and at every guarded operation; token expiry, logout, lost permission or a changed organisation revoke it
 *    (onRevoked fires so the station can stop motion and disarm).
 */
const { trustedBase } = require('./api');

const REQUIRED = 'robot.control';

/** Pure decision. Returns {ok, reason, organizationId}. */
function evaluatePermissions(perms, requiredOrganizationId) {
  const system = Array.isArray(perms?.system?.permissionCodes) ? perms.system.permissionCodes : [];
  if (system.includes(REQUIRED)) return { ok: true, scope: 'system', organizationId: null };
  const memberships = Array.isArray(perms?.memberships) ? perms.memberships : [];
  const withPerm = memberships.filter((m) => Array.isArray(m?.permissionCodes) && m.permissionCodes.includes(REQUIRED));
  if (!withPerm.length) return { ok: false, reason: 'missing_robot_control' };
  if (!requiredOrganizationId) return { ok: false, reason: 'organization_not_configured' };
  const hit = withPerm.find((m) => m.status === 'active' && m.organizationId === requiredOrganizationId);
  return hit ? { ok: true, scope: 'organization', organizationId: hit.organizationId } : { ok: false, reason: 'wrong_organization_or_inactive' };
}

class OperatorAuth {
  constructor({ getConfig, getOrganizationId = () => null, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), recheckMs = 15000, onRevoked = () => {}, log = () => {} }) {
    Object.assign(this, { getConfig, getOrganizationId, fetchImpl, now, recheckMs, onRevoked, log });
    this.session = null;       // { token, expiresAt }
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
    this.session = { token: data.access_token, expiresAt };
    await this.verify(true);
    if (!this.verified?.ok) { const reason = this.verified?.reason || 'denied'; this._revoke(reason); throw new Error(`operator_access_denied:${reason}`); }
    this.timer = setInterval(() => { this.verify(true).catch(() => {}); }, this.recheckMs); this.timer.unref?.();
    this.log({ event: 'operator_authorized', scope: this.verified.scope });
    return this.status();
  }

  /** Re-asks the Education API. A network failure is NOT treated as "still authorized": it fails closed. */
  async verify(force = false) {
    if (!this.session) return this.verified || { ok: false, reason: 'not_signed_in' };
    if (this.now() >= this.session.expiresAt) { this._revoke('token_expired'); return this.verified; }
    if (!force && this.verified?.ok && this.now() - this.verified.at < this.recheckMs) return this.verified;
    const cfg = this.getConfig();
    let result;
    try {
      const base = String(cfg.educationApi || '').replace(/\/+$/, '');
      trustedBase(base, '', 'VISTA_EDUCATION_API');
      const r = await this.fetchImpl(`${base}/me/permissions`, { headers: { Authorization: `Bearer ${this.session.token}` }, redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (r.status === 401 || r.status === 403) { this._revoke('token_rejected'); return this.verified; }
      if (!r.ok) throw new Error('backend');
      result = evaluatePermissions(await r.json(), this.getOrganizationId());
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

  logout() { this._revoke('logout'); this.verified = null; return this.status(); }
  status() { return { signedIn: Boolean(this.session), authorized: this.isAuthorized(), reason: this.verified?.ok ? null : (this.verified?.reason || 'not_signed_in'), scope: this.verified?.scope || null, expiresAt: this.session?.expiresAt || null }; }
}

module.exports = { OperatorAuth, evaluatePermissions, REQUIRED };
