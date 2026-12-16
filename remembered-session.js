'use strict';
/**
 * "Duy trì đăng nhập": the only thing ever written to disk is the Supabase refresh token and the email, encrypted by the OS keyring (safeStorage).
 * No password, no access token. Without a real keyring nothing is saved. Restoring only gets fresh tokens; the caller must run the same
 * permission and Binding checks as after a password sign-in.
 */
const fs = require('node:fs');
const { trustedBase } = require('./api');

class RememberedSession {
  constructor({ file, safeStorage, available, getConfig, fetchImpl = (...a) => fetch(...a), now = () => Date.now() }) {
    Object.assign(this, { file, safeStorage, available, getConfig, fetchImpl, now });
    this.enabled = false;   // true only after the user ticked the box (or a saved session was restored)
  }

  update(session) {
    if (!this.enabled || !session?.refreshToken || !this.available()) return false;
    try { fs.writeFileSync(this.file, this.safeStorage.encryptString(JSON.stringify({ refreshToken: session.refreshToken, email: session.email || null })), { mode: 0o600 }); return true; }
    catch { return false; }
  }

  clear() { this.enabled = false; try { fs.rmSync(this.file, { force: true }); } catch { /* nothing saved */ } }

  /** null = nothing usable is saved. Throws session_restore_unavailable (and keeps the file) when the server cannot be asked. */
  async restore() {
    let saved; const startedAt = this.now(); this.timing = null;
    try {
      if (!this.available()) return null;
      saved = JSON.parse(this.safeStorage.decryptString(fs.readFileSync(this.file)));
    } catch (error) { if (error.code !== 'ENOENT') this.clear(); return null; }
    if (typeof saved?.refreshToken !== 'string') { this.clear(); return null; }
    const cfg = this.getConfig(); const askedAt = this.now();
    let response; let data;
    try {
      const url = `${trustedBase(cfg.supabaseUrl, '', 'VISTA_SUPABASE_URL')}/auth/v1/token?grant_type=refresh_token`;
      response = await this.fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', apikey: cfg.supabaseAnonKey }, body: JSON.stringify({ refresh_token: saved.refreshToken }), signal: AbortSignal.timeout(8000) });
      data = await response.json().catch(() => ({}));
    } catch { throw new Error('session_restore_unavailable'); }
    this.timing = { keyringMs: askedAt - startedAt, refreshMs: this.now() - askedAt };
    if ([400, 401, 403].includes(response.status)) { this.clear(); return null; }
    if (!response.ok || typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string') throw new Error('session_restore_unavailable');
    const session = { token: data.access_token, refreshToken: data.refresh_token, email: saved.email,
      expiresAt: Number.isFinite(data.expires_at) ? data.expires_at * 1000 : this.now() + (Number(data.expires_in) || 0) * 1000 };
    this.enabled = true;
    this.update(session);   // the server rotates refresh tokens: keep the new one before anything else can fail
    return session;
  }
}

module.exports = { RememberedSession };
