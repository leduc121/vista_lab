'use strict';
/**
 * VISTA Robot Control Station controller: managed LeLab service + guarded gateway + exclusive hardware ownership.
 * Opening this screen never touches a motor: the service only serves the UI. Motors move only after the operator presses LeLab's own Start
 * button AND the request passes pair validation (serials, calibration hashes, no other process on the ports) AND the arbiter grants the lease.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { LeLabGateway } = require('./lelab-gateway');
const { validateTeleopRequest, validateCalibrationRequest, HardwareArbiter, OWNERS, procPortHolders, byIdPath, backupCalibrationFiles } = require('./lelab-policy');

function backendJson(target, method, path, timeoutMs = 2000) {
  const endpoint = typeof target === 'number' ? { host: '127.0.0.1', port: target } : target;
  return new Promise((resolve) => {
    const req = http.request({ ...endpoint, method, path, timeout: timeoutMs, headers: method === 'POST' ? { 'content-type': 'application/json', 'content-length': 0 } : {} }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }); } catch { resolve({ status: res.statusCode, json: {} }); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); }); req.on('error', () => resolve(null)); req.end();
  });
}

const fileStamp = (file) => { try { const s = fs.statSync(file); return `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return null; } };

class RobotControlStation {
  constructor({ service, loadPair, edgeBusy = async () => null, arbiter = new HardwareArbiter(), portHolders = procPortHolders, call = backendJson, pollMs = 1000, guardMs = 500, log = () => {}, deviceDeps = {}, requireArming = true, armMs = 60000, now = () => Date.now(), staticDir = null, calibrationBackupDir = null, backupCalibration = backupCalibrationFiles, calibrationProfile = null, operatorValid = () => false, operatorStatus = () => null }) {
    this.operatorValid = operatorValid; this.operatorStatus = operatorStatus;
    this.calibrationBackupDir = calibrationBackupDir; this.backupCalibration = backupCalibration;
    this.calibrationProfile = calibrationProfile; this.pendingCalibration = null; this.lastCalibration = null;
    this.staticDir = staticDir;
    this.requireArming = requireArming; this.armMs = armMs; this.now = now; this.armedUntil = 0;
    this.deviceDeps = deviceDeps; this.guardMs = guardMs; this.guardTimer = null; this.alarms = [];
    this.service = service; this.loadPair = loadPair; this.edgeBusy = edgeBusy; this.arbiter = arbiter; this.portHolders = portHolders; this.call = call; this.pollMs = pollMs; this.log = log;
    this.gateway = null; this.pair = null; this.pairError = null; this.lastRefusal = null; this.timer = null; this.lastGate = null;
    service.onExit = () => { this._releaseLeLab(); this.log({ event: 'lelab_exited' }); };
  }

  status() {
    let pair = null;
    try { this.pair = this.pair || this.loadPair(); this.pairError = null; pair = { leaderSerial: this.pair.leader.usbSerial, followerSerial: this.pair.follower.usbSerial }; } catch (e) { this.pair = null; this.pairError = e.message; }
    const owner = this.arbiter.snapshot();
    return { integration: 'EMBEDDED_LOCAL_SERVICE', source: 'Hugging Face LeLab v0.1.0 (Apache-2.0, commit 9b5afae), unmodified', service: this.service.status(), alarms: this.alarms.slice(-5), gatewayReady: Boolean(this.gateway?.port),
      pair, pairError: this.pairError, armed: this.isArmed(), operator: this.operatorStatus(), armedUntil: this.armedUntil || null, hardware: owner, mode: owner.owner === OWNERS.NONE ? (this.service.state === 'RUNNING' ? 'IDLE (no motor owner)' : 'DISCONNECTED') : owner.owner,
      lastRefusal: this.lastRefusal, lastCalibration: this.lastCalibration, cameras: 'NOT CONNECTED unless a camera is listed by LeLab' };
  }

  /** Read-only facts for the forked UI (served at /__vista/state). Role -> USB serial -> current ttyACM is resolved through /dev/serial/by-id; nothing opens a port. */
  vistaState() {
    const st = this.status(); const realpath = this.deviceDeps.realpath || fs.realpathSync;
    const side = (s) => { if (!s) return null; let device = null; try { device = realpath(byIdPath(s.usbSerial, this.deviceDeps)); } catch { /* unplugged */ } return { serial: s.usbSerial, device, present: Boolean(device), acceptedConfigNames: s.acceptedConfigNames }; };
    return { armed: st.armed, armedUntil: st.armedUntil, mode: st.mode, hardware: st.hardware, deleteAllowed: false, lastRefusal: st.lastRefusal,
      leader: side(this.pair?.leader), follower: side(this.pair?.follower), pairError: st.pairError };
  }

  /** Throws when LeLab currently owns the arms; the Edge runtime calls this before connecting, arming or running a lesson. */
  assertEdgeMayUseHardware() {
    if (this.arbiter.owner === OWNERS.LELAB_TELEOP || this.arbiter.owner === OWNERS.LELAB_CALIBRATION) throw new Error(`Robot Control Station đang giữ robot (${this.arbiter.owner}). Dừng và ngắt kết nối trước khi chạy bài thực hành vật lý.`);
  }

  async start() {
    this.loadPair(); // refuse to start without an owner-written pair configuration
    if (!this.gateway) {
      this.gateway = new LeLabGateway({ backendTarget: () => (this.service.state === 'RUNNING' ? this.service.target() : null), onGate: (g, b) => this._gate(g, b), onSettled: (g, ok) => this._settled(g, ok), staticDir: this.staticDir, operatorValid: () => this.operatorValid(), vistaState: () => this.vistaState() });
      await this.gateway.listen();
    }
    try { await this.service.start(); } catch (error) { await this.gateway.close(); this.gateway = null; throw error; }
    this._startGuard();
    return { url: this.gateway.entryUrl(), origin: this.gateway.origin(), status: this.status() };
  }

  /**
   * Backstop for anything that reaches the backend WITHOUT passing the gateway (another process of this user using the socket/port, a bug):
   * LeLab teleoperation/calibration that is active but not leased — or that overlaps an Edge-held follower — is stopped at once and logged.
   * (Browsers and other users cannot reach the backend at all: it listens on an owner-only Unix socket where available.)
   */
  _startGuard() {
    if (this.guardTimer) return;
    this.guardTimer = setInterval(() => { this._guardOnce().catch(() => {}); }, this.guardMs);
    this.guardTimer.unref?.();
  }
  async _guardOnce() {
    const target = this.service.target();
    if (!target || this.service.state !== 'RUNNING') return;
    const [t, c] = await Promise.all([this.call(target, 'GET', '/teleoperation-status'), this.call(target, 'GET', '/calibration-status')]);
    const teleop = t?.json?.teleoperation_active === true, calibrating = c?.json?.calibration_active === true;
    const leased = (teleop ? this.arbiter.owner === OWNERS.LELAB_TELEOP : true) && (calibrating ? this.arbiter.owner === OWNERS.LELAB_CALIBRATION : true);
    const edge = (teleop || calibrating) ? await this.edgeBusy() : null;
    if ((teleop || calibrating) && !this.operatorValid()) {
      const alarm = { at: new Date().toISOString(), event: 'OPERATOR_AUTHORIZATION_LOST', teleop, calibrating };
      this.alarms.push(alarm); this.log(alarm); this.armedUntil = 0;
      if (teleop) await this.call(target, 'POST', '/stop-teleoperation');
      if (calibrating) await this.call(target, 'POST', '/stop-calibration');
      return;
    }
    if ((teleop || calibrating) && (!leased || edge)) {
      const alarm = { at: new Date().toISOString(), event: 'UNAUTHORIZED_BACKEND_ACTIVITY', teleop, calibrating, leased, edge };
      this.alarms.push(alarm); this.log(alarm);
      if (teleop) await this.call(target, 'POST', '/stop-teleoperation');
      if (calibrating) await this.call(target, 'POST', '/stop-calibration');
    }
  }
  entryUrl() { return this.gateway && this.service.state === 'RUNNING' ? this.gateway.entryUrl() : null; }
  origin() { return this.gateway?.origin() || null; }

  async stop() {
    if (this.guardTimer) { clearInterval(this.guardTimer); this.guardTimer = null; }
    await this._stopMotion();
    await this.service.stop();
    this.armedUntil = 0; this._releaseLeLab();
    if (this.gateway) { await this.gateway.close(); this.gateway = null; }
    return this.status();
  }
  /** Best effort: ask LeLab to stop teleoperation/calibration (LeLab then disables torque — the follower is no longer held). */
  async _stopMotion() {
    const port = this.service.target();
    if (!port || this.service.state !== 'RUNNING') return;
    if (this.arbiter.owner === OWNERS.LELAB_TELEOP) await this.call(port, 'POST', '/stop-teleoperation');
    if (this.arbiter.owner === OWNERS.LELAB_CALIBRATION) await this.call(port, 'POST', '/stop-calibration');
  }

  /**
   * Explicit operator permission for ONE motor-moving start. This LeLab build starts teleoperation as soon as its Teleoperation page
   * opens (no Start button), so merely navigating must never be enough. The permission expires after armMs and is consumed by the first grant.
   */
  armHardware() { if (!this.operatorValid()) throw new Error('operator_required'); this.armedUntil = this.now() + this.armMs; this.log({ event: 'operator_armed', ms: this.armMs }); return this.status(); }
  disarmHardware() { this.armedUntil = 0; return this.status(); }
  isArmed() { return this.operatorValid() && (!this.requireArming || this.now() < this.armedUntil); }

  async _gate(gate, body) {
    const refuse = (message) => { this.lastRefusal = { at: new Date().toISOString(), gate, reason: message }; this.log({ event: 'gate_refused', gate, reason: message }); throw new Error(message); };
    if (!this.operatorValid()) return refuse('operator_required');
    if (!this.isArmed()) return refuse('operator_arming_required');
    let pair;
    try { pair = this.pair || this.loadPair(); this.pair = pair; } catch (e) { return refuse(e.message); }
    if (gate === 'calibration' && this.arbiter.owner === OWNERS.LELAB_CALIBRATION) return refuse('calibration_already_active');
    const reason = await this.edgeBusy();
    if (reason) return refuse(`edge_runtime_busy:${reason}`);
    try {
      const facts = gate === 'teleoperation' ? validateTeleopRequest(body, pair, { ...this.deviceDeps, portHolders: this.portHolders }) : validateCalibrationRequest(body, pair, { ...this.deviceDeps, portHolders: this.portHolders });
      if (gate === 'calibration') {
        const side = body.device_type === 'teleop' ? pair.leader : pair.follower;
        const role = body.device_type === 'teleop' ? 'leader' : 'follower';
        const profile = this.calibrationProfile;
        facts.backup = this.backupCalibration({ role, side, newConfig: facts.newConfig, backupRoot: this.calibrationBackupDir, extraFiles: profile ? profile.files() : [] });
        const file = path.join(side.calibrationDir, facts.newConfig);
        this.pendingCalibration = { role, name: facts.newConfig, file, before: fileStamp(file), backupDir: facts.backup?.dir || null };
        this.lastCalibration = null;
      }
      this.arbiter.acquire(gate === 'teleoperation' ? OWNERS.LELAB_TELEOP : OWNERS.LELAB_CALIBRATION, gate);
      this.armedUntil = 0; // one-shot
      this.lastGate = { gate, at: new Date().toISOString(), facts };
      this.log({ event: 'gate_granted', gate, facts });
      this._startMonitor();
    } catch (e) { return refuse(e.message); }
  }
  _settled(gate, ok) { if (!ok) { if (gate === 'calibration') this.pendingCalibration = null; this._releaseLeLab(); } }

  /** LeLab writes the file only when a calibration succeeds (a cancel also reports "completed"), so a changed file is the proof of success. */
  _finishCalibration(error = null) {
    const pending = this.pendingCalibration;
    if (!pending) return;
    this.pendingCalibration = null;
    const result = { at: new Date().toISOString(), role: pending.role, name: pending.name, backupDir: pending.backupDir };
    const after = fileStamp(pending.file);
    if (!after || after === pending.before) Object.assign(result, { ok: false, reason: error || 'calibration_not_saved' });
    else {
      try { Object.assign(result, { ok: true }, this.calibrationProfile ? this.calibrationProfile.pin(pending) : {}); this.pair = null; }
      catch (e) { Object.assign(result, { ok: false, reason: `profile_update_failed:${e.message}` }); }
    }
    this.lastCalibration = result;
    this.log({ event: result.ok ? 'calibration_saved' : 'calibration_failed', ...result });
  }
  _releaseLeLab(error = null) { if (this.arbiter.owner === OWNERS.LELAB_CALIBRATION) this._finishCalibration(error); if (this.arbiter.owner === OWNERS.LELAB_TELEOP || this.arbiter.owner === OWNERS.LELAB_CALIBRATION) this.armedUntil = 0; /* a session that ends revokes any permission */ this.arbiter.release(OWNERS.LELAB_TELEOP); this.arbiter.release(OWNERS.LELAB_CALIBRATION); if (this.timer) { clearInterval(this.timer); this.timer = null; } }
  _startMonitor() {
    if (this.timer) return;
    let grace = 3; // the start request may still be in flight; give LeLab a few polls to report "active"
    this.timer = setInterval(async () => {
      const port = this.service.target();
      if (!port || this.service.state !== 'RUNNING') return this._releaseLeLab();
      const owner = this.arbiter.owner;
      const path = owner === OWNERS.LELAB_TELEOP ? '/teleoperation-status' : owner === OWNERS.LELAB_CALIBRATION ? '/calibration-status' : null;
      if (!path) return this._releaseLeLab();
      const r = await this.call(port, 'GET', path);
      const active = owner === OWNERS.LELAB_TELEOP ? r?.json?.teleoperation_active : r?.json?.calibration_active;
      if (r && active === false) { if (grace > 0) { grace -= 1; return; } this._releaseLeLab(r.json.error || null); this.log({ event: 'lease_released', owner }); }
      else if (active === true) grace = 0;
    }, this.pollMs);
    this.timer.unref?.();
  }
}

module.exports = { RobotControlStation, backendJson };
