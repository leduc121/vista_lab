const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const root = path.join(__dirname, '..');
const out = '/tmp/vista-desktop-smoke';
let server, browser;
const errors = [];
async function unusedLoopbackPort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}
async function waitForPreview(url) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) { try { if ((await fetch(url, { signal: AbortSignal.timeout(500) })).ok) return; } catch {} await new Promise((resolve) => setTimeout(resolve, 50)); }
  throw new Error('The isolated Desktop preview server did not become ready.');
}
async function main() {
  fs.mkdirSync(out, { recursive: true });
  const port = await unusedLoopbackPort(), previewUrl = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(root, 'dev/server.mjs')], { cwd: root, stdio: 'ignore', env: { ...process.env, PORT: String(port) } });
  await waitForPreview(`${previewUrl}/dev/index.html`);
  browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome-stable', headless: true, args: ['--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage();
  page.on('console', (message) => { if (message.type() === 'error' && !message.location()?.url?.endsWith('/favicon.ico')) errors.push(`console: ${message.text()}`); });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewport({ width: 1420, height: 960 });
  await page.goto(`${previewUrl}/dev/index.html`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('input[type="email"]');
  const loginText = await page.$eval('#root', (el) => el.textContent);
  if (!loginText.includes('Đăng nhập người vận hành') || loginText.includes('Đăng nhập học sinh')) throw new Error('Preview did not open in Operator-only login mode.');
  await page.click('button');
  await page.waitForSelector('.app-sidebar');
  const nav = await page.$$eval('.sidebar-nav button', (buttons) => buttons.map((button) => button.textContent.trim()));
  if (nav.length !== 4 || !['Robot Programs', 'AI Models / VLA', 'Devices & Station', 'Execution History'].every((label) => nav.includes(label))) throw new Error(`Unexpected Operator navigation: ${nav.join(' | ')}`);
  await page.screenshot({ path: path.join(out, 'operator-programs.png'), fullPage: true });
  for (const [label, heading] of [['AI Models / VLA', 'AI Models / VLA'], ['Devices & Station', 'Devices & Station'], ['Execution History', 'Execution History'], ['Robot Programs', 'Robot Programs']]) {
    await page.evaluate((text) => [...document.querySelectorAll('.sidebar-nav button')].find((button) => button.textContent.trim() === text)?.click(), label);
    await page.waitForFunction((text) => document.querySelector('h1')?.textContent.trim() === text, {}, heading).catch(async (e) => { throw new Error(`${label}: ${e.message} | errors: ${errors.join(' ; ')} | page: ${(await page.$eval('#root', (el) => el.textContent)).slice(0, 300)}`); });
    if (label === 'AI Models / VLA') {
      const vla = await page.$eval('.op-page', (el) => el.textContent);
      if (!vla.includes('VLA Model Demo') || !vla.includes('Chưa có môi trường chạy VLA') || !vla.includes('No models are visible')) throw new Error('VLA demo panel, missing-runtime state or honest empty catalogue missing.');
      if (!await page.$eval('[data-testid="vla-run"]', (el) => el.disabled)) throw new Error('Run Inference must be disabled without a runtime.');
      await page.screenshot({ path: path.join(out, 'operator-ai-models.png'), fullPage: true });
    }
    if (label === 'Devices & Station') await page.screenshot({ path: path.join(out, 'operator-devices-station.png'), fullPage: true });
    if (label === 'Execution History') await page.screenshot({ path: path.join(out, 'operator-execution-history.png'), fullPage: true });
  }
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('Operator UI smoke passed: staff login entry, four sections, VLA missing-runtime state, devices diagnostics and execution history.');
  console.log(`Screenshots: ${out}`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => { if (browser) await browser.close(); if (server) server.kill(); });
