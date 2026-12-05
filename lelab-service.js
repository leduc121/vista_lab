'use strict';
/**
 * Lifecycle of the managed LeLab backend (Hugging Face LeLab v0.1.0, Apache-2.0, commit 9b5afae — run unmodified from its own virtualenv).
 * Desktop owns the process: one instance, loopback only, random port, no browser, stopped with the app. It never opens a serial port itself.
 */
const net = require('node:net');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const childProcess = require('node:child_process');

const STATES = Object.freeze({ STOPPED: 'STOPPED', STARTING: 'STARTING', RUNNING: 'RUNNING', STOPPING: 'STOPPING', ERROR: 'ERROR' });

function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

/** `target` is `{ socketPath }` (POSIX: the LeLab backend has NO TCP listener) or `{ host, port }` (Windows fallback, loopback only). */
function probeHealth(target, timeoutMs = 1000) {
  const options = typeof target === 'number' ? { host: '127.0.0.1', port: target } : target;
  return new Promise((resolve) => {
    const req = http.get({ ...options, path: '/health', timeout: timeoutMs }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

class LeLabService {
  constructor({ python, logPath, guardDir, readGuardStatus, spawn = childProcess.spawn, probe = probeHealth, pickPort = freeLoopbackPort, startTimeoutMs = 45000, stopGraceMs = 4000, killTree } = {}) {
    this.guardDir = guardDir; this.readGuardStatus = readGuardStatus || ((file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } });
    this.guardDirRun = null; this.guardStatusPath = null; this.guard = null;
    this.python = python; this.logPath = logPath; this.spawn = spawn; this.probe = probe; this.pickPort = pickPort;
    this.startTimeoutMs = startTimeoutMs; this.stopGraceMs = stopGraceMs;
    this.killTree = killTree || ((child, signal) => { try { process.platform === 'win32' ? child.kill(signal) : process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } } });
    this.state = STATES.STOPPED; this.port = null; this.sockDir = null; this.socketPath = null; this.child = null; this.error = null; this.startedAt = null; this.logFd = null; this._starting = null;
  }
  /** Where the gateway reaches the backend. Unix socket in an owner-only (0700) directory when available. */
  target() { return this.socketPath ? { socketPath: this.socketPath } : this.port ? { host: '127.0.0.1', port: this.port } : null; }
  status() { const live = this.guardStatus() || this.guard; return { guard: live ? { installed: live.installed === true, version: live.version ?? null, refusals: Number.isInteger(live.refusals) ? live.refusals : 0, lastRefusal: live.lastRefusal?.code ?? null, detail: live.lastRefusal?.message ? String(live.lastRefusal.message).slice(0, 200) : null } : null, state: this.state, transport: this.socketPath ? 'unix-socket (no TCP listener)' : this.port ? 'loopback-tcp' : null, port: this.port, pid: this.child?.pid ?? null, startedAt: this.startedAt, error: this.error, python: this.python ? path.basename(path.dirname(path.dirname(this.python))) : null }; }

  async start() {
    if (this.state === STATES.RUNNING) return this.status();
    if (this.state === STATES.STARTING) return this._starting;
    if (this.state === STATES.STOPPING) throw new Error('lelab_stopping');
    this.state = STATES.STARTING; this.error = null;
    this._starting = this._start().catch((error) => { this.error = error.message; this.state = STATES.ERROR; this._cleanup(); throw error; });
    return this._starting;
  }
  async _start() {
    if (!this.python || !fs.existsSync(this.python)) throw new Error('lelab_python_missing');
    // The action guard is mandatory: LeLab is never started without the validated boundary in front of every Goal_Position write (VISTA-SAFETY-P0-001).
    if (!this.guardDir || !fs.existsSync(path.join(this.guardDir, 'sitecustomize.py')) || !fs.existsSync(path.join(this.guardDir, 'vista_action_guard.py'))) throw new Error('lelab_guard_missing');
    const runBase = process.env.XDG_RUNTIME_DIR && fs.existsSync(process.env.XDG_RUNTIME_DIR) ? process.env.XDG_RUNTIME_DIR : os.tmpdir();
    this.guardDirRun = fs.mkdtempSync(path.join(runBase, 'vista-lelab-guard-')); fs.chmodSync(this.guardDirRun, 0o700);
    this.guardStatusPath = path.join(this.guardDirRun, 'guard-status.json'); this.guard = null;
    let bind;
    if (this.useSocket !== false && process.platform !== 'win32') {
      const base = process.env.XDG_RUNTIME_DIR && fs.existsSync(process.env.XDG_RUNTIME_DIR) ? process.env.XDG_RUNTIME_DIR : os.tmpdir();
      this.sockDir = fs.mkdtempSync(path.join(base, 'vista-lelab-')); fs.chmodSync(this.sockDir, 0o700);
      this.socketPath = path.join(this.sockDir, 'lelab.sock'); bind = ['--uds', this.socketPath];
      var port = null;
    } else { var port = await this.pickPort(); bind = ['--host', '127.0.0.1', '--port', String(port)]; }
    if (this.logPath) { fs.mkdirSync(path.dirname(this.logPath), { recursive: true, mode: 0o700 }); this.logFd = fs.openSync(this.logPath, 'a', 0o600); }
    const stdio = ['ignore', this.logFd ?? 'ignore', this.logFd ?? 'ignore'];
    // Minimal, explicit environment: no tokens, no Hugging Face network. LeLab calibration/records live in the user's existing LeRobot cache.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG || 'C.UTF-8', HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', PYTHONUNBUFFERED: '1', PYTHONPATH: this.guardDir, VISTA_GUARD_STATUS: this.guardStatusPath };
    const child = this.spawn(this.python, ['-m', 'uvicorn', 'lelab.server:app', ...bind, '--log-level', 'info'],
      { stdio, env, detached: process.platform !== 'win32', windowsHide: true });
    this.child = child; this.port = port;
    child.once('exit', (code, signal) => {
      const unexpected = this.state === STATES.RUNNING || this.state === STATES.STARTING;
      this.child = null;
      if (unexpected) { this.error = `lelab_exited:${code ?? signal}`; this.state = STATES.ERROR; }
      else if (this.state !== STATES.ERROR) this.state = STATES.STOPPED; // a failed start (e.g. guard not installed) stays visible as ERROR
      this.port = null; this._removeSocket(); this._closeLog();
      this.onExit?.({ code, signal, unexpected });
    });
    child.once('error', (error) => { this.error = `lelab_spawn_failed:${error.code || error.message}`; this.state = STATES.ERROR; });
    const deadline = Date.now() + this.startTimeoutMs;
    while (Date.now() < deadline) {
      if (this.state === STATES.ERROR) throw new Error(this.error);
      if (await this.probe(this.target() || port)) {
        const guard = this.readGuardStatus(this.guardStatusPath);
        if (!guard || guard.installed !== true) throw new Error('lelab_guard_not_installed'); // healthy but unguarded = refuse (fail closed)
        this.guard = guard; this.state = STATES.RUNNING; this.startedAt = new Date().toISOString(); return this.status(); }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('lelab_start_timeout');
  }

  async stop() {
    const child = this.child;
    if (!child) { this.state = STATES.STOPPED; this.port = null; this._cleanup(); return this.status(); }
    this.state = STATES.STOPPING;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    this.killTree(child, 'SIGTERM');
    const timer = setTimeout(() => this.killTree(child, 'SIGKILL'), this.stopGraceMs);
    await exited; clearTimeout(timer);
    this.state = STATES.STOPPED; this.port = null; this.child = null; this._removeSocket(); this._closeLog();
    return this.status();
  }
  /** Live guard status written by the guard inside the LeLab process (refusal counters). Never trusted for safety: the guard itself enforces. */
  guardStatus() { return this.guardStatusPath ? this.readGuardStatus(this.guardStatusPath) : null; }
  _removeGuardDir() { if (this.guardDirRun) { try { fs.rmSync(this.guardDirRun, { recursive: true, force: true }); } catch { /* best effort */ } this.guardDirRun = null; this.guardStatusPath = null; } }
  _removeSocket() { this._removeGuardDir(); if (this.sockDir) { try { fs.rmSync(this.sockDir, { recursive: true, force: true }); } catch { /* best effort */ } this.sockDir = null; this.socketPath = null; } }
  _closeLog() { if (this.logFd !== null) { try { fs.closeSync(this.logFd); } catch { /* closed */ } this.logFd = null; } }
  _cleanup() { if (this.child) { this.killTree(this.child, 'SIGKILL'); this.child = null; } this.port = null; this._removeSocket(); this._closeLog(); }
}

module.exports = { LeLabService, STATES, freeLoopbackPort, probeHealth };
