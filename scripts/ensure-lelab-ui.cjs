'use strict';
// Builds the VISTA fork of the LeLab frontend (third_party/lelab-frontend) when dist/ is missing or older than its sources. Reproducible: npm ci from the lockfile.
const fs = require('node:fs'); const path = require('node:path'); const { spawnSync } = require('node:child_process');
const dir = path.join(__dirname, '..', 'third_party', 'lelab-frontend'); const dist = path.join(dir, 'dist', 'index.html');
const newest = (p) => { let t = 0; for (const e of fs.readdirSync(p, { withFileTypes: true })) { const f = path.join(p, e.name); t = Math.max(t, e.isDirectory() ? newest(f) : fs.statSync(f).mtimeMs); } return t; };
const stale = !fs.existsSync(dist) || fs.statSync(dist).mtimeMs < Math.max(newest(path.join(dir, 'src')), fs.statSync(path.join(dir, 'package-lock.json')).mtimeMs);
if (process.argv.includes('--check')) { process.exit(stale ? 1 : 0); }
if (stale) {
  const run = (args) => { const r = spawnSync('npm', args, { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' }); if (r.error) console.error(r.error.message); if (r.status !== 0) process.exit(r.status || 1); };
  if (!fs.existsSync(path.join(dir, 'node_modules'))) run(['ci', '--no-audit', '--no-fund']);
  run(['run', 'build']);
}
