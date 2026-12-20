// One sign-in across Robot Setup and the dashboard, and the Digital Twin's stored encoder pose. Fake backend; no port, no motor, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const f = require('./support/fake-station.cjs');
const { StationApi } = require('../station-api');
const { OperatorAuth } = require('../operator-auth');
const { poseStore } = require('../pose-store');

function world(t, organizationId = f.ORG_NEW) {
  const station = f.fakeStation(); t.after(station.cleanup);
  const getConfig = () => ({ educationApi: f.API, supabaseUrl: f.SUPABASE, supabaseAnonKey: 'anon' });
  const options = { getConfig, fetchImpl: station.backend.fetchImpl, now: () => Date.parse('2026-12-16T08:00:00Z') };
  const setup = new StationApi(options), operator = new OperatorAuth({ ...options, getOrganizationId: () => organizationId });
  t.after(() => operator.logout());
  return { setup, operator };
}

test('the setup sign-in becomes the Operator session without a second password, and back again', async (t) => {
  const { setup, operator } = world(t);
  await setup.login({ email: 'teacher-new@example.test', password: f.PASSWORD });
  await operator.adopt(setup.handover());
  assert.equal(operator.status().authorized, true);
  assert.doesNotMatch(JSON.stringify([operator.status(), setup.status()]), /token|password/i);
  setup.logout();
  assert.equal((await setup.adopt(operator.handover())).signedIn, true);
  operator.logout();
  assert.equal(operator.handover(), null, 'after a logout there is nothing to continue');
});

test('the handover passes the same school check: another school is refused, and a student never gets in', async (t) => {
  const { setup, operator } = world(t, f.ORG_OLD);
  await setup.login({ email: 'teacher-new@example.test', password: f.PASSWORD });
  await assert.rejects(operator.adopt(setup.handover()), /operator_access_denied:wrong_organization_or_inactive/);
  assert.equal(operator.status().authorized, false);
  await assert.rejects(setup.login({ email: 'student@example.test', password: f.PASSWORD }), /setup_access_denied/);
  assert.equal(setup.handover(), null);
  await assert.rejects(operator.adopt({ token: 'x', expiresAt: 1 }), /operator_login_denied/, 'an expired session is not continued');
});

test('a stored encoder pose is used only for the same robot, Follower and calibration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pose-'));
  const record = path.join(dir, 'commissioning.json');
  const write = (over = {}) => fs.writeFileSync(record, JSON.stringify({ robotId: 'r1', followerSerial: 'S1', calibrationSha256: 'a', ...over }));
  write();
  const store = poseStore({ file: path.join(dir, 'last-pose.json'), commissioningFile: () => record, now: () => 5 });
  const pose = { shoulder_pan: -9.5, shoulder_lift: -101.2, elbow_flex: 96.2, wrist_flex: 80, wrist_roll: 85.5, gripper: 1.1 };
  assert.equal(store.load(), null, 'nothing read yet: no pose is invented');
  store.save({ shoulder_pan: 0 }, 'run');
  assert.equal(store.load(), null, 'a partial reading is not stored');
  store.save(pose, 'preflight');
  assert.deepEqual(store.load(), { measured: pose, at: 5, source: 'preflight' });
  for (const changed of [{ calibrationSha256: 'b' }, { robotId: 'r2' }, { followerSerial: 'S2' }]) { write(changed); assert.equal(store.load(), null); }
});

test('the Lab Session view sends the Operator token next to the device token, and names why the server cannot answer', async () => {
  const { StationBinding } = require('../station-binding');
  const { StationApi } = require('../station-api');
  const sent = [];
  let status = 200, historyStatus = 200;
  const fetchImpl = async (url, options = {}) => {
    const reply = (code, body) => ({ ok: code < 300, status: code, json: async () => body });
    if (url.endsWith('/devices/auth/challenge')) return reply(200, { nonce: 'n' });
    if (url.endsWith('/devices/auth/token')) return reply(200, { accessToken: 'vd1.access', expiresIn: 900 });
    if (url.endsWith('/devices/me')) return reply(200, { id: 'd', robotId: 'r' });
    sent.push(options.headers);
    if (url.includes('/robot-executions/history')) return reply(historyStatus, { executions: [{ id: 'old' }], truncated: false });
    return reply(status, { sessions: [{ id: 's' }], executions: [{ id: 'e' }] });
  };
  const api = new StationApi({ getConfig: () => ({ educationApi: 'https://api.example.test/api/v1' }), fetchImpl });
  const { privateKey } = require('node:crypto').generateKeyPairSync('ed25519');
  const identity = { apiBase: 'https://api.example.test/api/v1', deviceId: 'd', privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  const binding = Object.create(StationBinding.prototype);
  Object.assign(binding, { api, configDir: '/nowhere', _configuration: () => ({ identity }) });
  assert.deepEqual(await binding.labSession('operator-jwt'), { available: true, sessions: [{ id: 's' }], executions: [{ id: 'e' }], truncated: false, history: [{ id: 'old' }], historyTruncated: false });
  historyStatus = 404;   // a server without the history endpoint: the open sessions are still shown
  assert.deepEqual(await binding.labSession('operator-jwt'), { available: true, sessions: [{ id: 's' }], executions: [{ id: 'e' }], truncated: false, history: null, historyTruncated: false });
  assert.equal(sent[0].Authorization, 'Bearer vd1.access');
  assert.equal(sent[0]['X-Operator-Token'], 'operator-jwt');
  status = 404;
  assert.deepEqual(await binding.labSession('operator-jwt'), { available: false, reason: 'server_not_updated' });
  assert.equal((await binding.labSession(undefined)).available, false);
});

test('robot list: an Instructor is not sent to the School Administrator route, and classrooms are read together, merged in order', async () => {
  const { StationApi } = require('../station-api');
  const asked = []; let open = 0, most = 0;
  const api = new StationApi({ getConfig: () => ({ educationApi: 'https://api.example.test/api/v1' }), fetchImpl: async (url) => {
    const reply = (body) => ({ ok: true, status: 200, json: async () => body });
    asked.push(url.split('/api/v1')[1]);
    if (url.endsWith('/me/teaching-classrooms')) return reply([1, 2, 3].map((n) => ({ id: `c${n}`, organization_id: 'o', organization_name: 'School' })));
    open += 1; most = Math.max(most, open);
    await new Promise((done) => setTimeout(done, url.includes('c1') ? 20 : 5));   // the first classroom answers last
    open -= 1;
    return reply([{ robotId: url.includes('c3') ? 'r2' : 'r1', name: 'R', entitled: true, labSessionId: url.includes('c2') ? 'open' : null }]);
  } });
  api.session = { token: 't', expiresAt: Date.now() + 60000, organizations: [{ organizationId: 'o', roleCode: 'instructor' }] };
  const robots = await api.resources('o');
  assert.ok(!asked.some((path) => path.includes('education-admin')));
  assert.equal(most, 3);
  assert.deepEqual(robots.map((r) => [r.robotId, r.usage]), [['r1', 'in_lab_session'], ['r2', 'allocated']]);
});
