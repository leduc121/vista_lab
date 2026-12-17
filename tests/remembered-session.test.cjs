'use strict';
// "Duy trì đăng nhập" with a fake keyring and a fake Supabase that rotates refresh tokens: close/reopen, refresh, sign-out, expiry, withdrawn access.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RememberedSession } = require('../remembered-session');
const { OperatorAuth } = require('../operator-auth');

const ORG = '11111111-1111-4111-8111-111111111111';
const cfg = { supabaseUrl: 'https://auth.example.test', supabaseAnonKey: 'anon', educationApi: 'https://api.example.test/api/v1' };
const safeStorage = { encryptString: (s) => Buffer.from(Buffer.from(s).map((b) => b ^ 0x5a)), decryptString: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString() };

function world() {
  const w = { n: 1, live: 'r1', allowed: true, offline: false, available: true };
  w.fetch = async (url, options = {}) => {
    if (w.offline) throw new Error('offline');
    const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (url.includes('grant_type=password')) return reply(200, { access_token: `a${w.n}`, refresh_token: w.live, expires_in: 3600 });
    if (url.includes('grant_type=refresh_token')) {
      if (JSON.parse(options.body).refresh_token !== w.live) return reply(400, {});
      w.n += 1; w.live = `r${w.n}`; return reply(200, { access_token: `a${w.n}`, refresh_token: w.live, expires_in: 3600 });
    }
    return reply(200, { memberships: [{ organizationId: ORG, status: 'active', roleCode: 'instructor', permissionCodes: w.allowed ? ['robot.control'] : [] }] });
  };
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vista-remember-')), 'operator-session.enc');
  w.file = file;
  /** One run of the app: the same wiring as main.js. */
  w.app = () => {
    const store = new RememberedSession({ file, safeStorage, available: () => w.available, getConfig: () => cfg, fetchImpl: w.fetch });
    const auth = new OperatorAuth({ getConfig: () => cfg, getOrganizationId: () => ORG, fetchImpl: w.fetch,
      onSession: (s) => store.update(s), onRefreshRejected: () => store.clear(),
      onRevoked: (reason) => { if (['token_rejected', 'missing_robot_control', 'role_not_operator'].includes(reason)) store.clear(); } });
    return { store, auth };
  };
  w.signIn = async (remember) => { const run = w.app(); run.store.clear(); run.store.enabled = remember; await run.auth.login({ email: 'i@vista.test', password: 'secret-password' }); return run; };
  return w;
}
const saved = (w) => (fs.existsSync(w.file) ? safeStorage.decryptString(fs.readFileSync(w.file)) : null);

test('ticked: only the refresh token and email are kept, and reopening restores the session with a rotated token', async () => {
  const w = world();
  const first = await w.signIn(true); first.auth._revoke('app_closed');
  assert.deepEqual(JSON.parse(saved(w)), { refreshToken: 'r1', email: 'i@vista.test' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(w.file).mode & 0o777, 0o600);   // Windows has no POSIX modes; DPAPI protects the content
  const next = w.app(); const session = await next.store.restore();
  assert.equal(JSON.parse(saved(w)).refreshToken, 'r2');
  assert.equal((await next.auth.adopt(session)).authorized, true);
  await next.auth._refresh();
  assert.equal(JSON.parse(saved(w)).refreshToken, 'r3', 'a later refresh is persisted too');
  next.auth.logout();
});

test('not ticked, no keyring, or signed out: nothing is left to restore', async () => {
  const w = world();
  (await w.signIn(false)).auth.logout();
  assert.equal(saved(w), null);
  w.available = false; (await w.signIn(true)).auth.logout();
  assert.equal(saved(w), null);
  w.available = true; const run = await w.signIn(true); run.store.clear(); run.auth.logout();   // operator:logout
  assert.equal(await w.app().store.restore(), null);
});

test('expired or withdrawn: the saved session is removed; an unreachable server keeps it', async () => {
  const w = world();
  (await w.signIn(true)).auth._revoke('app_closed');
  w.offline = true;
  await assert.rejects(w.app().store.restore(), /session_restore_unavailable/);
  assert.ok(saved(w));
  w.offline = false; w.live = 'revoked-by-server';
  assert.equal(await w.app().store.restore(), null);
  assert.equal(saved(w), null);
  (await w.signIn(true)).auth._revoke('app_closed');
  w.allowed = false;
  const next = w.app(); const session = await next.store.restore();
  await assert.rejects(next.auth.adopt(session), /missing_robot_control/);
  assert.equal(saved(w), null);
});
