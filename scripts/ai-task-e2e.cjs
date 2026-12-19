'use strict';
/**
 * AI Task, end to end in the real application: Operator sign-in -> AI Models / VLA -> Vision + FK/IK, ACT and SmolVLA on recorded or synthetic observations ->
 * preview on the Digital Twin -> Start stays locked. Real inference; a local stand-in for sign-in; no VISTA server, serial port or robot. Start is never pressed.
 * On a machine with a commissioned station, the station's dry-run check (files only) is exercised too.
 *
 *   node scripts/ai-task-e2e.cjs [outDir]
 */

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
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'vista-ai-e2e'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const ORG = '11111111-1111-4111-8111-111111111111';
// What the school's server answers for ai-models/sync: the pins of the two checkpoints the e2e uses (the same values as the server catalogue).
const POLICY = ['config.json', 'model.safetensors', 'policy_preprocessor.json', 'policy_postprocessor.json'];
const syncRow = (id, name, repo, revision, checksumSha256, type, cameras, extra = {}) => ({ id, name, version: revision.slice(0, 8), license: 'Apache-2.0', source: `huggingface:${repo}@${revision}`, checksumSha256, physicalAcceptance: 'NOT_ACCEPTED', updatedAt: '2026-12-17T00:00:00Z',
  registry: { type, huggingFaceId: repo, revision, files: POLICY, cameras, stateDim: 6, actionDim: 6, origin: 'catalogue', ...extra } });
const SYNC_MODELS = [
  syncRow('m-act', 'ACT lichtphyz', 'lichtphyz/act_v3_aug_desktop', '4a34c2c77447daec12c6e787d83f118856ec2352', 'd7ff22fddadd037686da70fd44416c80a225b0af98a180a09a34395e9ebd50f1', 'act', ['front', 'wrist']),
  syncRow('m-smol', 'SmolVLA Elbarbary', 'Elbarbary/so101_smolvla', '3df582afb90979b9f31294c2a149f8cd4a61eb58', '73f32e8357711dfce8b997e7a164245911c9ba8ec4c214d442faaf9e487999df', 'smolvla', ['top', 'wrist'],
    { backbone: { huggingFaceId: 'HuggingFaceTB/SmolVLM2-500M-Video-Instruct', revision: '4cde9d208e19519c36917aa170fffc7e381aa0ad' } }),
];
let schoolAllows = true;

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vista-ai-home-'));
  const stub = http.createServer((req, res) => {
    const send = (body) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.startsWith('/auth/v1/token')) return send({ access_token: 'stub', refresh_token: 'stub', expires_in: 3600 });
    if (req.url === '/api/v1/me/permissions') return send({ memberships: [{ organizationId: ORG, roleCode: 'instructor', status: 'active', permissionCodes: ['robot.control'] }] });
    if (req.url.endsWith('/ai-models/sync')) return send({ organizationId: ORG, generatedAt: new Date().toISOString(), models: schoolAllows ? SYNC_MODELS : [] });
    if (req.url.endsWith('/ai-models')) return send([]);
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const api = `http://127.0.0.1:${stub.address().port}`;
  const calibrationDir = (role) => path.join(home, 'calibration', role);
  const side = (serial, role) => ({ usbSerial: serial, acceptedConfigNames: ['stub.json'], calibrationDir: calibrationDir(role), calibrationSha256: '0'.repeat(64) });
  const pairFile = path.join(home, 'so101-pair.json');
  fs.writeFileSync(pairFile, JSON.stringify({ schema: 'vista.so101.pair.v1', pairId: 'ai-e2e', leader: side('STUBLEADER1', 'so_leader'), follower: side('STUBFOLLOWER1', 'so_follower'), operatorOrganizationId: ORG }));
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  const vlaHome = process.env.VISTA_VLA_HOME || path.join(os.homedir(), '.local/share/vista-vla');
  const hfHome = process.env.HF_HOME || path.join(os.homedir(), '.cache/huggingface');
  for (const key of Object.keys(env)) if (key.startsWith('XDG_CONFIG') || key.startsWith('VISTA_EDGE') || key.startsWith('VISTA_EXECUTION') || key.startsWith('VISTA_ROBOT')) delete env[key];
  Object.assign(env, { HOME: home, NODE_ENV: 'test', VISTA_DESKTOP_TEST_USER_DATA: path.join(home, 'user-data'), VISTA_EDUCATION_API: `${api}/api/v1`, VISTA_SUPABASE_URL: api, VISTA_SUPABASE_ANON_KEY: 'stub', VISTA_SO101_PAIR: pairFile, VISTA_VLA_HOME: vlaHome, HF_HOME: hfHome });
  const port = await freePort();
  const station = path.join(os.homedir(), '.config/vista-lab-station/execution.json');
  if (fs.existsSync(station)) { fs.mkdirSync(path.join(home, 'user-data'), { recursive: true }); fs.copyFileSync(station, path.join(home, 'user-data', 'execution.json')); }
  const exe = process.env.VISTA_SMOKE_EXECUTABLE;
  const binary = exe || require('electron');
  let stderr = '', browser;
  const child = spawn(binary, [...(exe ? [] : [ROOT]), `--remote-debugging-port=${port}`, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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
    await page.evaluate(() => [...document.querySelectorAll('.sidebar-nav button')].find((b) => b.textContent.trim() === 'AI Models / VLA').click());
    const q = (id) => `[data-testid="${id}"]`;
    await page.waitForFunction(() => /sẵn sàng/.test(document.querySelector('[data-testid="ai-runtime"]')?.textContent || ''), { timeout: 90000 });
    record.runtime = await text('ai-runtime');
    console.log(`PASS runtime: ${record.runtime}`);
    const choose = async (method, sample, prompt) => {
      await page.click(q(`ai-method-${method}`));
      await page.select(q('ai-source'), sample);
      await sleep(400);
      if (method === 'hybrid') await page.select(q('ai-detector'), 'color');   // the colour samples; with the halogen weights present the panel defaults to YOLO
      await page.$eval(q('ai-prompt'), (el, v) => { el.value = v; el.dispatchEvent(new Event('input')); }, prompt);
    };
    const plan = async (shot) => {
      const began = Date.now();
      await page.waitForFunction(() => !document.querySelector('[data-testid="ai-plan"]').disabled, { timeout: 30000 });
      await page.click(q('ai-plan'));
      await page.waitForFunction(() => document.querySelector('[data-testid="ai-task-preview"] h3') || document.querySelector('[data-testid="ai-error"]').textContent, { timeout: 10 * 60000 });
      const result = { ms: Date.now() - began, error: await text('ai-error'), preview: await page.$eval(q('ai-task-preview'), (el) => el.innerText.split('\n').slice(0, 24).join(' | ')) };
      await sleep(3500);   // let the twin play into the motion before the picture
      if (!result.error && /CÓ KẾ HOẠCH/.test(result.preview)) {   // a plan with a trajectory (a refused plan has nothing to play): the real Digital Twin must play the plan to its end on its own, with no further click
        await page.waitForFunction(() => [...document.querySelectorAll('.ai-twin-note')].some((n) => /hết/.test(n.textContent)), { timeout: 120000 });
        result.twinPlayedToEnd = true;
      }
      if (shot) { await page.$eval(q('ai-task-preview'), (el) => el.closest('.op-tile').scrollIntoView()); await page.screenshot({ path: path.join(out, shot) }); }
      if (!result.error) {
        // Run in real mode on a sample observation must plan, explain why it cannot run the robot, and start nothing
        await page.waitForFunction(() => !document.querySelector('[data-testid="ai-run-button"]').disabled, { timeout: 60000 });
        await page.click(q('ai-mode-real')); await page.click(q('ai-run-button')); await sleep(600);
        await page.waitForFunction(() => !document.querySelector('[data-testid="ai-run-button"]').disabled, { timeout: 10 * 60000 });
        assert.equal(await page.$eval(q('ai-stop'), (el) => el.disabled), true, 'a sample observation must never start the robot');
        assert.match(await text('ai-error'), /camera|robot|Không thấy vật/i, `the refusal must be explained; error="${await text('ai-error')}" hint="${await text('ai-start-hint')}"`);
        await page.click(q('ai-mode-sim'));
      }
      record.runs.push(result);
      return result;
    };

    await choose('hybrid', 'table', 'Move the red block into the tray.');
    let r = await plan('ai-hybrid.png');
    assert.equal(r.error, ''); assert.equal(r.twinPlayedToEnd, true, 'the Twin must play the plan to its end'); assert.match(r.preview, /CÓ KẾ HOẠCH/); assert.ok(await page.$(`${q('ai-twin')} canvas`), 'no twin');
    console.log(`PASS hybrid ${r.ms} ms: ${r.preview.slice(0, 220)}`);

    await choose('hybrid', 'table', 'Throw the red block.');
    r = await plan();
    assert.match(r.error, /UNSUPPORTED_ACTION/);
    console.log(`PASS unsupported prompt refused: ${r.error}`);

    await choose('act', 'a1', 'Pick up the block and put it in the bin.');
    await page.select(q('ai-model'), 'lichtphyz/act_v3_aug_desktop'); await sleep(400);
    await page.select(q('ai-source'), 'a1'); await sleep(400);
    r = await plan('ai-act.png');
    assert.equal(r.error, ''); assert.match(r.preview, /CÓ KẾ HOẠCH/); assert.match(r.preview, /Suy luận/);
    console.log(`PASS ACT ${r.ms} ms: ${r.preview.slice(0, 260)}`);

    await choose('smolvla', 's1', 'Pick up the cube and place it in the box.');
    r = await plan('ai-smolvla.png');
    assert.equal(r.error, ''); assert.match(r.preview, /CÓ KẾ HOẠCH/);
    console.log(`PASS SmolVLA ${r.ms} ms: ${r.preview.slice(0, 260)}`);

    // The school switches the model off: the next plan is refused by the server's answer, read fresh (nothing new starts without the school's permission).
    schoolAllows = false;
    await choose('smolvla', 's1', 'Pick up the cube and place it in the box.');
    r = await plan();
    assert.match(r.error, /MODEL_NOT_ALLOWED/);
    schoolAllows = true;
    console.log(`PASS model disabled by the school: ${r.error}`);

    await page.click(q('ai-method-hybrid'));
    await page.select(q('ai-source'), '');
    // Nothing is chosen for the Operator: pick the Head camera from the list, then the Wrist camera (view-only in this method).
    await page.waitForFunction((sel) => [...(document.querySelector(sel)?.options || [])].some((o) => o.value && o.value !== '__missing'), { timeout: 20000 }, q('ai-camera-head'));
    const firstCamera = (id) => page.$eval(q(id), (select) => [...select.options].find((o) => o.value && o.value !== '__missing')?.value);
    await page.select(q('ai-camera-head'), await firstCamera('ai-camera-head'));
    await sleep(1500);
    await page.select(q('ai-camera-wrist'), await firstCamera('ai-camera-wrist'));
    await sleep(2500);
    const lit = await page.$eval(q('ai-canvas-top'), (c) => c.getContext('2d').getImageData(320, 240, 1, 1).data.reduce((a, b) => a + b, 0));
    assert.ok(lit > 0, 'no live camera preview');
    // The Wrist camera is shown beside the Head camera for the Operator to watch the jaws; it is view-only (never part of the plan request).
    const wristShown = await page.$(q('ai-canvas-wrist'));
    assert.ok(wristShown, `no Wrist camera view in the hybrid panel: ${await page.$eval(q('ai-cameras'), (c) => c.innerText)}`);
    console.log('PASS Wrist camera view beside the Head camera (view-only)');
    // Live detection: starts with the camera, stays at 3-5 FPS or less, stops when the method changes (the detector child must be gone).
    const detectors = () => { try { return Number(require('node:child_process').execSync(`pgrep -fc '[${path.join(ROOT, 'vla')[0]}]${path.join(ROOT, 'vla').slice(1)}/ai_worker.py detect-stream' || true`, { encoding: 'utf8' })   /* only this test's own workers: an installed Desktop running elsewhere is not counted */.trim() || 0); } catch { return 0; } };
    await page.waitForFunction(() => /FPS/.test(document.querySelector('[data-testid="ai-live"]')?.textContent || ''), { timeout: 60000 });
    await sleep(4000);
    const liveText = await text('ai-live'); record.live = liveText;
    const fps = Number(/([\d.]+) FPS/.exec(liveText)?.[1]);
    assert.ok(fps > 0 && fps <= 5, `live detection rate ${fps} FPS out of 0-5`);
    assert.ok(detectors() >= 1, 'live detector is not running');
    console.log(`PASS live detection: ${liveText}`);
    await page.$eval(q('ai-prompt'), (el) => { el.value = 'Pick up the red block.'; el.dispatchEvent(new Event('input')); });
    r = await plan('ai-live-camera.png');
    console.log(`PASS live camera (Chromium fake device): ${r.error || r.preview.slice(0, 200)}`);
    await page.click(q('ai-method-act')); await sleep(3000);
    assert.equal(await page.$eval(q('ai-live'), (el) => el.hidden), true, 'live note must go away with the camera method');
    assert.equal(detectors(), 0, 'live detector must stop when leaving Vision + FK/IK');
    console.log('PASS live detection stops when the method changes');
    await page.click(q('ai-method-hybrid')); await page.select(q('ai-source'), ''); await sleep(3000);
    assert.ok(detectors() >= 1, 'live detector did not restart');
    await page.evaluate(() => [...document.querySelectorAll('.sidebar-nav button')].find((b) => b.textContent.trim() === 'Execution History').click());
    await sleep(3000);
    assert.equal(detectors(), 0, 'live detector must stop when leaving the page');
    console.log('PASS live detection stops when leaving the page');
    assert.deepEqual(errors, []);
    const log = path.join(home, 'user-data', 'logs');
    record.stationLog = fs.readdirSync(log).flatMap((f) => fs.readFileSync(path.join(log, f), 'utf8').split('\n').filter((l) => l.includes('"ai_')));
    assert.ok(!record.stationLog.some((l) => l.includes('ai_run_started')), 'nothing may have started');
    fs.writeFileSync(path.join(out, 'ai-e2e.json'), JSON.stringify(record, null, 1));
    console.log(`Evidence: ${out}`);
  } catch (error) {
    console.error(error.stack, '\napp output:', stderr.slice(-2000));
    try { const [p] = await browser.pages(); await p.screenshot({ path: path.join(out, 'ai-failure.png') }); } catch { /* window gone */ }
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
