#!/usr/bin/env node
'use strict';
/**
 * Operator session-refresh acceptance against REAL local components, no robot, no serial, no Electron UI:
 *   - the real `OperatorAuth` class (operator-auth.js) using real `fetch`
 *   - a local GoTrue STAND-IN (web/robot-edu/tests/e2e/local-jwks-server.mjs: password + refresh_token grants, RS256 tokens) - NOT real Supabase
 *   - the real Education API (/me/permissions validates the JWT and reads memberships from a disposable PostgreSQL)
 * Time is advanced with the class's injectable clock, so a >60 minute session is exercised in seconds. Membership changes are made in the DISPOSABLE database only.
 * Usage: AUTH=http://127.0.0.1:54323 API=http://127.0.0.1:3001/api/v1 ORG=<org uuid> EMAIL=<stub user email> PASSWORD=<stub password> node scripts/operator-refresh-acceptance.cjs <psql-command-prefix>
 */
const { execFileSync } = require('node:child_process');
const { OperatorAuth } = require('../operator-auth');
const { AUTH, API, ORG, EMAIL, PASSWORD, USER_ID } = process.env;
const psql = (sql) => execFileSync('docker', ['exec', 'vista-int-pg', 'psql', '-U', 'vista_test', '-d', 'vista_test_int', '-Atc', sql], { encoding: 'utf8' }).trim();
const results = [];
const record = (name, ok, evidence) => { results.push({ test: name, status: ok ? 'PASS' : 'FAIL', evidence }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} :: ${JSON.stringify(evidence)}`); };
const clock = { t: Date.now() };
// The stand-in IdP stamps `expires_at` with the REAL clock; the class under test runs on the virtual clock, so token lifetimes are re-based onto it (the JWT itself is still
// validated by the real API with the real clock).
const virtualFetch = async (url, init) => {
  const res = await fetch(url, init);
  if (!String(url).includes('/auth/v1/token')) return res;
  const body = await res.json();
  if (body.access_token) { body.expires_at = Math.floor(clock.t / 1000) + (body.expires_in || 3600); }
  return { ok: res.ok, status: res.status, json: async () => body };
};
const make = (extra = {}) => { const revoked = []; const op = new OperatorAuth({ fetchImpl: (u, i) => (String(u).includes('/auth/v1/token') ? virtualFetch(u, i) : fetch(u, i)), getConfig: () => ({ supabaseUrl: AUTH, supabaseAnonKey: 'local-anon', educationApi: API }), getOrganizationId: () => ORG, now: () => clock.t, recheckMs: 1000, refreshSkewMs: 120000, onRevoked: (r) => revoked.push(r), ...extra }); return { op, revoked }; };
const restore = () => psql(`UPDATE public.memberships SET status='active', starts_at=now()-interval '10 days', ends_at=NULL WHERE user_id='${USER_ID}' AND organization_id='${ORG}'`);

(async () => {
  restore();
  // 1. login + permission verification (real API)
  let { op, revoked } = make();
  const st = await op.login({ email: EMAIL, password: PASSWORD });
  record('Operator login (stub IdP) + /me/permissions verified by the real API', st.authorized === true && st.scope === 'organization', { authorized: st.authorized, scope: st.scope });
  const firstExpiry = op.session.expiresAt;
  // 2. stays authorized across 3 hours (tokens live 1 h): refreshed automatically, no re-login
  let refreshes = 0; const origFetch = op.fetchImpl; op.fetchImpl = async (u, i) => { if (String(u).includes('grant_type=refresh_token')) refreshes += 1; return origFetch(u, i); };
  let ok = true; for (let minute = 1; minute <= 180; minute += 1) { clock.t += 60000; await op.verify(true); if (!op.isAuthorized()) { ok = false; break; } }
  record('Session survives 3 h (1 h tokens) through automatic refresh, no re-login', ok && refreshes >= 2 && op.session.expiresAt > firstExpiry, { refreshes, revoked });
  record('Refreshed token is accepted by the real API (permission re-check after refresh)', op.isAuthorized() && revoked.length === 0, { authorized: op.isAuthorized() });
  // 3. revoked membership -> next verification revokes (fail closed, onRevoked fires so motion would stop)
  psql(`UPDATE public.memberships SET status='revoked' WHERE user_id='${USER_ID}' AND organization_id='${ORG}'`);
  await op.verify(true);
  record('Revoked membership -> operator revoked and onRevoked fired', !op.isAuthorized() && revoked.length === 1, { revoked, status: op.status().reason });
  // 4. expired membership window (starts_at/ends_at) is honoured by the API -> revoked
  restore(); ({ op, revoked } = make()); await op.login({ email: EMAIL, password: PASSWORD });
  psql(`UPDATE public.memberships SET starts_at=now()-interval '10 days', ends_at=now()-interval '1 minute' WHERE user_id='${USER_ID}' AND organization_id='${ORG}'`);
  await op.verify(true);
  record('Expired membership (ends_at in the past) -> operator revoked', !op.isAuthorized() && revoked.length === 1, { revoked });
  psql(`UPDATE public.memberships SET starts_at=now()+interval '1 day', ends_at=NULL WHERE user_id='${USER_ID}' AND organization_id='${ORG}'`);
  ({ op, revoked } = make());
  let denied = null; try { await op.login({ email: EMAIL, password: PASSWORD }); } catch (e) { denied = e.message; }
  record('Future membership (starts_at in the future) -> login denied', denied && /operator_access_denied/.test(denied), { denied });
  restore();
  // 5. failed refresh -> fail closed, no retry loop
  ({ op, revoked } = make()); await op.login({ email: EMAIL, password: PASSWORD });
  op.session.refreshToken = 'stub-refresh:not-a-user'; clock.t += 3600000 - 60000; await op.verify(true);
  record('Failed refresh -> revoked (refresh_failed), onRevoked fired, no re-arm', !op.isAuthorized() && revoked[0] === 'refresh_failed', { revoked });
  // 6. wrong organisation / logout / expired token without refresh token
  ({ op, revoked } = make({ getOrganizationId: () => '00000000-0000-4000-8000-000000000000' })); let wrong = null;
  try { await op.login({ email: EMAIL, password: PASSWORD }); } catch (e) { wrong = e.message; }
  record('Wrong pinned organisation -> denied', wrong && /operator_access_denied/.test(wrong), { wrong });
  ({ op, revoked } = make()); await op.login({ email: EMAIL, password: PASSWORD }); op.logout();
  record('Logout -> signed out, authorization gone', !op.status().signedIn && !op.isAuthorized() && revoked[0] === 'logout', { revoked });
  ({ op, revoked } = make()); await op.login({ email: EMAIL, password: PASSWORD }); op.session.refreshToken = null; clock.t += 3600000 + 1000; await op.verify(true);
  record('Expired token with no refresh token -> token_expired (what the real 60-minute stop looked like)', !op.isAuthorized() && revoked[0] === 'token_expired', { revoked });
  // 7. status never exposes tokens
  ({ op } = make()); await op.login({ email: EMAIL, password: PASSWORD });
  record('status() exposes no token material', !/eyJ|stub-refresh/.test(JSON.stringify(op.status())), Object.keys(op.status()));
  restore();
  const summary = results.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] || 0) + 1 }), {});
  console.log(JSON.stringify(summary)); process.exit(summary.FAIL ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
