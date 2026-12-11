'use strict';

const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const root = path.join(__dirname, '..');
const artifacts = path.join(os.tmpdir(), 'vista-electron-smoke');
const evidenceSuffix = process.env.VISTA_SMOKE_EVIDENCE_SUFFIX ? `-${process.env.VISTA_SMOKE_EVIDENCE_SUFFIX.replace(/[^A-Za-z0-9_-]/g, '')}` : '';
let profile;
let child;
let browser;
let page;
const errors = [];
let lastStep = 'initializing Electron smoke';

const mark = (step) => { lastStep = step; console.log(`Electron smoke: ${step}`); };
const reservePort = async () => {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
};
const getJson = (url) => new Promise((resolve, reject) => {
  const request = http.get(url, (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => {
      try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
    });
  });
  request.setTimeout(1000, () => request.destroy(new Error('CDP probe timed out')));
  request.on('error', reject);
});
const waitForCdp = async (port, timeout = 15000) => {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try { return await getJson(`http://127.0.0.1:${port}/json/version`); }
    catch (error) { lastError = error; await new Promise((resolve) => setTimeout(resolve, 150)); }
  }
  throw new Error(`Electron CDP endpoint did not start: ${lastError?.message || 'timeout'}`);
};

async function run() {
  fs.mkdirSync(artifacts, { recursive: true });
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-electron-smoke-profile-'));
  const port = await reservePort();
  const electronPath = require('electron');
  const packagedExecutable = process.env.VISTA_SMOKE_EXECUTABLE;
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
  Object.assign(env, {
    VISTA_DESKTOP_DEMO: '1',
    VISTA_ELECTRON_DISABLE_GPU: '1',
    NODE_ENV: 'test',
    VISTA_DESKTOP_TEST_USER_DATA: path.join(profile, 'user-data')
  });
  if (process.env.VISTA_SMOKE_ROBOTICS_PYTHON && process.env.VISTA_SMOKE_ROBOTICS_SOURCE) {
    fs.mkdirSync(env.VISTA_DESKTOP_TEST_USER_DATA, { recursive: true });
    fs.writeFileSync(path.join(env.VISTA_DESKTOP_TEST_USER_DATA, 'config.json'), JSON.stringify({
      runtimeProfile: 'robotics', roboticsPython: process.env.VISTA_SMOKE_ROBOTICS_PYTHON,
      roboticsSource: process.env.VISTA_SMOKE_ROBOTICS_SOURCE
    }), { mode: 0o600 });
  }
  child = spawn(packagedExecutable || electronPath,
    [`--remote-debugging-port=${port}`, ...(packagedExecutable ? [] : [root])],
    { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-12000); });
  child.on('error', (error) => errors.push(`Electron process: ${error.message}`));
  const version = await waitForCdp(port);
  console.log(`Electron DevTools protocol ready: ${version.Browser || 'unknown Chromium'}`);
  browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}` });
  const deadline = Date.now() + 12000;
  while (!page && Date.now() < deadline) {
    page = (await browser.pages()).find((candidate) => candidate.url().startsWith('file://'));
    if (!page) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!page) throw new Error('Native Electron renderer page did not appear.');
  page.setDefaultTimeout(8000);
  const requestedViewport = /^([1-9]\d{2,3})x([1-9]\d{2,3})$/.exec(process.env.VISTA_SMOKE_VIEWPORT || '');
  if (requestedViewport) await page.setViewport({ width: Number(requestedViewport[1]), height: Number(requestedViewport[2]), deviceScaleFactor: 1 });
  page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  page.on('pageerror', (error) => errors.push(`renderer: ${error.message}`));

  await page.waitForSelector('input[placeholder="Email người vận hành"]');
  const operatorLogin = await page.evaluate(() => ({
    title: [...document.querySelectorAll('h2')].find((heading) => heading.textContent.includes('Đăng nhập người vận hành'))?.textContent?.trim() || '',
    email: Boolean(document.querySelector('input[placeholder="Email người vận hành"]')),
    password: Boolean(document.querySelector('input[type="password"]')),
    studentFields: Boolean(document.querySelector('input[placeholder*="học sinh" i], input[placeholder*="Mã trường"]')),
    text: document.body.innerText
  }));
  if (!operatorLogin.title.includes('Đăng nhập người vận hành') || !operatorLogin.email || !operatorLogin.password || operatorLogin.studentFields) {
    throw new Error(`Packaged app did not render the Operator-only login surface: ${JSON.stringify(operatorLogin)}`);
  }
  await page.screenshot({ path: path.join(artifacts, `electron-operator-login${evidenceSuffix}.png`), fullPage: false });
  mark('packaged Operator-only login rendered; no account credentials or API requests submitted');
  if (errors.length) throw new Error(`Native Electron renderer errors: ${errors.join('; ')}`);
  const shutdown = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Desktop did not exit after its window closed.')), 10000);
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  await page.close();
  const exit = await shutdown;
  if (exit.code !== 0) throw new Error(`Desktop exited abnormally after its window closed: ${JSON.stringify(exit)}`);
  mark('packaged Desktop closed cleanly');
  console.log(`PASS: packaged Operator-only login smoke; screenshot at ${path.join(artifacts, `electron-operator-login${evidenceSuffix}.png`)}`);
}

async function diagnose(error) {
  console.error(error);
  if (!page) return;
  try {
    const state = await page.evaluate((step, collectedErrors) => ({
      lastSuccessfulStep: step, url: location.href, title: document.title,
      bodyText: document.body?.innerText?.slice(-10000) || '',
      buttons: [...document.querySelectorAll('button')].map((button) => ({ text: button.textContent.trim(), disabled: button.disabled })),
      saveState: document.querySelector('[data-save-state]')?.textContent || null,
      result: document.querySelector('[data-result]')?.textContent || null,
      teleopState: document.querySelector('[data-teleop-state]')?.dataset.state || null,
      rendererErrors: collectedErrors
    }), lastStep, errors);
    state.failure = error?.stack || String(error);
    fs.writeFileSync(path.join(artifacts, 'electron-failure.json'), JSON.stringify(state, null, 2));
    await page.screenshot({ path: path.join(artifacts, 'electron-failure.png'), fullPage: false });
    console.error(`Native Electron diagnostics saved under ${artifacts}`);
  } catch (failure) { console.error(`Could not capture native Electron diagnostics: ${failure.message}`); }
}

run().catch(async (error) => { process.exitCode = 1; await diagnose(error); }).finally(async () => {
  if (browser) { try { await browser.disconnect(); } catch {} }
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    const exited = await Promise.race([once(child, 'exit').then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 5000))]);
    if (!exited && child.exitCode === null) child.kill('SIGKILL');
  }
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
});
