'use strict';
/**
 * Opens the real Desktop window against a SANDBOX so a person can try Robot Setup by hand: a fake school backend on loopback, a temporary
 * station and a FAKE follower serial. Nothing of this computer's station, runtime or calibration is read, no serial port is opened and no motor
 * code exists in the stand-in executor. Close the window (or Ctrl+C) to stop; the temporary files are removed.
 *
 *   node scripts/robot-setup-sandbox.cjs
 * Accounts (fake): admin-both@example.test / admin-new@example.test (School Admin), teacher-new@example.test (Instructor); password: fake-password
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const f = require('../tests/support/fake-station.cjs');

const root = path.join(__dirname, '..');
const EXECUTOR = `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a.includes('vista_edge.agent')) setInterval(() => {}, 1000);
else if (a.includes('--list')) console.log(JSON.stringify({ type: 'list', executions: [] }));
`;

(async () => {
  const backend = f.fakeBackend();
  const station = f.fakeStation(backend);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const reply = await backend.fetchImpl(`http://127.0.0.1${req.url}`, { method: req.method, headers: { Authorization: req.headers.authorization }, body: body || undefined });
      res.writeHead(reply.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(await reply.json()));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const identity = JSON.parse(fs.readFileSync(station.identity, 'utf8'));
  fs.writeFileSync(station.identity, JSON.stringify({ ...identity, apiBase: `${origin}/api/v1` }));
  backend.state.robots[f.ORG_NEW].push({ id: f.uuid(14), name: 'SO101 B', serialNo: 'NEW-003', ownership: 'assigned', adminState: 'available', usage: 'allocated' });
  const execution = JSON.parse(fs.readFileSync(path.join(station.configDir, 'execution.json'), 'utf8'));
  fs.writeFileSync(execution.python, EXECUTOR); fs.chmodSync(execution.python, 0o755);
  const home = path.join(station.root, 'home');
  const edge = path.join(home, '.local', 'share', 'vista-edge');
  for (const dir of ['agent', 'venv/bin', 'model/so101']) fs.mkdirSync(path.join(edge, dir), { recursive: true });
  fs.writeFileSync(path.join(edge, 'venv/bin/python'), EXECUTOR, { mode: 0o755 });

  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  for (const key of Object.keys(env)) if (key.startsWith('VISTA_') || key.startsWith('XDG_CONFIG') || key.startsWith('HF_')) delete env[key];
  Object.assign(env, { HOME: home, NODE_ENV: 'test', VISTA_DESKTOP_TEST_USER_DATA: station.configDir, VISTA_SETUP_TEST_SERIALS: `${f.FOLLOWER},${f.LEADER}`,
    VISTA_EDUCATION_API: `${origin}/api/v1`, VISTA_SUPABASE_URL: origin, VISTA_SUPABASE_ANON_KEY: 'fake-anon-key' });
  if (process.env.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
  if (process.env.DISPLAY) env.DISPLAY = process.env.DISPLAY;
  if (process.env.WAYLAND_DISPLAY) env.WAYLAND_DISPLAY = process.env.WAYLAND_DISPLAY;
  console.log('SANDBOX: fake accounts admin-both@example.test, admin-new@example.test, teacher-new@example.test; password fake-password');
  const child = spawn(require('electron'), [root], { cwd: root, env, stdio: 'inherit' });
  const done = () => { server.close(); fs.rmSync(station.root, { recursive: true, force: true }); };
  child.on('close', () => { done(); process.exit(0); });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
})();
