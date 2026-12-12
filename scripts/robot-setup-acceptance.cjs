'use strict';
/**
 * Robot Setup, end to end through the real application window: temporary copy-style station, FAKE follower serials, an in-memory Education API on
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
const shots = path.resolve(process.argv[2] || path.join(require('node:os').tmpdir(), 'vista-robot-setup-shots'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const pass = (name) => { results.push(name); console.log(`PASS ${name}`); };

async function serve(backend) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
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

  try {
    // -- wrong arm plugged in -------------------------------------------------------------------------------------------------------------
    await launch('WRONGSERIAL0001'); await openSetup();
    assert.equal(await checkState('usb_serial'), 'FAIL');
    assert.equal(await checkState('execution_readiness'), 'FAIL');
    await shot('00-wrong-usb-serial', '[data-section="acceptance"]'); pass('wrong USB serial is shown as FAIL and the station is not READY');
    await quit();

    // -- current connection ---------------------------------------------------------------------------------------------------------------
    await launch(); await openSetup();
    assert.match(await text(id('robot')), new RegExp(f.ROBOT_OLD));
    assert.equal(await checkState('school_authorization'), 'BLOCKED');
    await signIn();
    assert.equal(await checkState('station_auth'), 'PASS');
    assert.equal(await checkState('stop_availability'), 'CHƯA XÁC MINH');
    await shot('01-current-connection'); await shot('02-acceptance', '[data-section="acceptance"]'); pass('current resource, school, device and calibration are displayed');

    // -- target and wizard ----------------------------------------------------------------------------------------------------------------
    await page.select(id('school-select'), f.ORG_NEW); await idle();
    await click(`[data-robot="${f.ROBOT_NEW}"]`);
    await click(id('enroll')); await until(async () => /Sẵn sàng/.test(await text(id('enrollment'))), 'enrolled');
    await shot('03-target-resource', '[data-section="target"]'); pass('new resource selected and Edge Device enrolled from the screen');
    await click(id('preflight')); await idle();
    assert.match(await text('[data-step="1"] [data-check="old_device"]'), /FAIL/);
    await shot('04-preflight-blocked', '[data-step="1"]'); pass('preflight refuses while the old Edge Device is active');
    await click(id('sessions')); await until(async () => /Lệnh chờ: không/.test(await text(id('sessions-result'))), 'sessions');
    await click(id('suspend-ok')); await click(id('suspend')); await idle();
    await click(id('preflight')); await idle();
    await until(async () => (await text('[data-step="1"] .setup-step-head .op-badge')) === 'PASS', 'preflight pass');
    await type('confirm-serial', f.FOLLOWER); await type('approved-by', 'Owner Test'); await click(id('confirm'));
    await shot('05-confirm', '[data-step="6"]');
    await click(id('apply')); await until(async () => /Đã chuyển/.test(await text(id('note'))), 'applied'); await idle();
    assert.equal(bindingOnDisk().boundRobotId, f.ROBOT_NEW);
    assert.equal('commissioning' in bindingOnDisk(), false);
    assert.equal(station.calibrationBytes(), calibration);
    // No STOP was run: the binding is complete anyway, STOP is reported apart and physical execution stays off.
    assert.equal(await text('[data-section="acceptance"] .setup-row .op-badge'), 'PASS');
    assert.equal(await checkState('stop_availability'), 'CHƯA XÁC MINH');
    assert.deepEqual(await page.$$eval('[data-blocker]', (els) => els.map((el) => el.dataset.blocker)), ['physical_disabled']);
    assert.equal(await page.$eval(id('enable-physical'), (el) => el.disabled), true);
    await shot('07b-binding-ready-stop-unverified', '[data-section="acceptance"]'); pass('binding is PASS without any STOP test; STOP unverified; physical off');
    await shot('06-applied', '[data-step="8"]'); await shot('07-bound-to-new'); pass('binding applied from the screen; physical off; calibration unchanged; backup created');
    await click(id('worker-start')); await until(async () => /đang chạy/.test(await text('[data-step="9"]')), 'worker'); await click(id('worker-stop')); await idle();
    pass('simulation worker starts and stops from the screen');

    // -- the owner enables physical execution: app reopened, no wizard step repeated, no STOP test --------------------------------------------
    await quit(); await launch(); await openSetup(); await signIn();
    await type('physical-serial', f.FOLLOWER);
    assert.equal(await page.$eval(id('enable-physical'), (el) => el.disabled), true);
    await click(id('physical-ok'));
    await shot('07c-enable-physical', '[data-step="9"]');
    await click(id('enable-physical')); await until(async () => 'commissioning' in bindingOnDisk(), 'physical enabled'); await idle();
    assert.equal(bindingOnDisk().boundRobotId, f.ROBOT_NEW);
    assert.equal(await checkState('stop_availability'), 'CHƯA XÁC MINH');
    assert.equal(await page.$$eval('[data-blocker]', (els) => els.length), 0);
    assert.equal(station.calibrationBytes(), calibration);
    await shot('07d-physical-enabled', '[data-section="acceptance"]'); pass('physical execution enabled by one confirmation after reopening; no STOP test, binding unchanged');

    // -- the existing Operator workflow on the new binding ---------------------------------------------------------------------------------
    await click(id('close'));
    await operator();
    const listed = await page.evaluate(() => window.vista.programList());
    assert.deepEqual(listed.map((e) => [e.robotId, e.valid]), [[f.ROBOT_OLD, false], [f.ROBOT_NEW, true]]);
    await assert.rejects(page.evaluate((x) => window.vista.programStart(x, true, false), items[0].id), /resource_not_bound/);
    pass('previous resource blocked, new resource accepted');
    const runAndStop = async () => {
      await page.evaluate(() => window.vista.programList());
      await page.evaluate((x) => window.vista.programStart(x, true, false), items[1].id);
      await sleep(900);
      await page.evaluate(() => window.vista.programStop());
      await until(() => page.evaluate(async () => (await window.vista.programStatus()).last?.state === 'STOPPED'), 'stopped');
    };
    const uiOperator = async () => {
      await page.evaluate(() => window.vista.operatorLogout()); await page.reload(); await page.waitForSelector(id('open-robot-setup'));
      await page.evaluate(() => [...document.querySelectorAll('button')].find((el) => el.textContent.includes('Đăng nhập người vận hành')).click());
      await page.waitForSelector('input[type="email"]');
      await page.type('input[type="email"]', 'admin-both@example.test'); await page.type('input[type="password"]', f.PASSWORD);
      await page.evaluate(() => [...document.querySelectorAll('button')].find((el) => el.textContent.includes('Đăng nhập Operator')).click());
      await page.waitForSelector('button[data-k="programs"]');
    };
    const replayText = async () => {
      await click('button[data-k="programs"]'); await page.waitForSelector('.execution-view');
      await click('.execution-actions button.ghost:not([hidden])');
      await until(async () => /REPLAY/.test(await text('.twin-source')), 'replay started'); await sleep(600);
      return { source: await text('.twin-source'), rows: await page.$$eval('.joint-table tbody tr', (rows) => rows.map((r) => [...r.children].map((c) => c.textContent))) };
    };
    await uiOperator(); await runAndStop();
    pass('fake follower run was stopped with STOP');
    // An agent without telemetry (the installed release-bc0f90f): nothing was recorded, the replay is the approved plan and says so.
    assert.deepEqual((await page.evaluate(() => window.vista.programRecording())).samples, []);
    let shown = await replayText();
    assert.match(shown.source, /KẾ HOẠCH/); assert.match(shown.source, /không phải dữ liệu đo/);
    assert.equal(shown.rows.length, 6); assert.ok(shown.rows.every((r) => r[2] === '—'), 'a plan has no measured values');
    await page.screenshot({ path: path.join(shots, '07e-replay-planned.png') }); pass('without telemetry the replay is labelled as the approved plan, with no measured values');
    // An agent with telemetry: every sample is recorded and replayed as measured data.
    fs.writeFileSync(path.join(home, 'telemetry-on'), '1');
    await runAndStop();
    const recording = await page.evaluate(() => window.vista.programRecording());
    assert.equal(recording.id, items[1].id); assert.ok(recording.samples.length >= 3, `recorded ${recording.samples.length}`);
    shown = await replayText();
    assert.match(shown.source, /REPLAY DỮ LIỆU ĐO/); assert.match(shown.source, /FOLLOWER GIẢ/); assert.doesNotMatch(shown.source, /KẾ HOẠCH/);
    assert.ok(shown.rows.some((r) => /°$/.test(r[2])), 'measured values are shown');
    await page.screenshot({ path: path.join(shots, '07f-replay-measured.png') }); pass('with telemetry the run is recorded and replayed as measured data');
    fs.rmSync(path.join(home, 'telemetry-on'));
    await page.evaluate(() => window.vista.operatorLogout());
    await page.reload(); await page.waitForSelector(id('open-robot-setup'));

    await openSetup(); await signIn();
    assert.equal(await checkState('stop_availability'), 'PASS');
    assert.equal(await checkState('resource_match'), 'PASS');
    await shot('08-new-binding-acceptance', '[data-section="acceptance"]');
    await shot('09-restore', '[data-step="9"]');

    // -- restore ----------------------------------------------------------------------------------------------------------------------------
    await click(id('suspend-ok')); await click(id('suspend')); await idle();
    const backup = await page.$eval('[data-profile^="backup-"]', (el) => el.dataset.profile);
    await click(`[data-profile="${backup}"]`); await type('restore-serial', f.FOLLOWER); await click(id('restore-ok'));
    await click(id('restore')); await until(async () => /Đã khôi phục/.test(await text(id('note'))), 'restored'); await idle();
    assert.deepEqual(station.bytes(), original);
    assert.equal(station.calibrationBytes(), calibration);
    await click(id('resume')); await idle();
    assert.equal(backend.state.devices.get(f.DEVICE_OLD).status, 'active');
    await until(async () => (await checkState('station_auth')) === 'PASS', 'old device back');
    await shot('10-restored'); pass('original configuration restored byte for byte and its Edge Device resumed');

    await click(id('close')); await operator();
    const after = await page.evaluate(() => window.vista.programList());
    assert.deepEqual(after.map((e) => e.valid), [true, false]);
    pass('after restore the original resource is accepted again and the new one is blocked');

    // -- reached from Operator mode too --------------------------------------------------------------------------------------------------------
    await page.evaluate(() => window.vista.operatorLogout()); await page.reload(); await page.waitForSelector(id('open-robot-setup'));
    const press = (label) => page.evaluate((l) => [...document.querySelectorAll('button')].find((el) => el.textContent.includes(l)).click(), label);
    await press('Đăng nhập người vận hành');
    await page.waitForSelector('input[type="email"]');
    await page.type('input[type="email"]', 'admin-both@example.test'); await page.type('input[type="password"]', f.PASSWORD); await press('Đăng nhập Operator');
    await page.waitForSelector('button[data-k="setup"]'); await click('button[data-k="setup"]');
    await page.waitForSelector('[data-section="current"]'); await idle(); await click(id('close'));
    await page.waitForSelector('input[type="email"]');
    pass('the screen opens from the Operator menu and closes back to Operator sign-in');

    assert.equal(backend.state.calls.some((c) => /revoke|^DELETE/.test(c)), false);
    assert.deepEqual(errors, []);
    pass('no revoke or delete call; no renderer errors');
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
