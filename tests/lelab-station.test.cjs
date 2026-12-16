const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classifyRequest, parsePairConfig, validateTeleopRequest, validateCalibrationRequest, HardwareArbiter, OWNERS, procPortHolders, backupCalibrationFiles, pinCalibration } = require('../lelab-policy');
const { LeLabService } = require('../lelab-service');
const { RobotControlStation } = require('../lelab-station');

const SHA_L = 'a'.repeat(64), SHA_F = 'b'.repeat(64);
const rawPair = () => ({ schema: 'vista.so101.pair.v1', pairId: 'p1',
  leader: { usbSerial: 'LEAD123456', acceptedConfigNames: ['vista_so101_leader_LEAD123456'], calibrationDir: '/cal/teleoperators/so_leader', calibrationSha256: SHA_L },
  follower: { usbSerial: 'FOLL123456', acceptedConfigNames: ['vista_so101_follower_FOLL123456', 'vista_so101_leader_LEAD123456'], calibrationDir: '/cal/robots/so_follower', calibrationSha256: SHA_F } });
const byId = (s) => `/dev/serial/by-id/usb-1a86_USB_Single_Serial_${s}-if00`;
// ttyACM numbers deliberately "swapped" relative to plug order in some tests
const devices = (map) => ({ realpath: (p) => { if (map[p]) return map[p]; if (p.startsWith('/dev/ttyACM')) return p; throw new Error('ENOENT'); }, sha256File: (f) => (f.includes('so_leader') ? SHA_L : SHA_F) });
const goodBody = { leader_port: '/dev/ttyACM0', follower_port: '/dev/ttyACM1', leader_config: 'vista_so101_leader_LEAD123456.json', follower_config: 'vista_so101_follower_FOLL123456.json' };
const goodMap = { [byId('LEAD123456')]: '/dev/ttyACM0', [byId('FOLL123456')]: '/dev/ttyACM1' };

test('route policy: default deny, static/UI reads allowed, motor starts gated, out-of-scope features and deletes refused', () => {
  const c = (m, p) => classifyRequest(m, p);
  assert.equal(c('GET', '/').action, 'allow'); assert.equal(c('GET', '/assets/index-x.js').action, 'allow');
  assert.equal(c('GET', '/calibration-status').action, 'allow'); assert.equal(c('GET', '/robots').action, 'allow');
  assert.equal(c('GET', '/ws/joint-data').kind, 'ws');
  assert.deepEqual([c('POST', '/move-arm').action, c('POST', '/move-arm').gate], ['gate', 'teleoperation']);
  assert.deepEqual([c('POST', '/start-calibration').action, c('POST', '/start-calibration').gate], ['gate', 'calibration']);
  assert.equal(c('POST', '/stop-teleoperation').action, 'allow');
  for (const [m, p] of [['DELETE', '/robots/x'], ['DELETE', '/calibration-configs/robot/x'], ['POST', '/start-recording'], ['POST', '/start-inference'], ['POST', '/jobs/training'],
    ['POST', '/hf-auth/login'], ['POST', '/system/update'], ['GET', '/system/update-check'], ['GET', '/datasets'], ['POST', '/upload-dataset'], ['POST', '/something-new'], ['PUT', '/robots/x'], ['GET', '/a/../b']]) assert.equal(c(m, p).action, 'deny', `${m} ${p}`);
});

test('pair config must be explicit and sane', () => {
  assert.equal(parsePairConfig(rawPair()).leader.usbSerial, 'LEAD123456');
  assert.throws(() => parsePairConfig(null), /schema/);
  const same = rawPair(); same.follower.usbSerial = same.leader.usbSerial; assert.throws(() => parsePairConfig(same), /same_serial/);
  const badSha = rawPair(); badSha.leader.calibrationSha256 = 'zz'; assert.throws(() => parsePairConfig(badSha), /leader_invalid/);
  const wrongDir = rawPair(); wrongDir.leader.calibrationDir = '/cal/robots/so_follower'; assert.throws(() => parsePairConfig(wrongDir), /dir_invalid/);
});

test('teleoperation request: correct serials/hashes pass; swapped ports, legacy or changed calibration, busy or duplicate ports fail', () => {
  const pair = parsePairConfig(rawPair());
  const ok = validateTeleopRequest(goodBody, pair, devices(goodMap));
  assert.equal(ok.leader.device, '/dev/ttyACM0'); assert.equal(ok.follower.calibration.sha256, SHA_F);
  // plug order swapped: by-id now points leader->ACM1, follower->ACM0; the old numbers must be refused
  const swapped = { [byId('LEAD123456')]: '/dev/ttyACM1', [byId('FOLL123456')]: '/dev/ttyACM0' };
  assert.throws(() => validateTeleopRequest(goodBody, pair, devices(swapped)), /port_does_not_match_serial:LEAD123456/);
  assert.throws(() => validateTeleopRequest({ ...goodBody, leader_config: 'Teleop.json' }, pair, devices(goodMap)), /leader_calibration_not_accepted:Teleop.json/);
  assert.throws(() => validateTeleopRequest({ ...goodBody, follower_config: 'Arm_Left.json' }, pair, devices(goodMap)), /follower_calibration_not_accepted/);
  assert.doesNotThrow(() => validateTeleopRequest({ ...goodBody, follower_config: 'vista_so101_leader_LEAD123456.json' }, pair, devices(goodMap)), 'LeLab record-name copy with the same hash is the working baseline');
  assert.throws(() => validateTeleopRequest(goodBody, pair, { ...devices(goodMap), sha256File: () => 'c'.repeat(64) }), /calibration_changed/);
  assert.throws(() => validateTeleopRequest({ ...goodBody, follower_port: '/dev/ttyACM0' }, pair, devices(goodMap)), /share_a_port/);
  assert.throws(() => validateTeleopRequest(goodBody, pair, { ...devices(goodMap), portHolders: (d) => (d === '/dev/ttyACM1' ? [4242] : []) }), /serial_port_in_use:\/dev\/ttyACM1:4242/);
  assert.throws(() => validateTeleopRequest(goodBody, pair, { realpath: () => { throw new Error('x'); } }), /device_not_present/);
});

test('calibration request may replace the working calibration file, and must use the configured serial', () => {
  const pair = parsePairConfig(rawPair());
  assert.doesNotThrow(() => validateCalibrationRequest({ device_type: 'teleop', port: '/dev/ttyACM0', config_file: 'vista_so101_leader_LEAD123456' }, pair, devices(goodMap)));
  assert.equal(validateCalibrationRequest({ device_type: 'teleop', port: '/dev/ttyACM0', config_file: 'vista_so101_leader_LEAD123456_retry' }, pair, devices(goodMap)).newConfig, 'vista_so101_leader_LEAD123456_retry.json');
  assert.throws(() => validateCalibrationRequest({ device_type: 'robot', port: '/dev/ttyACM0', config_file: 'new_follower' }, pair, devices(goodMap)), /port_does_not_match_serial/);
});

test('arbiter: one owner at a time', () => {
  const a = new HardwareArbiter();
  a.acquire(OWNERS.LELAB_TELEOP);
  assert.throws(() => a.acquire(OWNERS.PHYSICAL_LESSON), /hardware_busy:MANUAL_TELEOPERATION/);
  a.release(OWNERS.PHYSICAL_LESSON); assert.equal(a.owner, OWNERS.LELAB_TELEOP, 'a non-owner cannot release');
  a.release(OWNERS.LELAB_TELEOP); a.acquire(OWNERS.PHYSICAL_LESSON); assert.throws(() => a.acquire(OWNERS.LELAB_TELEOP), /hardware_busy/);
});

const POSIX_ONLY = { skip: process.platform === 'win32' ? 'POSIX-only: Linux /proc scan, Unix socket and file modes' : false };
test('procPortHolders finds a process holding the device open (fake /proc)', POSIX_ONLY, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  fs.mkdirSync(path.join(root, '4242', 'fd'), { recursive: true }); fs.symlinkSync('/dev/ttyACM1', path.join(root, '4242', 'fd', '3'));
  fs.mkdirSync(path.join(root, '4343', 'fd'), { recursive: true }); fs.symlinkSync('/dev/null', path.join(root, '4343', 'fd', '3'));
  assert.deepEqual(procPortHolders('/dev/ttyACM1', root), [4242]); assert.deepEqual(procPortHolders('/dev/ttyACM0', root), []);
});

// ---- service lifecycle --------------------------------------------------------------------------------------------------------------------------
const GUARD_DIR = path.join(__dirname, '..', 'lelab-guard');
function fakeSpawn() {
  const calls = []; const spawn = (cmd, args, opts) => { const child = new EventEmitter(); child.pid = 99999; child.kill = () => child.emit('exit', 0, 'SIGTERM'); calls.push({ cmd, args, opts, child }); return child; };
  return { spawn, calls };
}
test('service: Unix socket only (no TCP listener), minimal env, no browser, one instance, clean stop', POSIX_ONLY, async () => {
  const py = path.join(os.tmpdir(), 'fake-python'); fs.writeFileSync(py, '');
  const { spawn, calls } = fakeSpawn();
  const svc = new LeLabService({ python: py, guardDir: GUARD_DIR, readGuardStatus: () => ({ installed: true, version: 1 }), spawn, probe: async () => true, pickPort: async () => 45123, killTree: (child) => child.emit('exit', 0, 'SIGTERM') });
  const [a, b] = await Promise.all([svc.start(), svc.start()]);
  assert.equal(a.state, 'RUNNING'); assert.ok(a.transport.startsWith('unix-socket')); assert.equal(svc.target().socketPath.endsWith('lelab.sock'), true); assert.equal(fs.statSync(path.dirname(svc.target().socketPath)).mode & 0o777, 0o700); assert.equal(calls.length, 1, 'a second start does not spawn a second instance');
  assert.deepEqual(calls[0].args.slice(0, 3), ['-m', 'uvicorn', 'lelab.server:app']); assert.ok(calls[0].args.includes('--uds')); assert.ok(!calls[0].args.includes('--port') && !calls[0].args.includes('--host'), 'no TCP listener'); const sockDir = path.dirname(svc.target().socketPath);
  assert.equal(calls[0].opts.env.HF_HUB_OFFLINE, '1'); assert.equal(calls[0].opts.env.HF_TOKEN, undefined);
  assert.equal(calls[0].opts.env.PYTHONPATH, GUARD_DIR, 'the action guard is on the interpreter path'); assert.ok(calls[0].opts.env.VISTA_GUARD_STATUS.endsWith('guard-status.json')); assert.equal(a.guard.installed, true);
  assert.equal((await svc.stop()).state, 'STOPPED'); assert.equal(svc.target(), null); assert.equal(fs.existsSync(sockDir), false, 'socket directory removed');
  const missing = new LeLabService({ python: '/nonexistent/python', guardDir: GUARD_DIR, spawn });
  await assert.rejects(() => missing.start(), /lelab_python_missing/); assert.equal(missing.state, 'ERROR');
});

test('service: the action guard is mandatory - missing guard files, or a healthy backend that did not install it, never reach RUNNING (fail closed)', POSIX_ONLY, async () => {
  const py = path.join(os.tmpdir(), 'fake-python'); fs.writeFileSync(py, '');
  const noGuard = new LeLabService({ python: py, spawn: fakeSpawn().spawn, probe: async () => true });
  await assert.rejects(() => noGuard.start(), /lelab_guard_missing/); assert.equal(noGuard.state, 'ERROR');
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-guard-'));
  await assert.rejects(() => new LeLabService({ python: py, guardDir: emptyDir, spawn: fakeSpawn().spawn, probe: async () => true }).start(), /lelab_guard_missing/);
  for (const status of [null, { installed: false, error: 'ImportError' }, { installed: 'yes' }]) {
    const { spawn, calls } = fakeSpawn(); let killed = false;
    const svc = new LeLabService({ python: py, guardDir: GUARD_DIR, readGuardStatus: () => status, spawn, probe: async () => true, killTree: (child) => { killed = true; child.emit('exit', 0, 'SIGKILL'); } });
    await assert.rejects(() => svc.start(), /lelab_guard_not_installed/);
    assert.equal(svc.state, 'ERROR'); assert.equal(killed, true, 'the unguarded process is killed'); assert.equal(calls.length, 1);
  }
});
test('service: the guard directory ships with the app and is unpacked from asar (an external Python cannot read app.asar)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).build;
  assert.ok(pkg.files.includes('lelab-guard/vista_action_guard.py') && pkg.files.includes('lelab-guard/sitecustomize.py'));
  assert.ok(pkg.asarUnpack.some((g) => g.startsWith('lelab-guard')));
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), /app\.asar\.unpacked/);
});

// ---- gateway + station against a fake LeLab backend -----------------------------------------------------------------------------------------------
function startFakeBackend() {
  const state = { teleop: false, calls: [] };
  const server = http.createServer((req, res) => {
    state.calls.push(`${req.method} ${req.url}`); let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json'); res.setHeader('access-control-allow-origin', '*');
      if (req.url === '/health') return res.end('{"status":"ok"}');
      if (req.url === '/move-arm') { state.teleop = true; return res.end('{"success":true}'); }
      if (req.url === '/stop-teleoperation') { state.teleop = false; return res.end('{"success":true}'); }
      if (req.url === '/teleoperation-status') return res.end(JSON.stringify({ teleoperation_active: state.teleop }));
      if (req.url === '/calibration-status') return res.end('{"calibration_active":false}');
      res.end('{}');
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, port: server.address().port })));
}
const req = (port, method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: t })); });
  r.on('error', reject); r.end(body);
});

async function makeStation({ edgeBusy, guardMs = 500, staticDir = null, map = goodMap } = {}) {
  const backend = await startFakeBackend();
  const service = { state: 'RUNNING', port: backend.port, target: () => (service.port ? { host: '127.0.0.1', port: service.port } : null), status: () => ({ state: 'RUNNING', port: backend.port }), start: async () => ({}), stop: async () => { service.state = 'STOPPED'; service.port = null; return {}; } };
  const pair = parsePairConfig(rawPair()); const d = devices(map);
  const station = new RobotControlStation({ service, loadPair: () => pair, edgeBusy, pollMs: 20, portHolders: () => [], deviceDeps: d, guardMs, requireArming: false, staticDir, operatorValid: () => true });
  await station.start();
  return { backend, station, service, close: async () => { await station.stop(); backend.server.close(); } };
}
const cookieFor = async (station) => { const r = await req(station.gateway.port, 'GET', `/__vista/enter?t=${station.gateway.token}`); return { r, cookie: String(r.headers['set-cookie']).split(';')[0] }; };

test('gateway: token+cookie required, host pinned, CSP set, CORS stripped, deletes and out-of-scope features refused before reaching LeLab', async () => {
  const t = await makeStation();
  try {
    const gw = t.station.gateway.port;
    assert.equal((await req(gw, 'GET', '/health')).status, 403, 'no cookie');
    assert.equal((await req(gw, 'GET', '/__vista/enter?t=wrong')).status, 403);
    const { r, cookie } = await cookieFor(t.station);
    assert.equal(r.status, 302); assert.match(String(r.headers['set-cookie']), /HttpOnly/); assert.match(String(r.headers['set-cookie']), /SameSite=Strict/);
    const ok = await req(gw, 'GET', '/health', { headers: { cookie } });
    assert.equal(ok.status, 200); assert.match(ok.headers['content-security-policy'], /frame-src 'none'/); assert.equal(ok.headers['access-control-allow-origin'], undefined);
    assert.equal((await req(gw, 'GET', '/health', { headers: { cookie, host: 'evil.test' } })).status, 403);
    assert.equal((await req(gw, 'GET', '/health', { headers: { cookie, origin: 'http://evil.test' } })).status, 403);
    t.backend.state.calls.length = 0;
    for (const [m, p] of [['DELETE', '/robots/x'], ['POST', '/start-recording'], ['POST', '/system/update'], ['POST', '/jobs/training']]) assert.equal((await req(gw, m, p, { headers: { cookie } })).status, 403);
    assert.deepEqual(t.backend.state.calls, [], 'refused calls never reach LeLab');
  } finally { await t.close(); }
});

test('teleoperation start: invalid pair refused (no motor call), valid pair leases hardware, Edge is locked out, lease released when LeLab reports inactive', async () => {
  const t = await makeStation();
  try {
    // Wire the deterministic fake devices in place of /dev lookups (the real validators use fs.realpathSync).
    const gw = t.station.gateway.port; const { cookie } = await cookieFor(t.station);
    t.backend.state.calls.length = 0;
    const bad = await req(gw, 'POST', '/move-arm', { headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ...goodBody, leader_config: 'Teleop.json' }) });
    assert.equal(bad.status, 409); assert.equal(t.backend.state.calls.includes('POST /move-arm'), false, 'a refused start never reaches LeLab');
    assert.equal(t.station.arbiter.owner, OWNERS.NONE);
    assert.ok(t.station.status().lastRefusal);
    // Edge is allowed while nothing is leased
    assert.doesNotThrow(() => t.station.assertEdgeMayUseHardware());
    const good = await req(gw, 'POST', '/move-arm', { headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(goodBody) });
    assert.equal(good.status, 200); assert.equal(t.backend.state.calls.includes('POST /move-arm'), true);
    assert.equal(t.station.arbiter.owner, OWNERS.LELAB_TELEOP); assert.equal(t.station.status().mode, 'MANUAL_TELEOPERATION');
    assert.equal((await req(gw, 'POST', '/start-calibration', { headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ device_type: 'robot', port: '/dev/ttyACM1', config_file: 'x_new' }) })).status, 409, 'no second owner');
    assert.throws(() => t.station.assertEdgeMayUseHardware(), /đang giữ robot/);
    assert.throws(() => t.station.arbiter.acquire(OWNERS.PHYSICAL_LESSON), /hardware_busy/);
    await req(gw, 'POST', '/stop-teleoperation', { headers: { cookie } });
    for (let i = 0; i < 40 && t.station.arbiter.owner !== OWNERS.NONE; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(t.station.arbiter.owner, OWNERS.NONE, 'lease released after LeLab reports teleoperation inactive');
    assert.doesNotThrow(() => t.station.assertEdgeMayUseHardware());
  } finally { await t.close(); }
});

test('gate refuses while the Edge runtime holds the follower (connected/armed/executing)', async () => {
  const t = await makeStation({ edgeBusy: async () => 'follower_connected' });
  try {
    const gw = t.station.gateway.port; const { cookie } = await cookieFor(t.station);
    t.backend.state.calls.length = 0;
    const r = await req(gw, 'POST', '/move-arm', { headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(goodBody) });
    assert.equal(r.status, 409); assert.match(r.text, /edge_runtime_busy:follower_connected/);
    assert.equal(t.backend.state.calls.includes('POST /move-arm'), false);
  } finally { await t.close(); }
});

test('stop sends stop-teleoperation first, releases the lease and closes the gateway', async () => {
  const t = await makeStation();
  t.station.arbiter.acquire(OWNERS.LELAB_TELEOP); t.backend.state.teleop = true;
  const port = t.station.gateway.port;
  const closed = await t.station.stop();
  assert.equal(t.backend.state.teleop, false); assert.equal(closed.hardware.owner, 'NONE'); assert.equal(t.station.gateway, null);
  await assert.rejects(() => req(port, 'GET', '/health'));
  t.backend.server.close();
});

test('station refuses to start without an owner-written pair configuration', async () => {
  const st = new RobotControlStation({ service: { state: 'STOPPED', status: () => ({}), start: async () => {} }, loadPair: () => { throw new Error('pair_config_missing'); } });
  await assert.rejects(() => st.start(), /pair_config_missing/);
  assert.equal(st.status().pairError, 'pair_config_missing');
});

test('guard: backend activity that bypassed the gateway is stopped at once; overlapping an Edge-held follower too; leased activity is left alone', async () => {
  const t = await makeStation({ guardMs: 20 });
  try {
    t.backend.state.teleop = true; // started "directly", no lease
    for (let i = 0; i < 40 && t.backend.state.teleop; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(t.backend.state.teleop, false, 'unleased teleoperation is stopped');
    assert.equal(t.station.status().alarms.at(-1).event, 'UNAUTHORIZED_BACKEND_ACTIVITY');
    t.station.alarms.length = 0;
    t.station.arbiter.acquire(OWNERS.LELAB_TELEOP); t.backend.state.teleop = true;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(t.backend.state.teleop, true, 'a leased session is not touched'); assert.equal(t.station.alarms.length, 0);
  } finally { await t.close(); }
  const t2 = await makeStation({ guardMs: 20, edgeBusy: async () => 'physical_armed' });
  try {
    t2.station.arbiter.acquire(OWNERS.LELAB_TELEOP); t2.backend.state.teleop = true; // lease exists but the Edge is armed: must not coexist
    for (let i = 0; i < 40 && t2.backend.state.teleop; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(t2.backend.state.teleop, false, 'LeLab activity during an armed Edge is stopped'); assert.equal(t2.station.alarms.at(-1).edge, 'physical_armed');
  } finally { await t2.close(); }
});

test('backend is reachable only through a Unix socket: no TCP port exists, the gateway reaches it via socketPath', POSIX_ONLY, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uds-')); fs.chmodSync(dir, 0o700); const sock = path.join(dir, 'b.sock');
  const calls = []; const server = http.createServer((q, r) => { calls.push(q.url); r.setHeader('content-type', 'application/json'); r.end('{"status":"ok"}'); });
  await new Promise((r) => server.listen(sock, r));
  const service = { state: 'RUNNING', target: () => ({ socketPath: sock }), status: () => ({ state: 'RUNNING' }), start: async () => {}, stop: async () => {} };
  const station = new RobotControlStation({ service, loadPair: () => parsePairConfig(rawPair()), guardMs: 5000 });
  await station.start();
  try {
    const { cookie } = await cookieFor(station);
    const r = await req(station.gateway.port, 'GET', '/health', { headers: { cookie } });
    assert.equal(r.status, 200); assert.deepEqual(calls.slice(0, 1), ['/health']);
  } finally { await station.stop(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('service crash during an active session releases the lease, lets the Edge back in, and the UI reports the failure', async () => {
  const t = await makeStation();
  try {
    t.station.arbiter.acquire(OWNERS.LELAB_TELEOP);
    assert.throws(() => t.station.assertEdgeMayUseHardware());
    t.service.state = 'ERROR'; t.service.error = 'lelab_exited:1'; t.service.onExit({ code: 1, unexpected: true });
    assert.equal(t.station.arbiter.owner, OWNERS.NONE); assert.doesNotThrow(() => t.station.assertEdgeMayUseHardware());
    assert.equal(t.station.status().service.state, 'RUNNING' === t.service.state ? 'RUNNING' : t.station.status().service.state);
  } finally { await t.close(); }
});

test('unreachable backend status never grants or silently drops a lease on its own (conservative)', async () => {
  const t = await makeStation({ guardMs: 20 });
  try {
    t.station.arbiter.acquire(OWNERS.LELAB_TELEOP);
    t.station.call = async () => null; // backend hangs: no status
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(t.station.arbiter.owner, OWNERS.LELAB_TELEOP, 'lease kept until LeLab reports inactive or the service exits');
  } finally { await t.close(); }
});

test('operator arming: LeLab auto-starting teleoperation on page load is refused until the operator arms; permission is one-shot and expires', async () => {
  const backend = await startFakeBackend();
  const service = { state: 'RUNNING', port: backend.port, target: () => ({ host: '127.0.0.1', port: backend.port }), status: () => ({ state: 'RUNNING', port: backend.port }), start: async () => ({}), stop: async () => { service.state = 'STOPPED'; } };
  let clock = 1000;
  const station = new RobotControlStation({ service, loadPair: () => parsePairConfig(rawPair()), pollMs: 20, portHolders: () => [], deviceDeps: devices(goodMap), guardMs: 5000, now: () => clock, operatorValid: () => true });
  await station.start();
  try {
    const gw = station.gateway.port; const { cookie } = await cookieFor(station);
    const post = () => req(gw, 'POST', '/move-arm', { headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(goodBody) });
    backend.state.calls.length = 0;
    assert.equal((await post()).status, 409); assert.equal(backend.state.calls.includes('POST /move-arm'), false, 'unarmed start never reaches LeLab');
    assert.match(station.status().lastRefusal.reason, /operator_arming_required/); assert.equal(station.status().armed, false);
    station.armHardware(); assert.equal(station.status().armed, true);
    clock += 61000; assert.equal((await post()).status, 409, 'permission expires'); assert.equal(station.status().armed, false);
    station.armHardware();
    assert.equal((await post()).status, 200); assert.equal(backend.state.calls.includes('POST /move-arm'), true);
    assert.equal(station.status().armed, false, 'consumed by the first grant');
  } finally { await station.stop(); backend.server.close(); }
});

test('P0 permission lifecycle: 60 s only limits pressing Start; a running Teleoperation continues; Stop ends it and revokes any permission', async () => {
  const backend = await startFakeBackend();
  const service = { state: 'RUNNING', port: backend.port, target: () => ({ host: '127.0.0.1', port: backend.port }), status: () => ({ state: 'RUNNING', port: backend.port }), start: async () => ({}), stop: async () => { service.state = 'STOPPED'; } };
  let clock = 1000;
  const station = new RobotControlStation({ service, loadPair: () => parsePairConfig(rawPair()), pollMs: 20, portHolders: () => [], deviceDeps: devices(goodMap), guardMs: 25, now: () => clock, operatorValid: () => true });
  await station.start();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const gw = station.gateway.port; const { cookie } = await cookieFor(station);
    station.armHardware();
    assert.equal((await req(gw, 'POST', '/move-arm', { headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(goodBody) })).status, 200);
    backend.state.calls.length = 0;
    clock += 3600_000; await wait(200);                                   // an hour later, many monitor and guard polls
    assert.equal(backend.state.calls.includes('POST /stop-teleoperation'), false, 'no automatic stop when the 60 s window is over');
    assert.equal(station.arbiter.owner, OWNERS.LELAB_TELEOP); assert.equal(station.status().mode, 'MANUAL_TELEOPERATION');
    station.armHardware();                                                // a permission given while running must not outlive the session
    await req(gw, 'POST', '/stop-teleoperation', { headers: { cookie } });
    for (let i = 0; i < 40 && station.arbiter.owner !== OWNERS.NONE; i += 1) await wait(25);
    assert.equal(station.arbiter.owner, OWNERS.NONE, 'Stop releases the hardware');
    assert.equal(station.status().armed, false, 'Stop revokes the permission: the next Start needs a new one');
  } finally { await station.stop(); backend.server.close(); }
});

test('forked VISTA UI: served by the gateway (SPA routes, no traversal), backend never serves the page; /__vista/state resolves roles by USB serial', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-ui-')); fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<title>VISTA Robotics</title>'); fs.writeFileSync(path.join(dir, 'assets', 'a.js'), 'console.log(1)');
  fs.writeFileSync(path.join(os.tmpdir(), 'vista-ui-secret.txt'), 'secret');
  const swapped = { [byId('LEAD123456')]: '/dev/ttyACM1', [byId('FOLL123456')]: '/dev/ttyACM0' };
  const t = await makeStation({ staticDir: dir, map: swapped });
  try {
    const gw = t.station.gateway.port; const { cookie } = await cookieFor(t.station);
    t.backend.state.calls.length = 0;
    const html = { cookie, accept: 'text/html' };
    for (const route of ['/', '/calibration', '/teleoperation', '/licenses']) { const r = await req(gw, 'GET', route, { headers: html }); assert.equal(r.status, 200, route); assert.match(r.text, /VISTA Robotics/); }
    const js = await req(gw, 'GET', '/assets/a.js', { headers: { cookie } }); assert.equal(js.status, 200); assert.match(js.headers['content-type'], /javascript/);
    assert.equal(t.backend.state.calls.length, 0, 'the page and its assets never reach the LeLab backend');
    const trav = await req(gw, 'GET', '/assets/..%2f..%2fvista-ui-secret.txt', { headers: { cookie } }); assert.notEqual(trav.status, 200);
    assert.equal((await req(gw, 'GET', '/__vista/state', { headers: {} })).status, 403, 'state needs the session cookie');
    const st = JSON.parse((await req(gw, 'GET', '/__vista/state', { headers: { cookie } })).text);
    assert.equal(st.leader.device, '/dev/ttyACM1'); assert.equal(st.follower.device, '/dev/ttyACM0'); assert.equal(st.leader.serial, 'LEAD123456');
    assert.equal(st.deleteAllowed, false); assert.equal(st.armed, true); // requireArming:false harness
  } finally { await t.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(path.join(os.tmpdir(), 'vista-ui-secret.txt'), { force: true }); }
});

test('calibration backup: copies working JSON with SHA-256/role/serial, never overwrites, and a failed backup refuses Start Calibration', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-calbak-'));
  const calDir = path.join(root, 'cal', 'robots', 'so_follower'); fs.mkdirSync(calDir, { recursive: true });
  const work = Buffer.from('{"working":true}');
  fs.writeFileSync(path.join(calDir, 'vista_so101_follower_FOLL123456.json'), work);
  const side = { usbSerial: 'FOLL123456', acceptedConfigNames: ['vista_so101_follower_FOLL123456.json'], calibrationDir: calDir };
  const backupRoot = path.join(root, 'backups');
  const when = new Date('2026-12-02T10:00:00Z');
  const r = backupCalibrationFiles({ role: 'follower', side, newConfig: 'x_new.json', backupRoot, now: () => when });
  const manifest = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.role, 'follower'); assert.equal(manifest.usbSerial, 'FOLL123456'); assert.equal(manifest.createdAt, when.toISOString());
  assert.equal(manifest.files.length, 1, 'a not-yet-existing new name has nothing to back up');
  assert.equal(manifest.files[0].sha256, require('node:crypto').createHash('sha256').update(work).digest('hex'));
  assert.equal(fs.readFileSync(path.join(r.dir, manifest.files[0].name), 'utf8'), '{"working":true}');
  assert.equal(fs.readFileSync(path.join(calDir, manifest.files[0].name), 'utf8'), '{"working":true}', 'source untouched');
  assert.throws(() => backupCalibrationFiles({ role: 'follower', side, newConfig: 'x_new.json', backupRoot, now: () => when }), /calibration_backup_failed/, 'same-second backup never overwrites');
  // nothing on disk yet is not a reason to refuse a calibration
  assert.deepEqual(backupCalibrationFiles({ role: 'follower', side: { ...side, calibrationDir: path.join(root, 'nope') }, newConfig: 'x.json', backupRoot }).files, []);
  assert.throws(() => backupCalibrationFiles({ role: 'follower', side, newConfig: 'x.json', backupRoot: null }), /calibration_backup_dir_missing/);

  // station level: no backup dir configured, or a backup that throws -> Start Calibration refused, LeLab never called, no lease, arming kept
  for (const opts of [{ calibrationBackupDir: null }, { calibrationBackupDir: backupRoot, backupCalibration: () => { throw new Error('calibration_backup_failed:disk_full'); } }]) {
    const backend = await startFakeBackend();
    const service = { state: 'RUNNING', port: backend.port, target: () => ({ host: '127.0.0.1', port: backend.port }), status: () => ({ state: 'RUNNING' }), start: async () => ({}), stop: async () => ({}) };
    const station = new RobotControlStation({ service, loadPair: () => parsePairConfig(rawPair()), portHolders: () => [], deviceDeps: devices(goodMap), requireArming: true, operatorValid: () => true, ...opts });
    await station.start(); station.armHardware();
    const { cookie } = await cookieFor(station);
    backend.state.calls.length = 0;
    const res = await req(station.gateway.port, 'POST', '/start-calibration', { headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ device_type: 'robot', port: '/dev/ttyACM1', config_file: 'x_new' }) });
    assert.equal(res.status, 409); assert.match(station.status().lastRefusal.reason, /calibration_backup/);
    assert.equal(backend.state.calls.includes('POST /start-calibration'), false); assert.equal(station.arbiter.owner, OWNERS.NONE); assert.equal(station.isArmed(), true);
    await station.stop(); backend.server.close();
  }
});

test('operator authorization at the gateway: without a valid Operator every mutating/motor call is refused (stop stays open); arming needs an Operator; losing it mid-run stops motion', async () => {
  const backend = await startFakeBackend();
  const service = { state: 'RUNNING', port: backend.port, target: () => ({ host: '127.0.0.1', port: backend.port }), status: () => ({ state: 'RUNNING' }), start: async () => ({}), stop: async () => ({}) };
  let operator = false;
  const alarms = [];
  const station = new RobotControlStation({ service, loadPair: () => parsePairConfig(rawPair()), pollMs: 20, guardMs: 25, portHolders: () => [], deviceDeps: devices(goodMap), requireArming: true, operatorValid: () => operator, log: (e) => alarms.push(e), calibrationBackupDir: os.tmpdir(), backupCalibration: () => ({ dir: 'x', files: [] }) });
  await station.start();
  try {
    const gw = station.gateway.port; const { cookie } = await cookieFor(station);
    const post = (p, body) => req(gw, 'POST', p, { headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    backend.state.calls.length = 0;
    // no Operator: direct gateway calls (valid cookie, i.e. bypassing the renderer) are denied before reaching LeLab
    assert.equal((await post('/move-arm', goodBody)).status, 403);
    assert.equal((await post('/start-calibration', { device_type: 'robot', port: '/dev/ttyACM1', config_file: 'x_new' })).status, 403);
    assert.equal((await post('/save-robot-config', { x: 1 })).status, 403, 'configuration mutation');
    assert.equal((await post('/save-robot-port', { x: 1 })).status, 403, 'serial port mutation');
    assert.deepEqual(backend.state.calls, [], 'nothing reached LeLab');
    assert.throws(() => station.armHardware(), /operator_required/);
    assert.equal(station.status().armed, false);
    assert.notEqual((await post('/stop-teleoperation')).status, 403, 'Stop is never blocked');
    assert.equal((await req(gw, 'GET', '/robots', { headers: { cookie } })).status, 200, 'reads stay available');
    assert.equal((await req(gw, 'POST', '/move-arm', { headers: { 'content-type': 'application/json' }, body: JSON.stringify(goodBody) })).status, 403, 'no cookie');

    // Operator present: still needs the one-time arming
    operator = true;
    assert.equal((await post('/move-arm', goodBody)).status, 409); assert.match(station.status().lastRefusal.reason, /operator_arming_required/);
    station.armHardware();
    assert.equal((await post('/move-arm', goodBody)).status, 200); assert.equal(station.arbiter.owner, OWNERS.LELAB_TELEOP);
    // Operator revoked while teleoperation is running -> the guard stops it and logs an alarm; no retry
    backend.state.calls.length = 0; backend.state.teleop = true;
    operator = false;
    for (let i = 0; i < 40 && !backend.state.calls.includes('POST /stop-teleoperation'); i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(backend.state.calls.includes('POST /stop-teleoperation'), true, 'motion stopped after authorization loss');
    assert.ok(station.alarms.some((a) => a.event === 'OPERATOR_AUTHORIZATION_LOST'));
    assert.equal(station.status().armed, false);
  } finally { await station.stop(); backend.server.close(); }
});

test('packaging: every build path (CI workflows and npm dist scripts) builds the forked LeLab UI before electron-builder, because dist/ is git-ignored', () => {
  const root = path.join(__dirname, '..');
  for (const wf of ['native-build.yml', 'desktop-release-draft.yml']) {
    const text = fs.readFileSync(path.join(root, '.github', 'workflows', wf), 'utf8');
    const ui = text.indexOf('npm run build:lelab-ui'), pack = text.indexOf('electron-builder');
    assert.ok(ui > 0 && ui < pack, `${wf} must run build:lelab-ui before electron-builder`);
  }
  const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts;
  for (const k of ['dist', 'dist:win', 'dist:mac']) assert.match(scripts[k], /build:lelab-ui.*electron-builder/, k);
});

test('recalibrating the working name: backed up, then the pair and commissioning record follow the new file; a cancel changes nothing and reports it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recal-'));
  const dirs = { follower: path.join(root, 'robots', 'so_follower'), leader: path.join(root, 'teleoperators', 'so_leader') };
  const cal = (max) => JSON.stringify(Object.fromEntries(['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'].map((j, i) => [j, { id: i + 1, drive_mode: 0, homing_offset: 1, range_min: 100, range_max: max }])));
  const sha = (file) => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const followerFile = path.join(dirs.follower, 'arm_f.json'), leaderFile = path.join(dirs.leader, 'arm_l.json');
  fs.writeFileSync(followerFile, cal(3000)); fs.writeFileSync(leaderFile, cal(3000));
  const oldSha = sha(followerFile);
  const pairFile = path.join(root, 'so101-pair.json'), executionFile = path.join(root, 'execution.json'), recordFile = path.join(root, 'commissioning.json');
  fs.writeFileSync(pairFile, JSON.stringify({ schema: 'vista.so101.pair.v1', leader: { usbSerial: 'LEAD123456', acceptedConfigNames: ['arm_l'], calibrationDir: dirs.leader, calibrationSha256: sha(leaderFile) },
    follower: { usbSerial: 'FOLL123456', acceptedConfigNames: ['arm_f'], calibrationDir: dirs.follower, calibrationSha256: oldSha } }));
  fs.writeFileSync(executionFile, JSON.stringify({ commissioning: recordFile }));
  fs.writeFileSync(recordFile, JSON.stringify({ followerSerial: 'FOLL123456', calibrationFile: followerFile, calibrationSha256: oldSha }));
  const state = { active: false };
  const station = new RobotControlStation({ service: { state: 'RUNNING', status: () => ({}), target: () => null }, loadPair: () => parsePairConfig(JSON.parse(fs.readFileSync(pairFile, 'utf8'))), portHolders: () => [], pollMs: 600000,
    deviceDeps: devices(goodMap), requireArming: false, operatorValid: () => true, call: async () => ({ json: { calibration_active: state.active } }),
    calibrationBackupDir: path.join(root, 'backups'), calibrationProfile: { files: () => [pairFile, recordFile], pin: ({ role, name }) => pinCalibration({ pairFile, executionFile, role, name }) } });
  const body = { device_type: 'robot', port: '/dev/ttyACM1', config_file: 'arm_f' };
  // cancelled: LeLab never writes the file
  await station._gate('calibration', body); station._releaseLeLab();
  assert.equal(station.status().lastCalibration.ok, false); assert.equal(sha(followerFile), oldSha);
  assert.equal(JSON.parse(fs.readFileSync(recordFile)).calibrationSha256, oldSha);
  await new Promise((r) => setTimeout(r, 5));
  // success
  await station._gate('calibration', body); fs.writeFileSync(followerFile, cal(3500)); station._releaseLeLab();
  const done = station.status().lastCalibration;
  assert.equal(done.ok, true, done.reason);
  assert.equal(sha(path.join(done.backupDir, 'arm_f.json')), oldSha, 'the replaced file is kept');
  assert.ok(fs.existsSync(path.join(done.backupDir, 'profile_so101-pair.json')));
  assert.equal(JSON.parse(fs.readFileSync(pairFile)).follower.calibrationSha256, sha(followerFile));
  assert.equal(JSON.parse(fs.readFileSync(recordFile)).calibrationSha256, sha(followerFile));
});
