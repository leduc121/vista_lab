'use strict';
/**
 * A COPY-STYLE station in a temporary directory with a FAKE follower, and an in-memory stand-in for the parts of the Education API that Robot Setup
 * calls. Signatures are verified for real. Nothing here reads the real station configuration, opens a serial port or reaches the network.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FOLLOWER = 'FAKEFOLLOWER01';
const LEADER = 'FAKELEADER0001';
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORG_OLD = uuid(1), ORG_NEW = uuid(2), ORG_OTHER = uuid(3);
const ROBOT_OLD = uuid(11), ROBOT_NEW = uuid(12), ROBOT_UNENTITLED = uuid(13);
const DEVICE_OLD = uuid(21);
const API = 'http://127.0.0.1:3999/api/v1';
const SUPABASE = 'http://127.0.0.1:3998';
const PASSWORD = 'fake-password';
const JOINTS = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); };
const calibration = () => Object.fromEntries(JOINTS.map((name, i) => [name, { id: i + 1, drive_mode: 0, homing_offset: 10 * i, range_min: 800, range_max: 3200 }]));

function fakeBackend() {
  const state = {
    offline: false, calls: [], devices: new Map(), codes: new Map(), nonces: new Map(), tokens: new Map(), executions: [],
    users: {
      'admin-new@example.test': { memberships: [{ organizationId: ORG_NEW, roleCode: 'school_admin', status: 'active', permissionCodes: ['robot.control', 'education.devices.manage'] }] },
      'teacher-new@example.test': { memberships: [{ organizationId: ORG_NEW, roleCode: 'instructor', status: 'active', permissionCodes: ['robot.control'] }] },
      'admin-both@example.test': { memberships: [ORG_OLD, ORG_NEW].map((organizationId) => ({ organizationId, roleCode: 'school_admin', status: 'active', permissionCodes: ['robot.control', 'education.devices.manage'] })) },
      'student@example.test': { memberships: [{ organizationId: ORG_NEW, roleCode: 'student', status: 'active', permissionCodes: ['robot.control'] }] },
    },
    robots: {
      [ORG_OLD]: [{ id: ROBOT_OLD, name: 'SO101 Old', serialNo: 'OLD-001', ownership: 'assigned', adminState: 'available', usage: 'allocated' }],
      [ORG_NEW]: [{ id: ROBOT_NEW, name: 'SO101 New', serialNo: 'NEW-002', ownership: 'assigned', adminState: 'available', usage: 'allocated' }],
    },
  };
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const verify = (publicKey, message, signature) => crypto.verify(null, Buffer.from(message), crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' }), Buffer.from(signature, 'base64url'));
  const manage = (user, org) => state.users[user]?.memberships.some((m) => m.organizationId === org && m.permissionCodes.includes('education.devices.manage'));
  const deviceView = (d) => ({ id: d.id, organizationId: d.organizationId, name: d.name, deviceKind: 'edge_runtime', robotId: d.robotId, status: d.status });
  let counter = 100;

  function addDevice({ id = uuid(++counter), organizationId, robotId = null, publicKey = null, status = 'pending', name = `device-${counter}` }) {
    const device = { id, organizationId, robotId, publicKey, status, name }; state.devices.set(id, device); return device;
  }
  function issueCode(deviceId) { const code = `vd_${crypto.randomBytes(24).toString('base64url')}`; state.codes.set(code, deviceId); return code; }

  async function fetchImpl(input, init = {}) {
    const url = new URL(input);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : {};
    const route = url.pathname.replace(/^\/api\/v1/, '');
    state.calls.push(`${method} ${route}`);
    if (state.offline) throw new TypeError('fetch failed');
    if (route === '/auth/v1/token') return body.password === PASSWORD && state.users[body.email] ? json(200, { access_token: `user:${body.email}`, expires_in: 3600 }) : json(400, {});
    const bearer = String(init.headers?.Authorization || '').replace('Bearer ', '');
    let m;
    if (route === '/devices/enroll/start') {
      const id = state.codes.get(body.enrollmentCode);
      if (!id || state.devices.get(id).status !== 'pending') return json(404, {});
      const nonce = crypto.randomBytes(8).toString('hex'); state.nonces.set(id, nonce); return json(201, { deviceId: id, nonce });
    }
    if (route === '/devices/enroll/complete') {
      const device = state.devices.get(body.deviceId);
      if (!device || !verify(body.publicKey, `vista-device-enroll:v1:${body.deviceId}:${state.nonces.get(body.deviceId)}`, body.signature)) return json(401, {});
      device.publicKey = body.publicKey; device.status = 'active'; return json(201, { deviceId: device.id, status: 'active' });
    }
    if (route === '/devices/auth/challenge') {
      if (state.devices.get(body.deviceId)?.status !== 'active') return json(401, {});
      const nonce = crypto.randomBytes(8).toString('hex'); state.nonces.set(body.deviceId, nonce); return json(200, { nonce });
    }
    if (route === '/devices/auth/token') {
      const device = state.devices.get(body.deviceId);
      if (device?.status !== 'active' || !verify(device.publicKey, `vista-device-auth:v1:${body.deviceId}:${state.nonces.get(body.deviceId)}`, body.signature)) return json(401, {});
      return json(200, { accessToken: `vd1.${device.id}`, expiresIn: 900 });
    }
    if (route.startsWith('/devices/me')) {
      const device = state.devices.get(bearer.replace('vd1.', ''));
      if (device?.status !== 'active') return json(401, {});
      if (route === '/devices/me') return json(200, deviceView(device));
      return json(200, { executions: state.executions.filter((e) => e.organizationId === device.organizationId) });
    }
    const user = bearer.replace('user:', '');
    if (!state.users[user]) return json(401, {});
    if (route === '/me/permissions') return json(200, { system: [], memberships: state.users[user].memberships });
    if (route === '/me/teaching-classrooms') return json(200, state.users[user].memberships.map((x, i) => ({ id: uuid(900 + i), organization_id: x.organizationId, organization_name: x.organizationId === ORG_NEW ? 'Trường Mới' : 'Trường Cũ', name: 'Lớp', status: 'active' })));
    if ((m = route.match(/^\/classrooms\/[^/]+\/lab-robots$/))) {
      const org = state.users[user].memberships[0].organizationId;
      return json(200, (state.robots[org] || []).map((r) => ({ robotId: r.id, name: r.name, serialNo: r.serialNo, entitled: r.ownership === 'assigned', status: 'available', operationalStatus: 'available' })));
    }
    if ((m = route.match(/^\/education-admin\/organizations\/([^/]+)\/robots$/))) {
      if (!manage(user, m[1])) return json(404, {});
      return json(200, (state.robots[m[1]] || []).map((r) => ({ ...r, school: { id: m[1], name: m[1] === ORG_NEW ? 'Trường Mới' : 'Trường Cũ' } })));
    }
    if ((m = route.match(/^\/education-admin\/organizations\/([^/]+)\/devices(?:\/([^/]+)(?:\/(suspend|resume))?)?$/))) {
      const [, org, id, action] = m;
      if (!manage(user, org)) return json(404, {});
      if (!id && method === 'POST') {
        const device = addDevice({ organizationId: org, robotId: body.robotId || null, name: body.name });
        return json(201, { device: deviceView(device), enrollmentCode: issueCode(device.id) });
      }
      if (!id) return json(200, [...state.devices.values()].filter((d) => d.organizationId === org).map(deviceView));
      const device = state.devices.get(id);
      if (!device || device.organizationId !== org) return json(404, {});
      // the real contract (device-provisioning.service.ts): only an active device can be suspended and only a suspended one resumed; a withdrawn device is final
      if (action === 'suspend' && device.status !== 'active' && device.status !== 'suspended') return json(409, {});
      if (action === 'resume' && device.status !== 'suspended') return json(409, {});
      if (action) device.status = action === 'suspend' ? 'suspended' : 'active';
      return json(200, deviceView(device));
    }
    return json(404, {});
  }
  return { state, fetchImpl, addDevice, issueCode };
}

/** A station bound to the OLD resource, physical commissioning present, exactly the layout of an installed station. */
function fakeStation(backend = fakeBackend()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-setup-'));
  const configDir = path.join(root, 'userData');
  const followerCal = path.join(root, 'calibration', 'so_follower', 'fake_follower.json');
  const leaderCal = path.join(root, 'calibration', 'so_leader', 'fake_leader.json');
  writeJson(followerCal, calibration()); writeJson(leaderCal, calibration());
  const agentDir = path.join(root, 'release-fake', 'edge', 'ubuntu-agent');
  fs.mkdirSync(path.join(agentDir, 'vista_edge'), { recursive: true });
  const python = path.join(root, 'python'); fs.writeFileSync(python, '');

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const identity = path.join(root, 'old-device.json');
  writeJson(identity, { apiBase: API, deviceId: DEVICE_OLD, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  backend.addDevice({ id: DEVICE_OLD, organizationId: ORG_OLD, robotId: ROBOT_OLD, status: 'active', publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });

  const commissioning = path.join(configDir, 'commissioning.json');
  writeJson(commissioning, { schema: 'vista.so101.commissioning.v1', robotId: ROBOT_OLD, followerSerial: FOLLOWER, calibrationFile: followerCal,
    calibrationSha256: sha(followerCal), ownerApprovedBy: 'Owner', jointLimitsDeg: { shoulder_pan: [-90, 90] } });
  writeJson(path.join(configDir, 'execution.json'), { agentDir, python, identity, commissioning, modelDir: path.join(root, 'model') });
  const side = (usbSerial, file) => ({ usbSerial, acceptedConfigNames: [path.basename(file)], calibrationDir: path.dirname(file), calibrationSha256: sha(file) });
  writeJson(path.join(configDir, 'so101-pair.json'), { schema: 'vista.so101.pair.v1', pairId: 'so101-pair', operatorOrganizationId: ORG_OLD,
    leader: side(LEADER, leaderCal), follower: side(FOLLOWER, followerCal) });

  const bytes = () => Object.fromEntries(['execution.json', 'so101-pair.json', 'commissioning.json'].map((n) => [n, fs.readFileSync(path.join(configDir, n), 'utf8')]));
  const calibrationBytes = () => fs.readFileSync(followerCal, 'utf8') + fs.readFileSync(leaderCal, 'utf8');
  return { root, configDir, followerCal, leaderCal, identity, commissioning, backend, bytes, calibrationBytes, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

module.exports = { fakeBackend, fakeStation, writeJson, uuid, FOLLOWER, LEADER, ORG_OLD, ORG_NEW, ORG_OTHER, ROBOT_OLD, ROBOT_NEW, ROBOT_UNENTITLED, DEVICE_OLD, API, SUPABASE, PASSWORD };
