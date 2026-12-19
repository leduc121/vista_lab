'use strict';
/**
 * ONE-CLICK Robot Setup (wizard), end to end through the real application window: temporary copy-style station, FAKE follower serials, an in-memory Education API on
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
  // Current flow (1.0.0): there is one Operator sign-in. Robot Setup is opened from Devices & Station and has no password fields of its own.
  const open = async () => {
    await page.waitForSelector('input[type="password"], [data-k="devices"]');
    if (await page.$('input[type="password"]')) {
      await page.$eval('input[type="email"]', (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, 'admin-both@example.test');
      await page.$eval('input[type="password"]', (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, f.PASSWORD);
      await page.$$eval('button', (els) => els.find((b) => /Đăng nhập Operator/.test(b.textContent)).click());
    }
    await page.waitForSelector(`${id('connect')}, [data-k="devices"]`);      // a station without a valid binding goes straight to Robot Setup
    if (!(await page.$(id('connect')))) {
      await page.$eval('[data-k="devices"]', (el) => el.click());
      await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => /Thiết lập robot/.test(b.textContent)));
      await page.$$eval('button', (els) => els.find((b) => /Thiết lập robot/.test(b.textContent)).click());
    }
    await page.waitForSelector(id('connect'));
  };
  const screen = (name) => page.waitForSelector(`[data-screen="${name}"]`);
  const diskBinding = () => JSON.parse(fs.readFileSync(path.join(station.configDir, 'execution.json'), 'utf8'));
  const countCalls = (re) => backend.state.calls.filter((c) => re.test(c)).length;
  const fill = async () => { await page.waitForSelector(id('account')); };   // Setup works in the Operator session: no credentials to type
  const choose = async (robotId) => { await page.waitForSelector(id('resource')); await page.select(id('resource'), `${f.ORG_NEW}:${robotId}`); await page.waitForSelector(`${id('connect')}:not([disabled])`); };

  try {
    // -- Follower not detected: clear failure, nothing provisioned -------------------------------------------------------------------------
    await launch('WRONGSERIAL0001'); await open();
    assert.match(await text(id('account')), /Đã đăng nhập/, 'Setup works in the Operator session');
    assert.equal(await page.$('input[type="password"]'), null, 'Setup has no password field of its own');
    await shot('01-form');
    await fill();
    await choose(f.ROBOT_NEW); await shot('02-choose-resource');
    const devicesBefore = backend.state.devices.size;
    await click(id('connect')); await screen('failed');
    assert.match(await text(id('failure')), /không phải SO-101 Follower/);
    assert.equal(await text(id('failed-step')), 'Phát hiện phần cứng');
    assert.ok((await text(id('recovery'))).length > 20);
    assert.equal(backend.state.devices.size, devicesBefore);
    assert.doesNotMatch(await page.$eval('body', (el) => el.innerText), /\bat .*\.js:\d+|Error:|stack/);
    await shot('03-failed-hardware'); pass('Wrong or missing Follower: exact failed step, recovery hint, no stack trace, nothing provisioned');
    await quit();

    // -- the full run: confirmation, animated progress, ROBOT CONNECTED --------------------------------------------------------------------
    await launch(); await open(); await fill(); await choose(f.ROBOT_NEW);
    await click(id('connect')); await screen('confirm');
    assert.match(await text('.rw-actions'), /Tạm ngưng/);
    assert.equal(backend.state.devices.get(f.DEVICE_OLD).status, 'active', 'nothing suspended before the person confirms');
    await shot('04-needs-confirmation');
    slow.ms = 200;
    await click(id('confirm')); await screen('running');
    await until(async () => (await stepStates()).identity === 'running' || (await stepStates()).binding === 'running', 'mid-run');
    await shot('05-running'); assert.ok(await page.$('.rw-loader .rw-swirl'), 'the loading swirl is shown');
    await page.waitForSelector('[data-screen="success"]', { timeout: 60000 }); slow.ms = 0;
    assert.match(await text(id('result-title')), /^robot connected$/i);
    assert.match(await text(id('resource')), /SO101 New · NEW-002/);      // school and robot of the account, as named on the Web
    assert.match(await text(id('edge')), /online/i); assert.equal(await text(id('configuration')), 'Verified');
    assert.equal(diskBinding().boundRobotId, f.ROBOT_NEW); assert.equal('commissioning' in diskBinding(), false, 'physical execution stays off');
    assert.equal(station.calibrationBytes(), calibration);
    assert.equal(backend.state.devices.get(f.DEVICE_OLD).status, 'suspended');
    await shot('06-robot-connected'); pass('one click: confirmation, real stages, ROBOT CONNECTED, binding verified, calibration untouched, physical off');
    await click(id('tech-toggle')); await page.waitForSelector(id('d-usb'));
    assert.match(await text(id('d-usb')), new RegExp(f.FOLLOWER)); assert.equal(await text(id('d-robot')), f.ROBOT_NEW); assert.equal(await text(id('d-physical')), 'TẮT');
    await shot('07-diagnostics', id('diagnostics')); pass('Advanced Diagnostics are read only and show the configuration');
    const profile = fs.readdirSync(path.join(station.configDir, 'profiles')).length; assert.ok(profile >= 2, 'backup exists');

    // -- run again: nothing is created, nothing changes -------------------------------------------------------------------------------------
    const devices = backend.state.devices.size, bytes = station.bytes();
    await page.reload(); await open(); await fill(); await choose(f.ROBOT_NEW); await click(id('connect')); await screen('success');
    assert.equal(backend.state.devices.size, devices); assert.deepEqual(station.bytes(), bytes); assert.equal(countCalls(/DELETE|revoke/), 0);
    pass('a second run reuses the identity, changes no file and creates no device');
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
