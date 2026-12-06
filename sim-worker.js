'use strict';
/**
 * The simulation Edge worker (MuJoCo only) for the station's CURRENT identity, so a newly bound school can run Python Practical without a terminal.
 * The command is fixed: no shell, no argument comes from the screen, no serial port, no physical engine.
 */
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const RUN_ARGS = Object.freeze(['--engine', 'mujoco', '--poll', '2', '--sandbox-timeout', '10']);

function installedPaths(home) {
  const root = path.join(home, '.local', 'share', 'vista-edge');
  return { agentDir: path.join(root, 'agent'), python: path.join(root, 'venv', 'bin', 'python'), modelDir: path.join(root, 'model', 'so101') };
}

class SimWorker {
  constructor({ agentDir, python, modelDir, identity, spawn = childProcess.spawn, exists = fs.existsSync, log = () => {} }) {
    Object.assign(this, { agentDir, python, modelDir, identity, spawn, exists, log });
    this.child = null; this.runningFor = null; this.lastExit = null;
  }

  available() { return [this.agentDir, this.python, this.modelDir].every((p) => this.exists(p)); }

  /** `identity` is a function: the file the station is bound to at the moment of starting. */
  start() {
    if (this.child) return this.status();
    if (!this.available()) throw new Error('sim_worker_not_installed');
    const identity = this.identity();
    if (!identity || !this.exists(identity)) throw new Error('edge_identity_missing');
    const child = this.spawn(this.python, ['-m', 'vista_edge.agent', 'run', '--identity', identity, ...RUN_ARGS], { cwd: this.agentDir, stdio: 'ignore', shell: false,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG || 'C.UTF-8', VISTA_SO101_MODEL_DIR: this.modelDir, PYTHONUNBUFFERED: '1' } });
    this.child = child; this.runningFor = identity; this.lastExit = null;
    const done = (code) => { if (this.child !== child) return; this.child = null; this.runningFor = null; this.lastExit = code; this.log({ event: 'sim_worker_exited', code: String(code) }); };
    child.once('exit', done); child.once('error', () => done('error'));
    this.log({ event: 'sim_worker_started' });
    return this.status();
  }

  stop() { if (this.child) { this.child.kill('SIGTERM'); this.child = null; this.runningFor = null; this.log({ event: 'sim_worker_stopped' }); } return this.status(); }

  status() { return { available: this.available(), running: Boolean(this.child), lastExit: this.lastExit }; }
}

module.exports = { SimWorker, installedPaths, RUN_ARGS };
