'use strict';
/**
 * VLA model demo (Operator screen "AI Models / VLA"): runs vla/vla_demo.py in its own Python environment and hands its JSON lines to the renderer.
 * Inference only: this module has no robot, Edge or API access, and the predicted actions are displayed, never sent anywhere.
 */
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_MODEL = 'Elbarbary/so101_smolvla';
const TIMEOUT_MS = { status: 60_000, import: 30 * 60_000, run: 10 * 60_000 };
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,99}$/;

const defaultPython = (env = process.env) => env.VISTA_VLA_PYTHON
  || path.join(env.VISTA_VLA_HOME || path.join(os.homedir(), '.local', 'share', 'vista-vla'), 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
// Python cannot read inside app.asar: the folder is unpacked next to it (package.json asarUnpack)
const scriptDir = () => path.join(__dirname, 'vla').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

class VlaDemo {
  constructor({ python = defaultPython(), dir = scriptDir(), env = process.env, spawn = childProcess.spawn, exists = fs.existsSync, log = () => {} } = {}) {
    Object.assign(this, { python, dir, env, spawn, exists, log, child: null, task: null });
  }

  _run(command, args, onProgress = () => {}) {
    if (!this.exists(this.python)) return Promise.reject(new Error('vla_runtime_missing'));
    if (command !== 'status' && this.child) return Promise.reject(new Error('vla_busy'));
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const keep = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'LANG', 'HF_HOME', 'HF_ENDPOINT', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'CUDA_VISIBLE_DEVICES', 'VISTA_VLA_HOME'];
      const env = { ...Object.fromEntries(keep.filter((k) => this.env[k] !== undefined).map((k) => [k, this.env[k]])), PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' };
      const child = this.spawn(this.python, [path.join(this.dir, 'vla_demo.py'), command, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      if (command !== 'status') { this.child = child; this.task = command; }
      let buffer = '', stderr = '', outcome = null, ended = false;
      const timer = setTimeout(() => { outcome = { type: 'error', code: 'TIMEOUT', message: 'Quá thời gian chờ.' }; child.kill('SIGKILL'); }, TIMEOUT_MS[command]);
      const finish = (code) => {
        if (ended) return;
        ended = true; clearTimeout(timer);
        const cancelled = child.vlaCancelled === true;
        if (this.child === child) { this.child = null; this.task = null; }
        if (cancelled) outcome = { type: 'error', code: 'CANCELLED', message: 'Đã hủy.' };
        if (!outcome) outcome = { type: 'error', code: 'WORKER_FAILED', message: `Tiến trình VLA dừng với mã ${code}.` };
        if (command !== 'status') this.log({ event: `vla_${command}`, ok: outcome.type === 'result', code: outcome.code || null, model: outcome.model?.repo || null, device: outcome.device || null,
          inferenceSeconds: outcome.inferenceSeconds ?? null, durationMs: Date.now() - started, detail: outcome.type === 'error' ? stderr.split('\n').filter(Boolean).slice(-3).join(' | ').slice(-400) : null });
        if (outcome.type === 'result') { const { type, ...data } = outcome; return resolve(data); }
        return reject(new Error(`vla:${outcome.code}:${outcome.message}`));
      };
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
          const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
          let message; try { message = JSON.parse(line); } catch { continue; }
          if (message.type === 'progress') onProgress({ stage: String(message.stage) });
          else if (message.type === 'result' || message.type === 'error') outcome = message;
        }
      });
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
      child.once('error', (error) => { outcome = { type: 'error', code: 'WORKER_FAILED', message: error.code || 'spawn failed' }; finish(null); });
      child.once('close', finish);
    });
  }

  /** Runtime, imported models and the recorded sample observations (their camera images as data URLs for the preview). */
  async status() {
    if (!this.exists(this.python)) return { runtime: { ready: false, missing: 'python' }, models: [], samples: null, defaultModel: DEFAULT_MODEL, busy: false };
    const data = await this._run('status', []);
    const samples = data.samples;
    for (const sample of samples?.samples || []) {
      sample.previews = Object.fromEntries(Object.entries(sample.images).map(([camera, file]) => [camera, `data:image/png;base64,${fs.readFileSync(path.join(this.dir, 'samples', path.basename(file))).toString('base64')}`]));
    }
    return { ...data, defaultModel: DEFAULT_MODEL, busy: Boolean(this.child), task: this.task };
  }

  importModel(repo, revision = 'main', onProgress) {
    if (typeof repo !== 'string' || !REPO.test(repo) || typeof revision !== 'string' || !REVISION.test(revision) || revision.includes('..')) return Promise.reject(new Error('vla:BAD_REPOSITORY:Nhập repository dạng owner/name.'));
    return this._run('import', ['--repo', repo, '--revision', revision], onProgress);
  }

  run({ model, sample, prompt, seed = 0 } = {}, onProgress) {
    if (typeof model !== 'string' || !REPO.test(model) || typeof sample !== 'string' || !/^[a-z0-9]{1,16}$/.test(sample)) return Promise.reject(new Error('vla:BAD_REQUEST:Chọn model và observation mẫu.'));
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 300) return Promise.reject(new Error('vla:BAD_PROMPT:Nhập prompt từ 1 đến 300 ký tự.'));
    if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 31) return Promise.reject(new Error('vla:BAD_REQUEST:Seed không hợp lệ.'));
    // "=" form: a prompt that begins with "-" stays a value
    return this._run('run', ['--model', model, '--sample', sample, `--prompt=${prompt}`, '--seed', String(seed)], onProgress);
  }

  cancel() {
    if (!this.child) return false;
    this.child.vlaCancelled = true;
    this.child.kill('SIGKILL');
    return true;
  }
}

module.exports = { VlaDemo, DEFAULT_MODEL, defaultPython };
