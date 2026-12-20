'use strict';
/**
 * VLA Model Demo, end to end, in the real application: Operator sign-in -> "AI Models / VLA" -> import from Hugging Face -> prompt -> Run Inference -> result.
 * The inference is REAL (needs the VLA environment and, for the import, network access to Hugging Face). Only the sign-in is a local stand-in on 127.0.0.1,
 * so no VISTA server is contacted. No robot, serial port or Edge is involved.
 *
 *   node scripts/vla-demo-e2e.cjs [outDir]                      (source tree)
 *   VISTA_SMOKE_EXECUTABLE=/path/vista-lab-station node scripts/vla-demo-e2e.cjs [outDir]   (packaged build)
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'vista-vla-e2e'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const ORG = '11111111-1111-4111-8111-111111111111';

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-vla-home-'));
  const stub = http.createServer((req, res) => {
    const send = (body) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.startsWith('/auth/v1/token')) return send({ access_token: 'stub', refresh_token: 'stub', expires_in: 3600 });
    if (req.url === '/api/v1/me/permissions') return send({ memberships: [{ organizationId: ORG, roleCode: 'instructor', status: 'active', permissionCodes: ['robot.control'] }] });
    if (req.url.endsWith('/ai-models/sync')) return send({ organizationId: ORG, generatedAt: new Date().toISOString(), models: [] });
    if (req.url.endsWith('/ai-models')) return send([]);
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const api = `http://127.0.0.1:${stub.address().port}`;
  const calibrationDir = (role) => path.join(home, 'calibration', role);
  const side = (serial, role) => ({ usbSerial: serial, acceptedConfigNames: ['stub.json'], calibrationDir: calibrationDir(role), calibrationSha256: '0'.repeat(64) });
  const pairFile = path.join(home, 'so101-pair.json');
  fs.writeFileSync(pairFile, JSON.stringify({ schema: 'vista.so101.pair.v1', pairId: 'vla-e2e', leader: side('STUBLEADER1', 'so_leader'), follower: side('STUBFOLLOWER1', 'so_follower'), operatorOrganizationId: ORG }));
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  const vlaHome = process.env.VISTA_VLA_HOME || path.join(os.homedir(), '.local/share/vista-vla');
  const hfHome = process.env.HF_HOME || path.join(os.homedir(), '.cache/huggingface');
  for (const key of Object.keys(env)) if (key.startsWith('XDG_CONFIG') || key.startsWith('VISTA_EDGE') || key.startsWith('VISTA_EXECUTION') || key.startsWith('VISTA_ROBOT')) delete env[key];
  Object.assign(env, { HOME: home, NODE_ENV: 'test', VISTA_DESKTOP_TEST_USER_DATA: path.join(home, 'user-data'), VISTA_EDUCATION_API: `${api}/api/v1`, VISTA_SUPABASE_URL: api, VISTA_SUPABASE_ANON_KEY: 'stub', VISTA_SO101_PAIR: pairFile, VISTA_VLA_HOME: vlaHome, HF_HOME: hfHome });
  const port = await freePort();
  const exe = process.env.VISTA_SMOKE_EXECUTABLE;
  const binary = exe || require('electron');
  let stderr = '', browser;
  const child = spawn(binary, [...(exe ? [] : [ROOT]), `--remote-debugging-port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
  const record = { application: exe || 'source tree', runs: [] };
  try {
    for (let i = 0; ; i += 1) {
      try { browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }); break; } catch (e) { if (i > 300) throw e; await sleep(200); }
    }
    let page = null;
    for (let i = 0; i < 100 && !page; i += 1) { page = (await browser.pages()).find((p) => p.url().startsWith('file://')); if (!page) await sleep(100); }
    assert.ok(page, 'no application window');
    await page.setViewport({ width: 1366, height: 900 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const text = (id) => page.$eval(`[data-testid="${id}"]`, (el) => el.textContent);
    await page.waitForSelector('input[type="email"]', { timeout: 30000 });
    await page.type('input[type="email"]', 'operator@example.test');
    await page.type('input[type="password"]', 'stub-password');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.app-sidebar', { timeout: 30000 });
    await page.evaluate(() => localStorage.setItem('vista.vlaDemo', '1'));      // the development-only import tool is not on the Operator's page
    await page.evaluate(() => [...document.querySelectorAll('.sidebar-nav button')].find((b) => b.textContent.trim() === 'AI Models / VLA').click());
    await page.waitForFunction(() => /sẵn sàng/.test(document.querySelector('[data-testid="vla-runtime"]')?.textContent || ''), { timeout: 90000 });
    record.runtime = await text('vla-runtime');
    console.log(`PASS runtime: ${record.runtime}`);

    await page.evaluate(() => { document.querySelector('[data-testid="vla-demo-details"]').open = true; document.querySelector('[data-testid="vla-repo"]').closest('details').open = true; });
    await page.$eval('[data-testid="vla-repo"]', (el) => { el.value = 'Elbarbary/so101_smolvla'; });
    await page.click('[data-testid="vla-import"]');
    await page.waitForFunction(() => { const e = document.querySelector('[data-testid="vla-error"]').textContent; return e || (document.querySelector('[data-testid="vla-model"]').value === 'Elbarbary/so101_smolvla' && !document.querySelector('[data-testid="vla-run"]').disabled); }, { timeout: 20 * 60000 });
    assert.equal(await text('vla-error'), '');
    console.log('PASS import from Hugging Face');

    await page.select('[data-testid="vla-sample"]', 's2');
    const run = async (prompt, shot) => {
      await page.$eval('[data-testid="vla-prompt"]', (el, value) => { el.value = value; el.dispatchEvent(new Event('input')); }, prompt);
      await page.click('[data-testid="vla-run"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="vla-result"] table') || document.querySelector('[data-testid="vla-error"]').textContent, { timeout: 10 * 60000 });
      assert.equal(await text('vla-error'), '');
      const actions = await page.$$eval('[data-testid="vla-result"] tbody tr', (rows) => rows.map((r) => [...r.cells].slice(1).map((c) => Number(c.textContent))));
      assert.equal(actions[0].length, 6);
      assert.ok(actions.length > 1 && actions.flat().every(Number.isFinite));
      const summary = await page.$eval('[data-testid="vla-result"] dl', (el) => [...el.querySelectorAll('dt')].map((dt) => `${dt.textContent}: ${dt.nextElementSibling.textContent}`));
      record.runs.push({ prompt, summary, actions });
      if (shot) { await page.$eval('[data-testid="vla-result"]', (el) => el.scrollIntoView()); await page.screenshot({ path: path.join(out, shot) }); }
      console.log(`PASS inference "${prompt}": ${actions.length} x 6 | ${summary.filter((s) => /Thời gian|Thiết bị/.test(s)).join(' | ')}`);
      return actions;
    };
    await page.screenshot({ path: path.join(out, 'vla-before-run.png') });
    const first = await run('Pick up the cube and place it in the box.', 'vla-result-1.png');
    const again = await run('Pick up the cube and place it in the box.');
    const other = await run('Move the arm back to the home position.', 'vla-result-2.png');
    const gap = (a, b) => Math.max(...a.flatMap((row, i) => row.map((v, j) => Math.abs(v - b[i][j]))));
    record.samePromptMaxDiff = gap(first, again); record.otherPromptMaxDiff = gap(first, other);
    assert.equal(record.samePromptMaxDiff, 0, 'same prompt, sample and seed must reproduce');
    assert.ok(record.otherPromptMaxDiff > 0.5, 'a different prompt must change the model output');
    console.log(`PASS reproducible (diff 0) and prompt-dependent (max diff ${record.otherPromptMaxDiff.toFixed(2)})`);
    await page.screenshot({ path: path.join(out, 'vla-full.png'), fullPage: true });
    assert.deepEqual(errors, []);
    const log = path.join(home, 'user-data', 'logs');
    record.stationLog = fs.readdirSync(log).flatMap((f) => fs.readFileSync(path.join(log, f), 'utf8').split('\n').filter((l) => l.includes('"vla_')));
    fs.writeFileSync(path.join(out, 'vla-e2e.json'), JSON.stringify(record, null, 1));
    console.log(`Evidence: ${out}`);
  } catch (error) {
    console.error(error.stack, '\napp output:', stderr.slice(-2000));
    try { const [p] = await browser.pages(); await p.screenshot({ path: path.join(out, 'vla-failure.png') }); } catch { /* window gone */ }
    process.exitCode = 1;
  } finally {
    await browser?.disconnect();
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 8000);
    await gone; clearTimeout(force);
    stub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main();
