const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { OperatorAuth, evaluatePermissions } = require('../operator-auth');
const { parsePairConfig } = require('../lelab-policy');

const ORG = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
const cfg = { supabaseUrl: 'https://auth.example.test', supabaseAnonKey: 'anon', educationApi: 'https://api.example.test/api/v1' };
const perms = (...m) => ({ system: { roleCodes: [], permissionCodes: [] }, memberships: m });
const member = (codes, org = ORG, status = 'active', roleCode = 'instructor') => ({ membershipId: 'm', organizationId: org, roleCode, status, permissionCodes: codes });

/** A fake Supabase + Education API. `state.password` is the only accepted password; `state.permissions` is what /me/permissions returns. */
function fakeBackend(state) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (url.includes('/auth/v1/token?grant_type=password')) {
      const b = JSON.parse(init.body);
      return b.password === state.password ? res(200, { access_token: 'jwt-1', expires_in: state.expiresIn ?? 3600 }) : res(400, { error: 'invalid_grant' });
    }
    if (url.endsWith('/me/permissions')) {
      if (state.unreachable) throw new Error('network');
      if (state.rejectToken || init.headers.Authorization !== 'Bearer jwt-1') return res(401, {});
      return res(200, state.permissions);
    }
    throw new Error(`unexpected ${url}`);
  };
  return { fetchImpl, calls };
}
function make(state, extra = {}) {
  const b = fakeBackend(state); const clock = { t: 1_000_000 }; const revoked = [];
  const op = new OperatorAuth({ getConfig: () => cfg, getOrganizationId: () => ORG, fetchImpl: b.fetchImpl, now: () => clock.t, recheckMs: 1000, onRevoked: (r) => revoked.push(r), ...extra });
  return { op, b, clock, revoked, state };
}
const login = (t) => t.op.login({ email: 'op@school.test', password: 'pw-ok' });

test('verification URL follows the Student client rule: VISTA_EDUCATION_API must end in /api/v1; a bare host is rejected (fail closed)', async () => {
  const b = fakeBackend({ password: 'pw-ok', permissions: perms(member(['robot.control'])) });
  const op = new OperatorAuth({ getConfig: () => ({ ...cfg, educationApi: 'https://api.example.test' }), getOrganizationId: () => ORG, fetchImpl: b.fetchImpl });
  await assert.rejects(() => op.login({ email: 'op@school.test', password: 'pw-ok' }), /operator_access_denied:verification_unavailable/);
  const ok = fakeBackend({ password: 'pw-ok', permissions: perms(member(['robot.control'])) });
  const op2 = new OperatorAuth({ getConfig: () => cfg, getOrganizationId: () => ORG, fetchImpl: ok.fetchImpl });
  await op2.login({ email: 'op@school.test', password: 'pw-ok' });
  assert.ok(ok.calls.some((c) => c.url === 'https://api.example.test/api/v1/me/permissions')); op2.logout();
});

test('permission decision: exact robot.control only, in the pinned organization with an active membership', () => {
  assert.equal(evaluatePermissions(perms(member(['robot.control'])), ORG).ok, true);
  assert.equal(evaluatePermissions({ system: { permissionCodes: ['robot.control'] }, memberships: [] }, ORG).ok, false, 'a global grant is not authority over this organization');
  assert.equal(evaluatePermissions(perms(member(['robot.manage'])), ORG).reason, 'missing_robot_control', 'robot.manage is not robot.control');
  assert.equal(evaluatePermissions(perms(member(['learning.experiment.execute'])), ORG).reason, 'missing_robot_control');
  assert.equal(evaluatePermissions(perms(member(['robot.control'], OTHER)), ORG).reason, 'wrong_organization_or_inactive');
  assert.equal(evaluatePermissions(perms(member(['robot.control'], ORG, 'suspended')), ORG).ok, false);
  assert.equal(evaluatePermissions(perms(member(['robot.control'])), null).reason, 'organization_not_configured', 'org must be pinned');
  assert.equal(evaluatePermissions(null, ORG).ok, false);
  assert.equal(evaluatePermissions(perms(member(['robot.control.extra', 'robot.controller'])), ORG).ok, false, 'no prefix matching');
});

test('Students are never Operators even though the student role carries robot.control in production', async () => {
  const student = perms(member(['robot.control'], ORG, 'active', 'student'));
  assert.equal(evaluatePermissions(student, ORG).reason, 'role_not_operator');
  assert.equal(evaluatePermissions(student, ORG, ['student', 'instructor']).ok, false, 'student cannot be allow-listed');
  assert.equal(evaluatePermissions(perms(member(['robot.control'], ORG, 'active', 'school_admin')), ORG).ok, true);
  assert.equal(evaluatePermissions(perms(member(['robot.control'], ORG, 'active', 'technician')), ORG).reason, 'role_not_operator', 'unknown roles fail closed');
  assert.equal(evaluatePermissions(perms(member(['robot.control'], ORG, 'active', 'technician')), ORG, ['technician']).ok, true, 'owner may allow-list another staff role');
  // a person who is a student in the org and an instructor elsewhere is not an operator of the student org
  assert.equal(evaluatePermissions(perms(member(['robot.control'], ORG, 'active', 'student'), member(['robot.control'], OTHER, 'active', 'instructor')), ORG).ok, false);
  const t = make({ password: 'pw-ok', permissions: student });
  await assert.rejects(() => login(t), /operator_access_denied:role_not_operator/); assert.equal(t.op.isAuthorized(), false);
});

test('operator login: correct credentials + robot.control in the right organization -> authorized; password is never kept', async () => {
  const t = make({ password: 'pw-ok', permissions: perms(member(['robot.control'])) });
  const st = await login(t);
  assert.equal(st.authorized, true); assert.equal(t.op.isAuthorized(), true);
  await t.op.assertAuthorized();
  assert.ok(!JSON.stringify(t.op.status()).includes('jwt-1') && !JSON.stringify(t.op.status()).includes('pw-ok'), 'status leaks no token/password');
  assert.ok(!JSON.stringify({ session: t.op.session, verified: t.op.verified }).includes('pw-ok'), 'password not retained anywhere on the object');
  const tokenCall = t.b.calls[0]; assert.equal(tokenCall.init.headers.apikey, 'anon'); assert.equal(tokenCall.init.redirect, 'error');
  t.op.logout();
});

test('operator login denials: not signed in, wrong password, missing permission, robot.manage only, other organization, unconfigured Supabase', async () => {
  const none = make({ password: 'pw-ok', permissions: perms() });
  assert.equal(none.op.isAuthorized(), false); await assert.rejects(() => none.op.assertAuthorized(), /operator_required:not_signed_in/);
  const bad = make({ password: 'other', permissions: perms(member(['robot.control'])) });
  await assert.rejects(() => login(bad), /operator_login_denied/); assert.equal(bad.op.isAuthorized(), false);
  for (const [name, permissions, reason] of [['no perms', perms(member(['learning.experiment.execute'])), 'missing_robot_control'], ['robot.manage', perms(member(['robot.manage'])), 'missing_robot_control'], ['other org', perms(member(['robot.control'], OTHER)), 'wrong_organization_or_inactive']]) {
    const t = make({ password: 'pw-ok', permissions });
    await assert.rejects(() => login(t), new RegExp(`operator_access_denied:${reason}`), name); assert.equal(t.op.isAuthorized(), false, name); assert.equal(t.op.status().signedIn, false, `${name}: token dropped`);
  }
  const unconfigured = new OperatorAuth({ getConfig: () => ({ ...cfg, supabaseAnonKey: '' }), fetchImpl: async () => { throw new Error('must not call'); } });
  await assert.rejects(() => unconfigured.login({ email: 'a@b.test', password: 'x' }), /operator_auth_not_configured/);
  await assert.rejects(() => none.op.login({ email: 'not-an-email', password: 'x' }), /operator_credentials_invalid/);
});

test('revocation: token expiry, logout, lost permission, changed organization, rejected token and unreachable backend all remove authority (fail closed)', async () => {
  let t = make({ password: 'pw-ok', permissions: perms(member(['robot.control'])), expiresIn: 60 }); await login(t);
  t.clock.t += 61_000; assert.equal(t.op.isAuthorized(), false, 'expired'); await assert.rejects(() => t.op.assertAuthorized(), /operator_required/);

  t = make({ password: 'pw-ok', permissions: perms(member(['robot.control'])) }); await login(t);
  t.op.logout(); assert.equal(t.op.isAuthorized(), false); assert.deepEqual(t.revoked, ['logout']);

  t = make({ password: 'pw-ok', permissions: perms(member(['robot.control'])) }); await login(t);
  t.state.permissions = perms(member(['robot.manage'])); await assert.rejects(() => t.op.assertAuthorized(), /operator_required:missing_robot_control/); assert.equal(t.op.isAuthorized(), false); assert.deepEqual(t.revoked, ['missing_robot_control']);

  t = make({ password: 'pw-ok', permissions: perms(member(['robot.control'])) }); await login(t);
  t.state.permissions = perms(member(['robot.control'], OTHER)); await assert.rejects(() => t.op.assertAuthorized(), /wrong_organization/);

  t = make({ password: 'pw-ok', permissions: perms(member(['robot.control'])) }); await login(t);
  t.state.rejectToken = true; await assert.rejects(() => t.op.assertAuthorized(), /token_rejected/); assert.equal(t.revoked.at(-1), 'token_rejected');

  t = make({ password: 'pw-ok', permissions: perms(member(['robot.control'])) }); await login(t);
  t.state.unreachable = true; await assert.rejects(() => t.op.assertAuthorized(), /verification_unavailable/); assert.equal(t.op.isAuthorized(), false, 'a network failure never keeps authority');

  // the cached view also lapses on its own if the periodic re-verification stops happening
  t = make({ password: 'pw-ok', permissions: perms(member(['robot.control'])) }); await login(t);
  t.clock.t += 3500; assert.equal(t.op.isAuthorized(), false, 'stale verification is not authority');
  t.op.logout();
});

test('Operator and Student sessions are independent: the Operator token never reaches api.js, and main.js guards every LeLab entry point', () => {
  const api = fs.readFileSync(path.join(__dirname, '..', 'api.js'), 'utf8');
  assert.ok(!/operator/i.test(api.replace(/trustedBase/g, '')), 'api.js (Student client) knows nothing about the Operator token');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const handler = (name) => { const i = main.indexOf(`registerHandle('${name}'`); assert.ok(i > 0, name); return main.slice(i, main.indexOf('\n  registerHandle(', i + 10)); };
  for (const name of ['lelab:start', 'lelab:prewarm', 'lelab:arm', 'lelab:show']) assert.match(handler(name), /operatorAuth\.assertAuthorized\(\)/, `${name} re-verifies the operator at call time`);
  assert.doesNotMatch(handler('lelab:prewarm'), /armHardware|lelabArm|\.arm\(|gate|attachLeLabView/, 'prewarm only starts the service: no arming, no gate, no view');
  assert.match(handler('operator:login'), /operatorAuth\.isAuthorized\(\)\) robotStation\.start\(\)/, 'the service is warmed only after a verified Operator login');
  assert.doesNotMatch(handler('operator:login'), /armHardware|lelabArm|attachLeLabView/, 'login warm-up never arms or shows');
  assert.match(handler('lelab:bounds'), /operatorAuth\.isAuthorized\(\)/);
  for (const name of ['program:list', 'program:start']) assert.match(handler(name), /operatorAuth\.assertAuthorized\(\)/, `${name} needs the operator`);
  for (const name of ['lelab:stop', 'lelab:disarm', 'lelab:hide', 'lelab:status', 'program:stop', 'program:status']) assert.doesNotMatch(handler(name), /assertAuthorized/, `${name} must never be blockable`);
  assert.match(main, /registerHandle\('api', async \(method\) => \(\{ ok: false, error: allowed\.has\(method\) \? 'Student learning workflows are not available in Operator Desktop\.'/);
  assert.match(main, /registerHandle\('session:restore', async \(\) => \{ clearPersistedSession\(\); activeDraftOwner = null; return \{ user: null/);
  // no hardcoded credentials / service-role key
  const src = fs.readFileSync(path.join(__dirname, '..', 'operator-auth.js'), 'utf8'); assert.doesNotMatch(src, /service[_-]?role/i);
});

test('model catalogue reads the school registry of the verified organisation (a bare array) and marks only active READY models usable', async () => {
  const requests = [];
  const row = { id: 'model-id', organizationId: ORG, catalogKey: 'evo1-so101', name: 'Evo-1 SO-101', version: 'final-40k', source: 'huggingface:x/y', license: 'MIT', robotType: 'SO-101', runtime: 'lerobot', status: 'READY', active: true, validation: { inferenceVerified: false, checksumMatches: true }, createdAt: '2026-12-11T14:45:32.379Z', updatedAt: '2026-12-11T14:45:32.409Z' };
  const auth = new OperatorAuth({ getConfig: () => cfg, getOrganizationId: () => ORG, fetchImpl: async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url).includes('grant_type=password')) return Response.json({ access_token: 'operator-token', refresh_token: 'refresh', expires_in: 3600 });
    if (String(url).endsWith('/me/permissions')) return Response.json(perms(member(['robot.control'])));
    if (String(url).includes('/education-admin/organizations/')) return Response.json([row, { ...row, id: 'b', status: 'READY', active: false }, { ...row, id: 'c', status: 'REGISTERED', active: false }, { nope: true }]);
    throw new Error('unexpected request');
  } });
  await auth.login({ email: 'operator@example.test', password: 'pw-ok' });
  const catalogue = await auth.getModelCatalogue();
  const request = requests.at(-1);
  assert.equal(request.options.method, 'GET');
  assert.match(request.url, new RegExp(`/api/v1/education-admin/organizations/${ORG}/ai-models$`));
  assert.equal(request.options.headers.Authorization, 'Bearer operator-token');
  assert.equal(catalogue.organizationId, ORG);
  assert.deepEqual(catalogue.items.map((m) => [m.id, m.usable]), [['model-id', true], ['b', false], ['c', false]]);
  assert.equal(catalogue.items[0].inferenceVerified, false);
  assert.equal(JSON.stringify(catalogue).includes('operator-token'), false);
  auth.logout();
});

test('model catalogue maps registry failures to stable errors and rejects a response that is not an array', async () => {
  const serve = (status, body) => new OperatorAuth({ getConfig: () => cfg, getOrganizationId: () => ORG, fetchImpl: async (url) => {
    if (String(url).includes('grant_type=password')) return Response.json({ access_token: 't', refresh_token: 'r', expires_in: 3600 });
    if (String(url).endsWith('/me/permissions')) return Response.json(perms(member(['robot.control'])));
    return new Response(JSON.stringify(body), { status });
  } });
  for (const [status, body, message] of [[404, {}, 'model_catalogue_not_authorized'], [403, {}, 'model_catalogue_not_authorized'], [503, { code: 'AI_MODELS_NOT_AVAILABLE' }, 'model_catalogue_not_available'], [500, {}, 'model_catalogue_http_500'], [200, { items: [] }, 'model_catalogue_response_invalid']]) {
    const auth = serve(status, body); await auth.login({ email: 'operator@example.test', password: 'pw-ok' });
    await assert.rejects(() => auth.getModelCatalogue(), { message }); auth.logout();
  }
});

test('pair config: operatorOrganizationId is optional but must be a UUID', () => {
  const raw = { schema: 'vista.so101.pair.v1', leader: { usbSerial: 'AAAAAA1', acceptedConfigNames: ['a_leader'], calibrationDir: '/c/so_leader', calibrationSha256: 'a'.repeat(64) }, follower: { usbSerial: 'BBBBBB1', acceptedConfigNames: ['b_f'], calibrationDir: '/c/so_follower', calibrationSha256: 'b'.repeat(64) } };
  assert.equal(parsePairConfig(raw).operatorOrganizationId, null);
  assert.equal(parsePairConfig({ ...raw, operatorOrganizationId: ORG }).operatorOrganizationId, ORG);
  assert.throws(() => parsePairConfig({ ...raw, operatorOrganizationId: 'school-1' }), /operator_org_invalid/);
  assert.deepEqual(parsePairConfig({ ...raw, operatorRoleCodes: ['instructor'] }).operatorRoleCodes, ['instructor']);
  assert.throws(() => parsePairConfig({ ...raw, operatorRoleCodes: ['student'] }), /operator_roles_invalid/);
});

test('dev .env loader: only the three VISTA_* connection variables are read; unrelated secrets (service-role key, DB URLs) never enter the Desktop environment', () => {
  const { parseDevEnv, loadDevEnv } = require('../scripts/load-dev-env.cjs');
  const os = require('node:os');
  const text = ['DATABASE_URL=postgresql://u:SECRET@h/db', 'SUPABASE_SERVICE_ROLE_KEY="sb_secret_x"', 'SUPABASE_ANON_KEY=other', 'VISTA_SUPABASE_URL="https://a.example.test"', "VISTA_SUPABASE_ANON_KEY='anon'", 'export VISTA_EDUCATION_API=https://api.example.test', '# VISTA_EDUCATION_API=ignored'].join('\n');
  assert.deepEqual(parseDevEnv(text), { VISTA_SUPABASE_URL: 'https://a.example.test', VISTA_SUPABASE_ANON_KEY: 'anon', VISTA_EDUCATION_API: 'https://api.example.test' });
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vista-env-')), '.env'); fs.writeFileSync(f, text);
  const r = loadDevEnv({ VISTA_EDUCATION_API: 'real-env-wins' }, f);
  assert.equal(r.env.VISTA_EDUCATION_API, 'real-env-wins'); assert.deepEqual(r.loaded.sort(), ['VISTA_SUPABASE_ANON_KEY', 'VISTA_SUPABASE_URL']);
  assert.equal(r.env.SUPABASE_SERVICE_ROLE_KEY, undefined); assert.equal(r.env.DATABASE_URL, undefined);
  assert.deepEqual(loadDevEnv({}, '/nonexistent/.env'), { env: {}, loaded: [] });
});

/** Backend with rotating refresh tokens: access tokens jwt-N live `life` s; each refresh yields jwt-(N+1) + refresh-(N+1). */
function refreshBackend(state) {
  const calls = []; let n = 1;
  const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.includes('grant_type=password')) return res(200, { access_token: 'jwt-1', refresh_token: 'refresh-1', expires_in: state.life });
    if (url.includes('grant_type=refresh_token')) {
      if (state.refreshFails) return res(400, { error: 'invalid_grant' });
      if (JSON.parse(init.body).refresh_token !== `refresh-${n}`) return res(400, { error: 'reused' });
      n += 1; return res(200, { access_token: `jwt-${n}`, refresh_token: `refresh-${n}`, expires_in: state.life });
    }
    if (url.endsWith('/me/permissions')) {
      if (init.headers.Authorization !== `Bearer jwt-${n}`) return res(401, {});
      return res(200, state.permissions);
    }
    throw new Error(`unexpected ${url}`);
  };
  return { fetchImpl, calls, token: () => `jwt-${n}` };
}
function makeRefresh(state, extra = {}) {
  const b = refreshBackend(state); const clock = { t: 1_000_000 }; const revoked = [];
  const op = new OperatorAuth({ getConfig: () => cfg, getOrganizationId: () => ORG, fetchImpl: b.fetchImpl, now: () => clock.t, recheckMs: 1000, refreshSkewMs: 120000, onRevoked: (r) => revoked.push(r), ...extra });
  return { op, b, clock, revoked };
}
const good = () => perms(member(['robot.control']));

test('refresh: the session survives well past one access-token lifetime (3 h at 1 h tokens) without a re-login', async () => {
  const t = makeRefresh({ life: 3600, permissions: good() });
  await login(t);
  for (let i = 0; i < 180; i++) { t.clock.t += 60_000; await t.op.verify(true); assert.equal(t.op.isAuthorized(), true, `minute ${i}`); }
  assert.deepEqual(t.revoked, []);
  assert.equal(t.b.calls.filter((c) => c.url.includes('grant_type=refresh_token')).length >= 3, true);
  assert.equal(t.op.status().signedIn, true);
});

test('refresh: every refresh is followed by a permission re-check with the NEW token', async () => {
  const t = makeRefresh({ life: 3600, permissions: good() });
  await login(t);
  t.clock.t += 3600_000 - 60_000; // inside the skew window
  await t.op.verify(true);
  const perm = t.b.calls.filter((c) => c.url.endsWith('/me/permissions')).pop();
  assert.equal(perm.init.headers.Authorization, 'Bearer jwt-2');
});

test('refresh: failure fails closed (revoke + onRevoked so motion stops); no auto re-arm, no retry loop', async () => {
  const t = makeRefresh({ life: 3600, permissions: good(), refreshFails: true });
  await login(t);
  t.clock.t += 3600_000 - 60_000;
  await t.op.verify(true);
  assert.equal(t.op.isAuthorized(), false);
  assert.deepEqual(t.revoked, ['refresh_failed']);
  const n = t.b.calls.length;
  await t.op.verify(true); await t.op.verify(true);
  assert.equal(t.b.calls.length, n, 'no further network calls once signed out');
});

test('refresh: succeeds but membership was revoked meanwhile → revoked (permission loss wins)', async () => {
  const t = makeRefresh({ life: 3600, permissions: good() });
  await login(t);
  t.b.calls.length = 0;
  t.clock.t += 3600_000 - 60_000;
  const st = t.op; // permission removed before the refresh
  const orig = t.b.fetchImpl;
  st.fetchImpl = async (u, i) => (u.endsWith('/me/permissions') ? { ok: true, status: 200, json: async () => perms(member([])) } : orig(u, i));
  await st.verify(true);
  assert.equal(st.isAuthorized(), false);
  assert.equal(t.revoked.at(-1), 'missing_robot_control');
});

test('refresh: organisation change after refresh revokes; concurrent verifies refresh once; logout during refresh drops the result', async () => {
  const t = makeRefresh({ life: 3600, permissions: perms(member(['robot.control'], OTHER)) });
  const t2 = makeRefresh({ life: 3600, permissions: good() });
  await login(t2);
  t2.clock.t += 3600_000 - 60_000;
  await Promise.all([t2.op.verify(true), t2.op.verify(true), t2.op.verify(true)]);
  assert.equal(t2.b.calls.filter((c) => c.url.includes('grant_type=refresh_token')).length, 1);
  assert.equal(t2.op.isAuthorized(), true);
  t2.clock.t += 3600_000 - 60_000;
  const p = t2.op.verify(true); t2.op.logout(); await p;
  assert.equal(t2.op.status().signedIn, false);
  await assert.rejects(login(t), /operator_access_denied/);
});

test('refresh: tokens never appear in status(), logs or serialized state', async () => {
  const logs = [];
  const t = makeRefresh({ life: 3600, permissions: good() }, { log: (e) => logs.push(e) });
  await login(t);
  t.clock.t += 3600_000 - 60_000; await t.op.verify(true);
  const dump = JSON.stringify({ s: t.op.status(), logs });
  assert.doesNotMatch(dump, /jwt-|refresh-/);
});

test('model sync asks the verified organisation for its active models, never accepts another school\'s answer, and fails with stable errors', async () => {
  const requests = [];
  const REV = 'a'.repeat(40);
  const good = { id: 'm1', name: 'ACT', version: 'v', checksumSha256: 'c'.repeat(64), registry: { type: 'act', huggingFaceId: 'team/act', revision: REV, files: ['config.json', 'model.safetensors'], cameras: ['front'], stateDim: 6, actionDim: 6 } };
  const serve = (answer) => new OperatorAuth({ getConfig: () => cfg, getOrganizationId: () => ORG, fetchImpl: async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url).includes('grant_type=password')) return Response.json({ access_token: 'operator-token', refresh_token: 'r', expires_in: 3600 });
    if (String(url).endsWith('/me/permissions')) return Response.json(perms(member(['robot.control'])));
    return typeof answer === 'function' ? answer() : answer;
  } });
  const auth = serve(Response.json({ organizationId: ORG, generatedAt: 'now', models: [good, { id: 'bad', registry: { type: 'act', revision: 'main' } }] }));
  await auth.login({ email: 'operator@example.test', password: 'pw-ok' });
  const synced = await auth.getModelSync();
  assert.match(requests.at(-1).url, new RegExp(`/api/v1/education-admin/organizations/${ORG}/ai-models/sync$`));
  assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer operator-token');
  assert.deepEqual(synced.models.map((m) => m.repo), ['team/act']);                 // the unpinned row is dropped
  assert.equal(JSON.stringify(synced).includes('operator-token'), false);
  auth.logout();
  for (const [answer, message] of [
    [() => Response.json({ organizationId: '99999999-9999-4999-8999-999999999999', models: [good] }), 'model_sync_response_invalid'],
    [() => Response.json({ organizationId: ORG, models: 'x' }), 'model_sync_response_invalid'],
    [() => new Response('{}', { status: 404 }), 'model_sync_not_authorized'], [() => new Response('{}', { status: 403 }), 'model_sync_not_authorized'],
    [() => new Response('{}', { status: 503 }), 'model_sync_not_available'], [() => new Response('{}', { status: 500 }), 'model_sync_http_500'],
    [() => { throw new Error('network'); }, 'model_sync_unavailable'],
  ]) {
    const a = serve(answer); await a.login({ email: 'operator@example.test', password: 'pw-ok' });
    await assert.rejects(() => a.getModelSync(), { message }); a.logout();
  }
});
