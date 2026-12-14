'use strict';
/**
 * Startup of an installed build: the Operator sign-in screen renders, the SO-101 3D model finishes loading, and every asset comes from the package
 * (file:), so it works without a network. The API address is pointed at a closed loopback port: nothing is contacted outside this machine.
 *
 *   VISTA_SMOKE_EXECUTABLE=/path/to/vista-lab-station node scripts/installed-startup-check.cjs [screenshot.png]
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const exe = process.env.VISTA_SMOKE_EXECUTABLE;
const shot = process.argv[2] || path.join(os.tmpdir(), 'vista-installed-login.png');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

async function main() {
  assert.ok(exe, 'set VISTA_SMOKE_EXECUTABLE');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-installed-home-'));
  const port = await freePort();
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  for (const key of Object.keys(env)) if (key.startsWith('VISTA_') && key !== 'VISTA_SMOKE_EXECUTABLE') delete env[key];
  for (const key of Object.keys(env)) if (key.startsWith('XDG_CONFIG')) delete env[key];   // XDG_CONFIG_HOME would point the app at this computer's real station profile
  Object.assign(env, { HOME: home, NODE_ENV: 'test', VISTA_DESKTOP_TEST_USER_DATA: path.join(home, 'user-data'), VISTA_EDUCATION_API: 'http://127.0.0.1:9/api/v1', VISTA_SUPABASE_URL: 'http://127.0.0.1:9', VISTA_SUPABASE_ANON_KEY: 'none' });
  let stderr = '', browser;
  const child = spawn(exe, [`--remote-debugging-port=${port}`], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
  try {
    for (let i = 0; ; i += 1) {
      try { browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }); break; } catch (e) { if (i > 300) throw e; await sleep(200); }
    }
    let page = null;
    for (let i = 0; i < 100 && !page; i += 1) { page = (await browser.pages()).find((p) => p.url().startsWith('file://')); if (!page) await sleep(100); }
    assert.ok(page, 'no application window');
    await page.setViewport({ width: 1366, height: 800 });
    const urls = [], errors = [];
    page.on('request', (r) => urls.push(r.url()));
    page.on('pageerror', (e) => errors.push(e.message));
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('input[type="email"]', { timeout: 30000 });
    console.log('PASS startup: the Operator sign-in screen renders');
    await page.waitForSelector('[data-ready="true"]', { timeout: 90000 });
    // the model reaches "ready" only after the URDF and every mesh it names were read (a missing one rejects); they arrive over IPC from the package
    assert.equal(await page.$('.is-error.login-robot, [data-ready="error"]'), null);
    assert.ok(await page.$eval('[data-ready="true"] canvas', (c) => c.width > 0 && c.height > 0), '3D canvas');
    console.log('PASS login 3D SO-101: URDF and all meshes loaded, canvas drawn');
    const outside = urls.filter((u) => !/^(file|data|blob):/.test(u));
    assert.deepEqual(outside, [], 'an asset was requested from outside the package');
    console.log(`PASS offline assets: ${urls.length} page requests, none outside the package`);
    assert.deepEqual(errors, []);
    await sleep(500); await page.screenshot({ path: shot });
    console.log(`PASS no renderer errors. Screenshot: ${shot}`);
  } catch (error) {
    console.error(error.stack, '\nstderr:', stderr.slice(-1500));
    process.exitCode = 1;
  } finally {
    await browser?.disconnect();
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 8000);
    await gone; clearTimeout(force);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main();
