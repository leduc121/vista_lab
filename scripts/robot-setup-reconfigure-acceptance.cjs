'use strict';
/**
 * STATION RECONFIGURATION on the Desktop (current station card, unbind, resume, robot changed on the Web, enrollment code), end to end through the real application window: temporary copy-style station, FAKE follower serials, an in-memory Education API on
 * loopback and a stand-in executor that only prints messages. HOME is a temporary directory, so nothing of this computer's station, runtime or
 * calibration is read. No serial port is opened and nothing outside loopback is contacted.
 *
 *   xvfb-run -a node scripts/robot-setup-acceptance.cjs [screenshot-dir]
 *   VISTA_SMOKE_EXECUTABLE=/path/to/installed/vista-lab-station runs the same flow against a packaged build.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const puppeteer = require('puppeteer-core');
const f = require('../tests/support/fake-station.cjs');

const root = path.join(__dirname, '..');
const shots = path.resolve(process.argv[2] || path.join(require('node:os').tmpdir(), 'vista-robot-oneclick-shots'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const slow = { ms: 0 };
const pass = (name) => { results.push(name); console.log(`PASS ${name}`); };

async function serve(backend) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      if (slow.ms) await sleep(slow.ms);
      const reply = await backend.fetchImpl(`http://127.0.0.1${req.url}`, { method: req.method, headers: { Authorization: req.headers.authorization }, body: body || undefined });
      res.writeHead(reply.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(await reply.json()));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server;
}
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

/** Stand-in for `python -m vista_edge.robot_execution`: lists one approved plan per resource; a run ends when Stop is written. No motor code. */
const EXECUTOR = (items) => `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a.includes('vista_edge.agent')) setInterval(() => {}, 1000);
else if (a.includes('--list')) console.log(JSON.stringify({ type: 'list', executions: ${JSON.stringify(items)} }));
else {
  // an agent with telemetry (only when the test home holds the marker); an older agent says nothing, like the installed release-bc0f90f
  if (a.includes('--run') && process.env.VISTA_EXECUTION_TELEMETRY === '1' && require('fs').existsSync(require('path').join(process.env.HOME, 'telemetry-on'))) {
    let t = 0; const send = () => { t += 0.1; console.log(JSON.stringify({ type: 'telemetry', schema: 'vista.so101.telemetry.v1', seq: Math.round(t * 10), t, source: 'fake-follower', phase: 'program', step: 0,
      measured: { shoulder_lift: t * 10, gripper: 5 }, commanded: { shoulder_lift: t * 10 + 1, gripper: 5 } })); }; setInterval(send, 100);
  }
  process.stdin.on('data', (d) => { if (String(d).includes('STOP')) { console.log(JSON.stringify({ type: 'result', state: 'STOPPED', physical: false, engine: 'fake-follower' })); process.exit(0); } }); }
`;

async function main() {
  fs.mkdirSync(shots, { recursive: true });
  const backend = f.fakeBackend();
  const station = f.fakeStation(backend);
  const server = await serve(backend);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const identity = JSON.parse(fs.readFileSync(station.identity, 'utf8'));
  fs.writeFileSync(station.identity, JSON.stringify({ ...identity, apiBase: `${origin}/api/v1` }));
  const item = (n, robotId) => ({ id: f.uuid(500 + n), robotId, valid: true, physical: false, steps: [{ op: 'home' }], context: { robot: { name: 'SO101', serialNo: String(n) }, studentName: 'Học sinh thử' } });
  const items = [item(1, f.ROBOT_OLD), item(2, f.ROBOT_NEW)];
  const execution = JSON.parse(fs.readFileSync(path.join(station.configDir, 'execution.json'), 'utf8'));
  fs.writeFileSync(execution.python, EXECUTOR(items));
  fs.chmodSync(execution.python, 0o755);
  const home = path.join(station.root, 'home');
  const edge = path.join(home, '.local', 'share', 'vista-edge');
  for (const dir of ['agent', 'venv/bin', 'model/so101']) fs.mkdirSync(path.join(edge, dir), { recursive: true });
  fs.writeFileSync(path.join(edge, 'venv/bin/python'), EXECUTOR([]), { mode: 0o755 });

  const original = station.bytes(), calibration = station.calibrationBytes();
  const errors = [];
  let child, browser, page, stderr = '';

  const launch = async (serials = `${f.FOLLOWER},${f.LEADER}`) => {
    const port = await freePort();
    const packaged = process.env.VISTA_SMOKE_EXECUTABLE;
    const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
    for (const key of Object.keys(env)) if (key.startsWith('VISTA_') || key.startsWith('XDG_CONFIG') || key.startsWith('HF_')) delete env[key];
    Object.assign(env, { HOME: home, NODE_ENV: 'test', VISTA_ELECTRON_DISABLE_GPU: '1', VISTA_DESKTOP_TEST_USER_DATA: station.configDir, VISTA_SETUP_TEST_SERIALS: serials,
      VISTA_EDUCATION_API: `${origin}/api/v1`, VISTA_SUPABASE_URL: origin, VISTA_SUPABASE_ANON_KEY: 'fake-anon-key' });
    child = spawn(packaged || require('electron'), [`--remote-debugging-port=${port}`, ...(packaged ? [] : [root])], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-6000); });
    for (let i = 0; ; i += 1) {
      try { browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }); break; } catch (e) { if (i > 100) throw e; await sleep(150); }
    }
    page = null;
    for (let i = 0; i < 100 && !page; i += 1) { page = (await browser.pages()).find((p) => p.url().startsWith('file://')); if (!page) await sleep(100); }
    await page.setViewport({ width: 1366, height: 900 });
    page.setDefaultTimeout(10000);
    page.on('pageerror', (e) => errors.push(e.message));
  };
  const quit = async () => {
    const closing = child, gone = new Promise((r) => closing.once('exit', r));
    await browser.disconnect(); closing.kill('SIGTERM');
    const force = setTimeout(() => closing.kill('SIGKILL'), 8000);   // only this process: a relaunched app must not inherit the timer
    await gone; clearTimeout(force); await sleep(300);
  };

  const click = async (selector) => { await page.waitForSelector(`${selector}:not([disabled])`); await page.$eval(selector, (el) => el.click()); };
  const id = (name) => `[data-id="${name}"]`;
  const type = async (name, value) => { await page.waitForSelector(id(name)); await page.$eval(id(name), (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }, value); };
  const text = (selector) => page.$eval(selector, (el) => el.textContent).catch(() => '');
  const until = async (fn, label) => { for (let i = 0; i < 100; i += 1) { if (await fn()) return; await sleep(100); } throw new Error(`timeout: ${label} :: ${await text(id('error'))}`); };
  const idle = () => until(async () => !(await page.$('.setup-busy')), 'idle');
  const checkState = (checkId) => page.$eval(`[data-section="acceptance"] [data-check="${checkId}"] .op-badge`, (el) => el.textContent);
  const shot = async (name, selector) => {
    if (selector) await page.$eval(selector, (el) => el.scrollIntoView({ block: 'start' }));
    else await page.$eval('.setup-page', (el) => { el.scrollTop = 0; });
    await sleep(150); await page.screenshot({ path: path.join(shots, `${name}.png`) });
  };
  const openSetup = async () => { await click(id('open-robot-setup')); await page.waitForSelector('[data-section="acceptance"] [data-check]'); await idle(); };
  const signIn = async () => { await type('email', 'admin-both@example.test'); await type('password', f.PASSWORD); await click(id('login')); await page.waitForSelector(id('account')); await idle(); };
  const bindingOnDisk = () => JSON.parse(fs.readFileSync(path.join(station.configDir, 'execution.json'), 'utf8'));
  const operator = () => page.evaluate((email, password) => window.vista.operatorLogin({ email, password }), 'admin-both@example.test', f.PASSWORD);


  const stepStates = () => page.$$eval('[data-step]', (els) => Object.fromEntries(els.map((el) => [el.dataset.step, el.dataset.state])));
  const open = async () => { await click(id('open-robot-setup')); await page.waitForSelector(id('connect')); };
  const screen = (name) => page.waitForSelector(`[data-screen="${name}"]`);
  const diskBinding = () => JSON.parse(fs.readFileSync(path.join(station.configDir, 'execution.json'), 'utf8'));
  const countCalls = (re) => backend.state.calls.filter((c) => re.test(c)).length;
  const fill = async () => { await type('email', 'admin-both@example.test'); await type('password', f.PASSWORD); };
  const choose = async (robotId) => { await page.waitForSelector(id('resource')); await page.select(id('resource'), `${f.ORG_NEW}:${robotId}`); await page.waitForSelector(`${id('connect')}:not([disabled])`); };

  const ROBOT_B = f.uuid(14);
  backend.state.robots[f.ORG_NEW].push({ id: ROBOT_B, name: 'SO101 B', serialNo: 'NEW-003', ownership: 'assigned', adminState: 'available', usage: 'allocated' });
  const makeCode = async (email, robotId, name) => {
    const reply = await backend.fetchImpl('http://127.0.0.1/api/v1/education-admin/organizations/' + f.ORG_NEW + '/devices', { method: 'POST', headers: { Authorization: `Bearer user:${email}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name, robotId }) });
    assert.equal(reply.status, 201); return (await reply.json()).enrollmentCode;
  };
  const badge = () => text(id('st-binding'));
  const signedIn = async (email) => { await type('email', email); await type('password', f.PASSWORD); };
  try {
    // -- 1. the current station is shown: school, robot, Follower, Edge Device, server verdict -------------------------------------------------
    await launch(); await open();
    await page.waitForSelector(`${id('st-binding')}`); await until(async () => (await badge()) === 'Hợp lệ', 'binding valid');
    assert.match(await text(id('st-robot')), /SO101|Old|OLD-001|đang ghim/); assert.match(await text(id('st-follower')), new RegExp(`${f.FOLLOWER} · đang cắm`));
    assert.match(await text(id('station-card')), /không thay đổi ở đây/);
    await shot('01-current-station'); pass('the form shows the current school, robot, Follower and a verified binding, and says ownership is not changed here');

    // -- 2. Unbind: explicit confirmation, a School Admin, real loading, Done; configuration and calibration untouched -------------------------------
    const files = station.bytes();
    await click(id('unbind')); await page.waitForSelector(id('unbind-confirm'));
    assert.match(await text(id('unbind-confirm')), /TẠM NGƯNG[\s\S]*Không đổi quyền sở hữu robot, calibration, giới hạn khớp/);
    assert.equal(await page.$eval(id('unbind-confirm-go'), (el) => el.disabled), true, 'no credentials, no confirm');
    assert.equal(backend.state.devices.get(f.DEVICE_OLD).status, 'active', 'nothing suspended before the confirmation');
    await shot('02-unbind-confirm');
    await signedIn('admin-both@example.test');
    slow.ms = 700;
    await page.$eval(id('unbind-confirm-go'), (el) => el.click());
    await until(async () => /Đang gỡ liên kết/.test(await text(id('unbind-confirm-go'))), 'loading state');
    assert.equal(await page.$eval(id('unbind-confirm-go'), (el) => el.disabled), true, 'a second click is impossible while it runs');
    await shot('03-unbind-loading');
    await page.waitForSelector(id('st-notice'), { timeout: 30000 }); slow.ms = 0;
    assert.match(await text(id('st-notice')), /^Done/); assert.equal(await badge(), 'Không còn hợp lệ');
    assert.equal(backend.state.devices.get(f.DEVICE_OLD).status, 'suspended', 'suspended, never revoked');
    assert.deepEqual(station.bytes(), files, 'execution.json and so101-pair.json unchanged'); assert.equal(station.calibrationBytes(), calibration);
    assert.equal(countCalls(/DELETE|revoke/), 0);
    await shot('04-unbind-done'); pass('Unbind: confirmation, loading with a locked button, Done; Edge Device suspended (not revoked), configuration and calibration byte identical');

    // -- 3. Resume undoes it --------------------------------------------------------------------------------------------------------------
    await click(id('resume')); await until(async () => (await badge()) === 'Hợp lệ', 'resumed');
    assert.equal(backend.state.devices.get(f.DEVICE_OLD).status, 'active');
    await shot('05-resumed'); pass('Resume restores the same Edge Device; the station is valid again');

    // -- 4. Change robot made on the Web (old device withdrawn): a School Admin reconfigures in one click, no code, no UUID ------------------------
    backend.state.devices.get(f.DEVICE_OLD).status = 'revoked';
    await click(id('station-refresh')); await until(async () => (await badge()) === 'Không còn hợp lệ', 'invalid after the Web change');
    assert.match(await text(id('st-invalid')), /đổi robot hoặc thay thế trên Web/);
    await shot('06-binding-invalid');
    await click(id('connect')); await choose(f.ROBOT_NEW);
    slow.ms = 250; await click(id('connect')); await screen('running');
    await until(async () => ['identity', 'binding'].includes(Object.entries(await stepStates()).find(([, v]) => v === 'running')?.[0]), 'mid-run');
    await shot('07-reconfigure-running'); slow.ms = 0;
    await page.waitForSelector('[data-screen="success"]', { timeout: 60000 });
    assert.equal(await text(id('result-title')), 'ROBOT CONNECTED'); assert.match(await text('[data-screen="success"] .setup-hint'), /^Done/);
    assert.equal(diskBinding().boundRobotId, f.ROBOT_NEW); assert.equal('commissioning' in diskBinding(), false, 'physical execution stays off');
    assert.equal(station.calibrationBytes(), calibration); assert.equal(backend.state.devices.get(f.DEVICE_OLD).status, 'revoked', 'the withdrawn device is never touched');
    await shot('08-reconfigured-done'); pass('Robot changed on the Web: one click, loading with real steps, Done; calibration untouched, withdrawn device untouched');
    await quit();

    // -- 5. Enrollment code from the Web for an account that cannot register devices ------------------------------------------------------------
    await launch(); await open(); await signedIn('teacher-new@example.test');
    const wrongCode = await makeCode('admin-new@example.test', f.ROBOT_NEW, 'for the first robot');
    const rightCode = await makeCode('admin-new@example.test', ROBOT_B, 'for robot B');
    await click(id('connect')); await choose(ROBOT_B);
    const before = station.bytes();
    await click(id('connect')); await screen('failed');
    assert.match(await text(id('failure')), /không được tạo thiết bị/); assert.match(await text(id('recovery')), /Mã đăng ký/);
    await shot('09-code-required');
    await click(id('back')); await page.waitForSelector(id('code'));
    await page.$eval('.rw-code', (el) => { el.open = true; }); await type('code', wrongCode); await click(id('connect')); await screen('failed');
    assert.match(await text(id('failure')), /thuộc robot khác/); assert.deepEqual(station.bytes(), before, 'a code of another robot changes nothing');
    await shot('10-wrong-code');
    await click(id('back')); await page.waitForSelector(id('code')); await page.$eval('.rw-code', (el) => { el.open = true; }); await type('code', rightCode);
    await shot('11-code-entered');
    // The code enrols the identity, but the station still serves a robot whose Edge Device is active and a teacher cannot manage devices: told what to do, nothing changed.
    await click(id('connect')); await screen('failed');
    assert.match(await text(id('failure')), /không được quản lý Edge Device/); assert.match(await text(id('recovery')), /Change robot/); assert.deepEqual(station.bytes(), before);
    await shot('12-needs-school-admin'); pass('Enrollment code: missing code explained, another robot\'s code refused, the right code is enrolled but a teacher cannot switch away from an active device; nothing changed');
    await quit();
    // The School Admin changes the robot on the Web, which withdraws the current Edge Device.
    backend.state.devices.get(JSON.parse(fs.readFileSync(diskBinding().identity, 'utf8')).deviceId).status = 'revoked';
    await launch(); await open(); await signedIn('teacher-new@example.test'); await click(id('connect')); await choose(ROBOT_B);
    await click(id('connect')); await screen('confirm'); await shot('13-confirm-sessions');
    await click(id('confirm')); await page.waitForSelector('[data-screen="success"]', { timeout: 60000 });
    assert.equal(diskBinding().boundRobotId, ROBOT_B); assert.equal(station.calibrationBytes(), calibration); assert.equal('commissioning' in diskBinding(), false);
    assert.match(await text('[data-screen="success"] .setup-hint'), /^Done/);
    await shot('14-code-done'); pass('After the Web change, the same code-enrolled identity finishes the setup for the teacher (reused, nothing enrolled twice), calibration untouched');
    assert.deepEqual(errors, []); pass('no renderer errors');
    console.log(`\n${results.length} checks passed. Screenshots: ${shots}`);
  } catch (error) {
    console.error(error.stack, '\nrenderer errors:', errors, '\nstderr:', stderr.slice(-2000));
    if (page) await page.screenshot({ path: path.join(shots, 'failure.png') }).catch(() => {});
    process.exitCode = 1;
  } finally {
    if (child && child.exitCode === null) await quit().catch(() => child.kill('SIGKILL'));
    server.close(); station.cleanup();
  }
}

main();
