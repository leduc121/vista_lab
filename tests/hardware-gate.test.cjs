'use strict';
// D4: a Student session (or Demo mode) must never arm, move or reconfigure the physical robot. The real handlers of main.js are executed here against
// a REAL OperatorAuth talking to a fake Supabase/Education API and a FAKE edge (no port, no robot, no Electron).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { OperatorAuth } = require('../operator-auth');

const ORG = '11111111-1111-4111-8111-111111111111';
const cfg = { supabaseUrl: 'https://auth.example.test', supabaseAnonKey: 'anon', educationApi: 'https://api.example.test/api/v1' };
const PRIVILEGED = ['edge:connect', 'edge:calibration-start', 'edge:calibration-complete-step', 'edge:physical-arm', 'edge:safety-reset',
  'edge:teleop-configure', 'edge:teleop-enable', 'edge:teleop-deadman', 'edge:teleop-step', 'edge:teleop-reset'];
const ALWAYS_OPEN = ['edge:safety-estop', 'edge:physical-disarm'];
// Stop-type channels that D4 deliberately leaves exactly as they were (still the local-session rule, never the Operator rule): the change must not make stopping harder.
const STOP_UNCHANGED = ['edge:disconnect', 'edge:calibration-stop', 'edge:teleop-disable', 'edge:teleop-estop', 'edge:teleop-disconnect'];
const ARGS = {
  'edge:connect': [{ port: '/dev/fake', deviceId: 'f1', slot: 'follower-a', role: 'follower', confirmed: true }],
  'edge:calibration-start': [{ role: 'follower', slot: 'follower-a', port: '/dev/fake', profileId: 'p', confirmed: true }],
  'edge:calibration-complete-step': [], 'edge:physical-arm': [30, true], 'edge:safety-reset': [true],
  'edge:teleop-configure': ['pair-a', true], 'edge:teleop-enable': ['pair-a', true], 'edge:teleop-deadman': ['pair-a', true, true],
  'edge:teleop-step': [{ pairId: 'pair-a', leader: {}, sequence: 1, timestamp: 1, deadmanHeld: true }], 'edge:teleop-reset': ['pair-a', true],
  'edge:safety-estop': [], 'edge:physical-disarm': [], 'edge:disconnect': [{ slot: 'follower-a' }], 'edge:calibration-stop': [],
  'edge:teleop-disable': ['pair-a'], 'edge:teleop-estop': ['pair-a'], 'edge:teleop-disconnect': ['pair-a'],
};

/** Loads the real IPC registrations (requireOperator .. the Robot Control Station section) of main.js with fakes injected. */
function loadHandlers({ localSession, perms, password = 'pw', mock = false }) {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  /** The exact source text of one registration in main.js: a one-liner, or up to its closing `});`. */
  const registration = (channel) => {
    const i = main.indexOf(`registerHandle('${channel}'`); assert.ok(i > 0, `${channel} is registered in main.js`);
    const eol = main.indexOf('\n', i); const first = main.slice(i, eol);
    return /\{$/.test(first) ? main.slice(i, main.indexOf('\n  });', i) + 6) : first;
  };
  const defs = (name) => { const i = main.indexOf(`const ${name} =`); assert.ok(i > 0, name); return main.slice(i, main.indexOf('\n  };', i) > 0 && /\{\n/.test(main.slice(i, i + 120)) ? main.indexOf('\n  };', i) + 5 : main.indexOf('\n', i)); };
  const body = [defs('requireLocalSession'), defs('requireOperator'), ...[...PRIVILEGED, ...ALWAYS_OPEN, ...STOP_UNCHANGED].map(registration)].join('\n');
  const handlers = new Map(); const edgeCalls = []; const state = { perms };
  const fetchImpl = async (url, init = {}) => {
    const res = (status, b) => ({ ok: status < 300, status, json: async () => b });
    if (url.includes('grant_type=password')) return JSON.parse(init.body).password === password ? res(200, { access_token: 'jwt', expires_in: 3600 }) : res(400, {});
    if (url.endsWith('/me/permissions')) return init.headers.Authorization === 'Bearer jwt' ? res(200, state.perms) : res(401, {});
    throw new Error(`unexpected ${url}`);
  };
  const operatorAuth = new OperatorAuth({ getConfig: () => cfg, getOrganizationId: () => ORG, fetchImpl, recheckMs: 1000 });
  const scope = {
    registerHandle: (channel, fn) => handlers.set(channel, fn), operatorAuth, config: { mock },
    client: { getSession: () => (localSession ? { user: { id: 'student' } } : null) },
    robotStation: { assertEdgeMayUseHardware() {} },
    edgeSupervisor: { request: async (name, payload) => { edgeCalls.push(name); return { ok: true, name, payload }; } },
  };
  const names = Object.keys(scope);
  // eslint-disable-next-line no-new-func
  new Function(...names, `${body}`)(...names.map((n) => scope[n]));
  return { handlers, operatorAuth, edgeCalls, state };
}
const member = (roleCode, codes = ['robot.control'], status = 'active') => ({ memberships: [{ membershipId: 'm', organizationId: ORG, roleCode, status, permissionCodes: codes }] });
const call = (h, ch) => h.handlers.get(ch)(...ARGS[ch]);

test('every privileged hardware channel is registered and Demo mode / a Student session are no longer enough', async () => {
  for (const ch of PRIVILEGED) {
    for (const mock of [false, true]) {
      const h = loadHandlers({ localSession: !mock, perms: member('student'), mock });
      assert.ok(h.handlers.has(ch), ch);
      await assert.rejects(call(h, ch), /operator_required/, `${ch} (student session=${!mock}, mock=${mock})`);
      assert.equal(h.edgeCalls.length, 0, `${ch} must not reach the edge`);
    }
  }
});

test('a Student who signs in as Operator is refused, and still cannot use the channels afterwards', async () => {
  const h = loadHandlers({ localSession: true, perms: member('student') });
  await assert.rejects(h.operatorAuth.login({ email: 'kid@school.test', password: 'pw' }), /operator_access_denied:role_not_operator/);
  for (const ch of PRIVILEGED) await assert.rejects(call(h, ch), /operator_required/, ch);
  assert.equal(h.edgeCalls.length, 0);
});

test('an authorised Instructor (no Student session needed) can use every privileged channel; the request reaches the (fake) edge', async () => {
  for (const role of ['instructor', 'school_admin']) {
    const h = loadHandlers({ localSession: false, perms: member(role) });
    await h.operatorAuth.login({ email: 'op@school.test', password: 'pw' });
    for (const ch of PRIVILEGED) await assert.doesNotReject(call(h, ch), `${role} ${ch}`);
    assert.equal(h.edgeCalls.length, PRIVILEGED.length);
  }
});

test('an Operator who is not signed in is denied; one who loses the permission or the membership is denied at the next call', async () => {
  const h = loadHandlers({ localSession: false, perms: member('instructor') });
  await assert.rejects(call(h, 'edge:physical-arm'), /operator_required:not_signed_in/);
  await h.operatorAuth.login({ email: 'op@school.test', password: 'pw' });
  await assert.doesNotReject(call(h, 'edge:physical-arm'));
  h.state.perms = member('instructor', ['learning.read']);
  await assert.rejects(call(h, 'edge:physical-arm'), /operator_required:missing_robot_control/);
  const g = loadHandlers({ localSession: false, perms: member('instructor') });
  await g.operatorAuth.login({ email: 'op@school.test', password: 'pw' });
  g.state.perms = member('instructor', ['robot.control'], 'suspended');
  await assert.rejects(call(g, 'edge:safety-reset'), /operator_required/);
  g.operatorAuth.logout();
  await assert.rejects(call(g, 'edge:teleop-enable'), /operator_required/);
});

test('E-stop, disarm, disconnect and the stop paths stay available to everybody, signed in or not', async () => {
  const h = loadHandlers({ localSession: false, perms: member('student') });
  for (const ch of ALWAYS_OPEN) { await assert.doesNotReject(call(h, ch), ch); }
  assert.equal(h.edgeCalls.length, ALWAYS_OPEN.length);
  const g = loadHandlers({ localSession: true, perms: member('student') });
  for (const ch of STOP_UNCHANGED) await assert.doesNotReject(call(g, ch), `${ch} still works with a local session, exactly as before`);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  for (const ch of STOP_UNCHANGED) { const i = main.indexOf(`registerHandle('${ch}'`); const first = main.slice(i, main.indexOf('\n', i)); assert.doesNotMatch(/\{$/.test(first) ? main.slice(i, main.indexOf('\n  });', i)) : first, /requireOperator/, ch); }
});

test('the iot runtime connect handler and the program/LeLab channels keep their gates (source check)', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const handler = (name) => { const i = main.indexOf(`registerHandle('${name}'`); assert.ok(i > 0, name); return main.slice(i, main.indexOf('\n  registerHandle(', i + 10)); };
  assert.match(handler('iot:runtime-connect'), /await requireOperator\(\)/);
  for (const name of ['program:list', 'program:preflight', 'program:start', 'lelab:arm', 'lelab:start']) assert.match(handler(name), /operatorAuth\.assertAuthorized\(\)/, name);
  for (const name of ['program:stop', 'lelab:stop', 'lelab:disarm', 'edge:safety-estop', 'edge:physical-disarm']) assert.doesNotMatch(handler(name), /requireOperator|assertAuthorized|requireLocalSession/, `${name} must never be blockable`);
  // DSK-1 added the control-CONFIGURATION channels (they choose the runtime executable/profile, the IoT credential files and the Leader/Follower serials and calibration the Station uses).
  const CONFIGURATION = ['runtime:select-python', 'runtime:select-source', 'runtime:profile', 'iot:select-file', 'onboarding:save-devices', 'onboarding:import-calibration', 'onboarding:finalize'];
  for (const name of CONFIGURATION) assert.match(handler(name), /await requireOperator\(\)/, name);
  // VLA model demo: display only, but it downloads models and runs a local program, so it is Operator-only too
  const VLA = ['vla:status', 'vla:import', 'vla:run', 'vla:cancel'];
  for (const name of VLA) assert.match(handler(name), /await requireOperator\(\)/, name);
  assert.equal((main.match(/requireOperator\(\)/g) || []).length, PRIVILEGED.length + 1 + CONFIGURATION.length + VLA.length, '10 channels + iot connect + 7 configuration + 4 VLA channels (exact count: no gate may disappear or appear unnoticed)');
});
