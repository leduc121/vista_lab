'use strict';
// A Station gets its own Edge identity without suspending, revoking or editing the device (and service) that already uses another key. Fake API, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const f = require('./support/fake-station.cjs');
const { StationApi } = require('../station-api');
const { adoptPhysicalIdentity } = require('../physical-identity');

async function rig(t) {
  const station = f.fakeStation();
  t.after(station.cleanup);
  const api = new StationApi({ getConfig: () => ({ educationApi: f.API, supabaseUrl: f.SUPABASE, supabaseAnonKey: 'anon' }), fetchImpl: station.backend.fetchImpl });
  await api.login({ email: 'admin-both@example.test', password: f.PASSWORD });
  const code = async (organizationId, robotId) => (await api.registerDevice(organizationId, { name: `physical-${Math.random().toString(16).slice(2, 8)}`, robotId })).enrollmentCode;
  return { station, api, code };
}
const adopt = (r, enrollmentCode, extra = {}) => adoptPhysicalIdentity({ configDir: r.station.configDir, api: r.api, enrollmentCode, ...extra });
const executionFile = (r) => path.join(r.station.configDir, 'execution.json');

test('a code for this Station robot and school gives it a new identity; the old device stays active and untouched', async (t) => {
  const r = await rig(t);
  const oldKey = fs.readFileSync(r.station.identity, 'utf8'), pair = r.station.bytes()['so101-pair.json'], commissioning = r.station.bytes()['commissioning.json'];
  const before = JSON.parse(fs.readFileSync(executionFile(r), 'utf8'));
  const result = await adopt(r, await r.code(f.ORG_OLD, f.ROBOT_OLD));
  const after = JSON.parse(fs.readFileSync(executionFile(r), 'utf8'));
  assert.equal(after.identity, path.join(r.station.configDir, 'edge-identities', `${result.deviceId}.json`));
  assert.notEqual(result.deviceId, f.DEVICE_OLD);
  assert.deepEqual({ ...after, identity: null }, { ...before, identity: null }, 'only the identity path changes');
  assert.equal(fs.readFileSync(r.station.identity, 'utf8'), oldKey, 'the previous key file is not edited');
  assert.equal(r.station.backend.state.devices.get(f.DEVICE_OLD).status, 'active', 'the previous device is not suspended');
  assert.equal(r.station.bytes()['so101-pair.json'], pair);
  assert.equal(r.station.bytes()['commissioning.json'], commissioning);
  assert.equal(JSON.parse(fs.readFileSync(result.backup, 'utf8')).identity, before.identity, 'the backup holds the old execution.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(after.identity).mode & 0o777, 0o600);   // POSIX modes only
  assert.equal(result.previousDeviceId, f.DEVICE_OLD);
});

test('the new identity is checked with its own key: wrong school, unbound or wrong robot are refused and leave nothing behind', async (t) => {
  const r = await rig(t);
  const before = fs.readFileSync(executionFile(r), 'utf8');
  for (const [organizationId, robotId, reason] of [[f.ORG_NEW, f.ROBOT_NEW, /edge_identity_wrong_school/], [f.ORG_OLD, undefined, /edge_identity_not_bound_to_resource/]]) {
    await assert.rejects(adopt(r, await r.code(organizationId, robotId)), reason);
  }
  assert.equal(fs.readFileSync(executionFile(r), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.join(r.station.configDir, 'edge-identities')), [], 'a refused key is removed');
  assert.equal(fs.readdirSync(r.station.configDir).filter((n) => n.startsWith('execution.json.bak')).length, 0);
});

test('a bad code, a missing Station file and a missing path are refused before anything is written', async (t) => {
  const r = await rig(t);
  await assert.rejects(adopt(r, 'not-a-code'), /enrollment_code_invalid/);
  await assert.rejects(adopt(r, await r.code(f.ORG_OLD, f.ROBOT_OLD), { python: '/nonexistent/python' }), /python_not_found/);
  await assert.rejects(adoptPhysicalIdentity({ configDir: path.join(r.station.root, 'empty'), api: r.api, enrollmentCode: 'x' }), /station_not_configured/);
  fs.writeFileSync(path.join(r.station.configDir, 'so101-pair.json'), JSON.stringify({}));
  await assert.rejects(adopt(r, 'x'), /station_school_not_pinned/);
});

test('without a code, a School Admin account registers a device bound to THIS Station robot and the Station adopts it', async (t) => {
  const station = f.fakeStation(); t.after(station.cleanup);
  const api = new StationApi({ getConfig: () => ({ educationApi: f.API, supabaseUrl: f.SUPABASE, supabaseAnonKey: 'anon' }), fetchImpl: station.backend.fetchImpl });
  let asked = null;
  const result = await adoptPhysicalIdentity({ configDir: station.configDir, api, obtainCode: async (target) => {
    asked = target; await api.login({ email: 'admin-both@example.test', password: f.PASSWORD });
    return (await api.registerDevice(target.organizationId, { name: 'SO-101 Physical Edge', robotId: target.robotId })).enrollmentCode;
  } });
  assert.deepEqual(asked, { organizationId: f.ORG_OLD, robotId: f.ROBOT_OLD });
  assert.equal(station.backend.state.devices.get(result.deviceId).robotId, f.ROBOT_OLD);
  assert.equal(station.backend.state.devices.get(f.DEVICE_OLD).status, 'active');
});

test('--check validates the Station and enrols nothing; agentDir and python are repointed only when given', async (t) => {
  const r = await rig(t);
  const check = await adopt(r, '', { dryRun: true });
  assert.deepEqual([check.dryRun, check.robotId, check.currentDeviceId], [true, f.ROBOT_OLD, f.DEVICE_OLD]);
  assert.equal(r.station.backend.state.devices.size, 1);
  const agentDir = path.join(r.station.root, 'release-new', 'edge', 'ubuntu-agent'); fs.mkdirSync(agentDir, { recursive: true });
  await adopt(r, await r.code(f.ORG_OLD, f.ROBOT_OLD), { agentDir });
  assert.equal(JSON.parse(fs.readFileSync(executionFile(r), 'utf8')).agentDir, agentDir);
});
