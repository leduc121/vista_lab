const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { assertMayConnect, connectivityFacts } = require('../iot-policy');

const ok = { envEnabled: true, confirmed: true, certificateReady: true, localSession: true };

test('connection is denied unless EVERY condition holds (default deny)', () => {
  assert.equal(assertMayConnect(ok), true);
  for (const key of Object.keys(ok)) assert.throws(() => assertMayConnect({ ...ok, [key]: false }), undefined, key);
  for (const key of Object.keys(ok)) assert.throws(() => assertMayConnect({ ...ok, [key]: 'true' }), undefined, `${key} must be strictly boolean true`);
  assert.throws(() => assertMayConnect({}), /./);
  assert.throws(() => assertMayConnect({ ...ok, envEnabled: false }), /operator policy/);
  assert.throws(() => assertMayConnect({ ...ok, confirmed: false }), /xác nhận/);
});

test('four states are independent: connected MQTT never implies hardware, commissioning or authorization', () => {
  const connectedNoRobot = connectivityFacts({ envEnabled: true, optedIn: true, certificateReady: true, mqtt: { connected: true, runtimeKind: 'PHYSICAL_ROBOT' },
    physical: { state: 'NOT_COMMISSIONED', reasons: ['follower_not_connected', 'profile_missing'], follower: { connected: false }, armed: false } });
  assert.equal(connectedNoRobot.mqttConnectivity.state, 'CONNECTED');
  assert.equal(connectedNoRobot.hardwareDetected, false);
  assert.equal(connectedNoRobot.hardwareCommissioned, false);
  assert.equal(connectedNoRobot.physicalExecutionAuthorized, false);
  assert.equal(connectedNoRobot.runtimeKind, 'PHYSICAL_ROBOT');
});

test('detected but not commissioned, commissioned but not armed, armed but offline: each stays distinct', () => {
  const base = { envEnabled: true, optedIn: true, certificateReady: true };
  const detected = connectivityFacts({ ...base, mqtt: { connected: true }, physical: { state: 'NOT_COMMISSIONED', reasons: ['profile_missing'], follower: { connected: true }, armed: false } });
  assert.deepEqual([detected.hardwareDetected, detected.hardwareCommissioned, detected.physicalExecutionAuthorized], [true, false, false]);
  const ready = connectivityFacts({ ...base, mqtt: { connected: true }, physical: { state: 'READY', reasons: [], follower: { connected: true }, armed: false } });
  assert.deepEqual([ready.hardwareDetected, ready.hardwareCommissioned, ready.physicalExecutionAuthorized], [true, true, false]);
  const armedOffline = connectivityFacts({ ...base, mqtt: { connected: false }, physical: { state: 'ARMED', reasons: [], follower: { connected: true }, armed: true } });
  assert.deepEqual([armedOffline.hardwareCommissioned, armedOffline.physicalExecutionAuthorized], [true, false]);
  const armedOnline = connectivityFacts({ ...base, mqtt: { connected: true }, physical: { state: 'ARMED', reasons: [], follower: { connected: true }, armed: true } });
  assert.equal(armedOnline.physicalExecutionAuthorized, true);
});

test('a fake follower is never reported as detected hardware', () => {
  const f = connectivityFacts({ envEnabled: true, optedIn: true, certificateReady: true, mqtt: { connected: true },
    physical: { state: 'READY', reasons: [], fake: true, follower: { connected: true }, armed: true } });
  assert.deepEqual([f.hardwareDetected, f.hardwareCommissioned, f.physicalExecutionAuthorized], [false, false, false]);
});

test('missing or malformed status never reads as ready', () => {
  for (const physical of [null, undefined, {}, { state: 'READY' }, { state: 'READY', reasons: 'none', follower: { connected: true } }]) {
    const f = connectivityFacts({ envEnabled: true, optedIn: true, certificateReady: true, mqtt: { connected: true }, physical });
    assert.equal(f.hardwareCommissioned, false);
    assert.equal(f.physicalExecutionAuthorized, false);
  }
});

test('connectivity states: disabled by default, enabling needs the operator policy AND credentials AND an explicit opt-in', () => {
  const state = (o) => connectivityFacts({ mqtt: {}, physical: {}, ...o }).mqttConnectivity.state;
  assert.equal(state({ envEnabled: false, optedIn: false, certificateReady: true }), 'DISABLED');
  assert.equal(state({ envEnabled: true, optedIn: false, certificateReady: false }), 'ENABLED_BY_OPERATOR_NO_CREDENTIALS');
  assert.equal(state({ envEnabled: true, optedIn: false, certificateReady: true }), 'READY_TO_ENABLE');
  assert.equal(state({ envEnabled: true, optedIn: true, certificateReady: true }), 'ENABLED_NOT_CONNECTED');
});

test('main.js wiring: no MQTT connect outside the explicit IPC handler; the opt-in is memory-only and never persisted', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.equal((src.match(/'mqtt_connect'/g) || []).length, 1, 'exactly one mqtt_connect call');
  const handlerAt = src.indexOf("registerHandle('iot:runtime-connect'");
  assert.ok(handlerAt > 0 && src.indexOf("'mqtt_connect'") > handlerAt, 'mqtt_connect lives inside the iot:runtime-connect handler');
  assert.match(src, /assertMayConnect\(/);
  assert.match(src, /iot\.enabled = false;/, 'a saved config can never switch connectivity on');
  assert.ok(!/JSON\.stringify\([^)]*iotOptIn/.test(src), 'iotOptIn is never serialized');
  const startup = src.slice(src.indexOf('app.whenReady()'), src.indexOf("registerHandle('cfg:get'"));
  assert.ok(!/mqtt_connect|iot:runtime-connect|iotOptIn\s*=\s*true/.test(startup), 'nothing connects (or opts in) at startup');
  assert.match(src, /runtimeKind: 'PHYSICAL_ROBOT'/);
  assert.ok(!/hardwareEnabled\s*=\s*true|arm_hardware|physical_arm/.test(src.slice(handlerAt, handlerAt + 1800)), 'connecting never arms or enables hardware');
});

test('packaging: every local module required by main.js/preload.js is listed in build.files (a missing one crashes the packaged app)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const files = new Set(pkg.build.files);
  for (const entry of ['main.js', 'preload.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', entry), 'utf8');
    for (const m of src.matchAll(/require\('\.\/([\w-]+)'\)/g)) assert.ok(files.has(`${m[1]}.js`), `${m[1]}.js is required by ${entry} but missing from build.files`);
  }
});
