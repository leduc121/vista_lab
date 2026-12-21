'use strict';
/**
 * Approved Program Execution: the second Desktop mode, separate from Teleoperation. It runs the Edge client `vista_edge.robot_execution` (fake follower
 * only; it opens no serial port) for plans an Instructor approved. Off unless VISTA_EXECUTION_AGENT_DIR, _PYTHON and _IDENTITY are all set.
 * It holds the same hardware lease as Teleoperation, so the two can never run together.
 */
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { OWNERS } = require('./lelab-policy');

const TORQUE_SCRIPT = path.join(__dirname, 'edge', 'torque_state.py').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);   // an external Python cannot read inside app.asar
const PREFLIGHT_VALID_MS = 60000;
const LIST_TIMEOUT_MS = 90000;    // generous for a paged queue on a slow network; a hung agent must not leave the screen "loading" forever
const TELEMETRY_SCHEMA = 'vista.so101.telemetry.v1';
const MAX_RECORDED = 6000;     // 10 min at the agent's 10 Hz: far above the 120 s plan limit plus transit
const JOINTS = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];

/** A telemetry line from the Edge executor, reduced to known fields with finite numbers; anything else is dropped (display only). */
function telemetrySample(m, receivedAt) {
  if (m?.schema !== TELEMETRY_SCHEMA || !Number.isInteger(m.seq) || !['so101-follower', 'fake-follower'].includes(m.source)) return null;
  const joints = (value) => Object.fromEntries(JOINTS.filter((name) => Number.isFinite(value?.[name])).map((name) => [name, value[name]]));
  return { seq: m.seq, t: Number.isFinite(m.t) ? m.t : 0, source: m.source, phase: ['approach', 'program', 'return'].includes(m.phase) ? m.phase : 'program',
    step: Number.isInteger(m.step) ? m.step : null, measured: joints(m.measured), commanded: joints(m.commanded), receivedAt };
}

/** Why the Edge agent could not list the queue: from its `list_error` line (server status) or from the error it died with. */
function listFailure(refused, stderr) {
  const status = Number(refused?.status) || Number(/ApiError: HTTP (\d{3})/.exec(stderr)?.[1]) || null;
  if (status === 401 || status === 403) return 'program_list_auth';
  if (status === 429) return 'program_list_rate_limited';
  if (status) return `program_list_http_${status}`;
  if (/URLError|ConnectionError|ConnectionRefused|ConnectionReset|RemoteDisconnected|TimeoutError|timed out|gaierror/.test(stderr)) return 'program_list_offline';
  if (/more pages than this station reads|KeyError: '(executions|id|plan)'/.test(stderr)) return 'program_list_pagination';
  return 'program_list_failed';
}

class ProgramExecution {
  constructor({ python, agentDir, identity, commissioning = '', modelDir = '', arbiter, spawn = childProcess.spawn, log = () => {}, now = Date.now, allows = () => true, listTimeoutMs = LIST_TIMEOUT_MS, poses = null }) {
    this.poses = poses;             // last real encoder pose, for the Digital Twin before live telemetry exists
    this.listTimeoutMs = listTimeoutMs;
    this.now = now; this.checked = null;
    this.allows = allows;             // Robot Setup: the station serves exactly one Robot Resource
    this.python = python; this.agentDir = agentDir; this.identity = identity; this.commissioning = commissioning; this.modelDir = modelDir; this.arbiter = arbiter; this.spawn = spawn; this.log = log;
    this.listed = new Map(); this.child = null; this.running = null; this.program = null; this.lines = []; this.errors = []; this.last = null;
    this.sample = null; this.startedAt = null; this.stopping = false;
    this.recorded = { id: null, samples: [], truncated: false };
  }

  _spawn(extra, onMessage) {
    const child = this.spawn(this.python, ['-m', 'vista_edge.robot_execution', '--identity', this.identity, ...(this.commissioning ? ['--commissioning', this.commissioning] : []), ...extra],
      { cwd: this.agentDir, env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG || 'C.UTF-8', ...(this.modelDir ? { VISTA_SO101_MODEL_DIR: this.modelDir } : {}), VISTA_QUEUE_SOURCES: 'ASSIGNMENT,CODING_STUDIO', PYTHONUNBUFFERED: '1', ...(extra.includes('--run') ? { VISTA_EXECUTION_TELEMETRY: '1' } : {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        try { onMessage(JSON.parse(line)); } catch { /* not a message */ }
      }
    });
    child.stderr.on('data', (chunk) => { this.errors = [...this.errors, ...chunk.toString('utf8').split('\n').filter(Boolean)].slice(-5); });
    return child;
  }

  /** Every approved program waiting for this station. A failure is always an error with its cause (never an empty list), and every attempt is logged. */
  list() {
    return new Promise((resolve, reject) => {
      const startedAt = this.now();
      let found = null, refused = null, stderr = '', settled = false, timer = null;
      const fail = (code, exitCode = null) => {
        if (settled) return; settled = true; clearTimeout(timer);
        // the last line of a traceback names the error; the agent never prints a token or a response body
        this.log({ event: 'program_list_failed', code, exitCode, durationMs: this.now() - startedAt, detail: stderr.trim().split('\n').pop()?.slice(0, 300) || null });
        reject(new Error(code));
      };
      const child = this._spawn(['--list'], (m) => { if (m.type === 'list') found = m.executions; else if (m.type === 'list_error') refused = m; });
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
      child.once('error', () => fail('program_list_failed'));
      timer = setTimeout(() => { fail('program_list_timeout'); child.kill?.('SIGKILL'); }, this.listTimeoutMs);
      timer.unref?.();
      child.once('exit', (code) => {
        if (settled) return undefined;
        if (code !== 0 || !found) return fail(listFailure(refused, stderr), code);
        settled = true; clearTimeout(timer);
        const shown = found.map((e) => (this.allows(e.robotId) ? e : { ...e, valid: false, otherResource: true }));
        this.listed = new Map(shown.map((e) => [e.id, e]));
        this.log({ event: 'program_list', count: shown.length, durationMs: this.now() - startedAt });
        return resolve(shown);
      });
    });
  }

  /** Physical runs only: read the pose with torque off (nothing moves). Holds the motor lease while the port is open. */
  preflight() {
    if (!this.commissioning) return Promise.reject(new Error('physical_not_commissioned'));
    if (this.child) return Promise.reject(new Error('program_already_running'));
    this.arbiter.acquire(OWNERS.APPROVED_PROGRAM, 'pose preflight');
    this.checked = null;
    return new Promise((resolve, reject) => {
      let report = null;
      const done = (settle, value) => { this.arbiter.release(OWNERS.APPROVED_PROGRAM); this.child = null; settle(value); };
      try { this.child = this._spawn(['--preflight'], (m) => { if (m.type === 'preflight') report = m; }); } catch (error) { done(reject, error); return; }
      const child = this.child;
      child.once('error', (error) => { if (this.child === child) done(reject, error); });
      child.once('exit', () => {
        if (this.child !== child) return;
        if (!report) return done(reject, new Error('preflight_failed'));
        this.checked = report.ok ? this.now() : null;
        this.poses?.save(report.pose, 'preflight');          // read with torque off: where the arm really is
        return done(resolve, report);
      });
    });
  }

  /** Physical runs only: which follower motors hold torque right now (read only; edge/torque_state.py). Never cached. */
  torqueState({ timeoutMs = 15000 } = {}) {
    if (!this.commissioning) return Promise.reject(new Error('physical_not_commissioned'));
    if (this.child) return Promise.reject(new Error('program_already_running'));
    this.arbiter.acquire(OWNERS.APPROVED_PROGRAM, 'torque check');
    return new Promise((resolve) => {
      let out = '', done = false, child = null;
      const finish = (value) => { if (done) return; done = true; clearTimeout(timer); this.arbiter.release(OWNERS.APPROVED_PROGRAM); this.child = null; resolve(value); };
      const timer = setTimeout(() => { child?.kill?.('SIGKILL'); finish({ ok: false, code: 'TIMEOUT' }); }, timeoutMs);
      try { child = this.child = this.spawn(this.python, [TORQUE_SCRIPT, this.commissioning], { cwd: this.agentDir, env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG || 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch { finish({ ok: false, code: 'SPAWN_FAILED' }); return; }
      child.stdout.on('data', (chunk) => { out = (out + chunk.toString('utf8')).slice(-4000); });
      child.once('error', () => finish({ ok: false, code: 'SPAWN_FAILED' }));
      child.once('close', () => { try { const r = JSON.parse(out.trim().split('\n').pop()); finish(r.ok === true && Array.isArray(r.on) ? { ok: true, on: r.on.map(String) } : { ok: false, code: String(r.code || 'UNKNOWN') }); } catch { finish({ ok: false, code: 'NO_ANSWER' }); } });
    });
  }

  /** The caller has shown the plan and obtained the Operator's confirmation. `supported`: the Operator confirmed the arm is mechanically supported. */
  start(id, { supported = false } = {}) {
    if (this.child) throw new Error('program_already_running');
    const program = this.listed.get(id);
    if (program && !this.allows(program.robotId)) throw new Error('resource_not_bound');
    if (!program?.valid) throw new Error('program_not_listed');
    if (program.physical && !this.commissioning) throw new Error('physical_not_commissioned');
    if (program.physical && supported !== true) throw new Error('support_not_confirmed');
    if (program.physical && !(this.checked !== null && this.now() - this.checked <= PREFLIGHT_VALID_MS)) throw new Error('preflight_required');
    this.checked = null;
    this.arbiter.acquire(OWNERS.APPROVED_PROGRAM, 'approved program');       // throws hardware_busy while Teleoperation or the Edge runtime holds the arms
    this.running = id; this.program = program; this.lines = []; this.errors = []; this.last = null;
    this.sample = null; this.startedAt = this.now(); this.stopping = false;
    this.recorded = { id, samples: [], truncated: false };      // kept after the run ends (COMPLETED, STOPPED or FAILED) for replay, until the next run starts
    let result = null;
    const finish = (code) => {
      if (this.running !== id) return;
      // an older installed agent does not report a refused claim: it ends with a traceback. Say that the server refused, never show the traceback
      if (!result && /ApiError: HTTP 409/.test(this.errors.join('\n'))) result = { state: 'NOT_STARTED', code: 'CLAIM_REFUSED' };
      this.last = { ...(result || { state: 'FAILED', code: `PROCESS_EXIT_${code}` }), program, detail: result ? '' : this.errors.join('\n') };
      if (this.sample?.source === 'so101-follower') this.poses?.save(this.sample.measured, 'run');
      this.child = null; this.running = null; this.listed.delete(id);
      this.arbiter.release(OWNERS.APPROVED_PROGRAM);
      this.log({ event: 'program_finished', id, state: this.last.state, code: this.last.code || null, detail: this.last.detail || null, durationMs: Math.max(0, this.now() - this.startedAt), stepsDone: this.last.stepsDone ?? null, program: { id: program.id, sourceType: program.sourceType === 'CODING_STUDIO' ? 'CODING_STUDIO' : 'ASSIGNMENT', submissionId: program.submissionId || null, steps: program.steps || null, robotId: program.robotId, physical: Boolean(program.physical), sourceSha256: program.sourceSha256 || null, planSha256: program.planSha256 || null, context: { studentCode: program.context?.studentCode || null, classroomName: program.context?.classroomName || null, versionNumber: program.context?.versionNumber ?? null, grade: program.context?.grade || null, studentName: program.context?.studentName || null, assignmentTitle: program.context?.assignmentTitle || null, programTitle: program.context?.programTitle || null, className: program.context?.className || null, courseTitle: program.context?.courseTitle || null, robot: program.context?.robot ? { name: program.context.robot.name, serialNo: program.context.robot.serialNo } : null } } });
    };
    try {
      this.child = this._spawn(['--run', id, ...(program.physical ? ['--confirm-physical'] : [])], (m) => { if (m.type === 'result') result = m; else if (m.type === 'telemetry') this._sample(m); else if (m.type === 'log') this.lines = [...this.lines, String(m.text)].slice(-30); });
    } catch (error) { finish('spawn'); throw error; }
    this.child.once('error', () => finish('error'));
    this.child.once('exit', finish);
    this.log({ event: 'program_started', id });
  }

  _sample(message) {
    const sample = telemetrySample(message, this.now());
    if (!sample) return;
    this.sample = sample;
    if (this.recorded.samples.length >= MAX_RECORDED) { this.recorded.truncated = true; return; }
    const { receivedAt: _unused, seq: _seq, ...kept } = sample;
    this.recorded.samples.push(kept);
  }

  /** Every sample the agent reported for the current or the last run. Display data only: memory, no process, no port. */
  recording() { return { id: this.recorded.id, samples: this.recorded.samples.slice(), truncated: this.recorded.truncated }; }

  /** Never gated: asks the running program to stop. */
  stop() {
    if (!this.child) return false;
    this.child.stdin.write('STOP\n');
    this.stopping = true;
    return true;
  }

  status() { return { enabled: true, commissioned: Boolean(this.commissioning), running: this.running, program: this.running ? this.program : null, stopping: Boolean(this.running && this.stopping), lines: this.lines, last: this.last }; }

  /** Polled often by the execution view, apart from status() so a new sample does not redraw the page. Reads memory only: no process, no port. */
  telemetry() {
    const sample = this.sample;
    return { running: this.running, startedAt: this.startedAt, sample, ageMs: sample ? Math.max(0, this.now() - sample.receivedAt) : null, lastPose: this.poses?.load() || null };
  }
}

/** Environment variables (development) or `<userData>/execution.json` (installed app). Off unless python, agent directory and identity all exist. */
function fromEnvironment(env, { arbiter, log, allows, poses, exists = fs.existsSync, configFile = '', readFile = fs.readFileSync } = {}) {
  let saved = {};
  if (configFile) { try { saved = JSON.parse(readFile(configFile, 'utf8')) || {}; } catch { saved = {}; } }
  const agentDir = env.VISTA_EXECUTION_AGENT_DIR || saved.agentDir, python = env.VISTA_EXECUTION_PYTHON || saved.python, identity = env.VISTA_EXECUTION_IDENTITY || saved.identity;
  const commissioning = env.VISTA_EXECUTION_COMMISSIONING || saved.commissioning || '';
  if (![agentDir, python, identity].every((p) => typeof p === 'string' && p && exists(p))) return null;
  // the Edge installer keeps the SO-101 model next to the agent (<app>/agent, <app>/model/so101); a configured path always wins, so a wrong one fails loudly
  const installedModel = path.join(agentDir, '..', 'model', 'so101');
  const configuredModel = env.VISTA_SO101_MODEL_DIR || (typeof saved.modelDir === 'string' ? saved.modelDir : '');
  const modelDir = configuredModel || (exists(installedModel) ? installedModel : '');
  return new ProgramExecution({ python, agentDir, identity, modelDir, commissioning: typeof commissioning === 'string' && commissioning && exists(commissioning) ? commissioning : '', arbiter, log, allows, poses: commissioning ? poses : null });
}

module.exports = { ProgramExecution, fromEnvironment, telemetrySample };
