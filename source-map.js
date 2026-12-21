'use strict';
/** Line numbers of an approved program's commands, from edge/source_map.py run with the station's Edge agent. Display only; a failure is a stated reason, never a guess. */
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');

const SCRIPT = path.join(__dirname, 'edge', 'source_map.py').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);   // an external Python cannot read inside app.asar

function mapSource({ python, agentDir, source, steps, sha256 = null, spawn = childProcess.spawn, timeoutMs = 20000 }) {
  if (typeof source !== 'string' || !source) return Promise.resolve({ ok: false, reason: 'no_source' });
  if (sha256 && crypto.createHash('sha256').update(source, 'utf8').digest('hex') !== sha256) return Promise.resolve({ ok: false, reason: 'source_mismatch' });
  return new Promise((resolve) => {
    let out = '', done = false, child = null;
    const finish = (value) => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { finish({ ok: false, reason: 'timeout' }); child?.kill('SIGKILL'); }, timeoutMs);
    try {
      child = spawn(python, [SCRIPT], { cwd: agentDir, env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG || 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { finish({ ok: false, reason: 'spawn_failed' }); return; }
    child.stdout.on('data', (chunk) => { out = (out + chunk.toString('utf8')).slice(-20000); });
    child.once('error', () => finish({ ok: false, reason: 'spawn_failed' }));
    child.once('close', () => { try { const parsed = JSON.parse(out.trim().split('\n').pop()); finish(parsed.ok === true && Array.isArray(parsed.lines) ? { ok: true, lines: parsed.lines } : { ok: false, reason: String(parsed.reason || 'unknown') }); } catch { finish({ ok: false, reason: 'no_answer' }); } });
    child.stdin.end(JSON.stringify({ source, steps }));
  });
}

module.exports = { mapSource, SCRIPT };
