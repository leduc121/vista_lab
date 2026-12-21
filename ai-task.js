'use strict';
/**
 * "AI Task" (Operator screen AI Models / VLA): prompt + camera -> previewed trajectory -> Operator Start -> the station's follower.
 * Planning runs vla/ai_worker.py (no robot access). Anything that touches the robot runs vla/ai_execute.py in the station agent's own Python, on its limits, motor
 * lock, STOP and telemetry, under the same hardware arbiter as approved programs and teleoperation. The renderer never supplies a trajectory: Start takes the id of
 * the plan this process computed and checked.
 */
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OWNERS } = require('./lelab-policy');
const { telemetrySample } = require('./program-execution');

const PLAN_VALID_MS = 5 * 60_000;
const POSE_VALID_MS = 2 * 60_000;
const TIMEOUT_MS = { offsets: 30_000, 'offsets-save': 30_000, status: 60_000, plan: 10 * 60_000, calibrate: 60_000, verify: 60_000, detect: 60_000, fold: 120_000, pose: 30_000, check: 60_000, detectFrame: 15_000 };
const IDLE_DETECT_MS = 15_000;
const MAX_DETECT_IMAGE = 2_000_000;
const METHODS = ['hybrid', 'act', 'smolvla'];
const fail = (code, message) => new Error(`ai:${code}:${message}`);
const shortText = (value, max) => (typeof value === 'string' && value.length <= max ? value : '');

/** Measured heights of the real object and tray (metres above the table). Anything else, or a value outside a plausible range, is dropped: the planner keeps its default. */
const HALOGEN_PROMPT = /halogen|bóng đèn|bulb/i;
const POSE_SERVER_IDLE_MS = 90_000;
const ROLLOUT_MAX_S = 120;            // the station's own limit for one run (2400 waypoints at 20 Hz)
const ROLLOUT_LOAD_MS = 5 * 60_000;   // loading the checkpoint, once
const ROLLOUT_FRAMES_MS = 10_000;     // one fresh camera frame per slot
const ROLLOUT_STEP_MS = 30_000;       // one observation -> one block of actions
const ARM_ORDER = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const MAX_CALIBRATION_POINTS = 5, MIN_POINT_GAP_PX = 20, MIN_POINT_MOVE_DEG = 1.5;
const HEIGHT_LIMITS = { graspHeight: [0.001, 0.3], placeHeight: [0.001, 0.3], rimDiameter: [0.02, 0.08], objectTop: [0.01, 0.2], topClearance: [0.01, 0.1], holeMin: [0.01, 0.1], holeHeight: [0.001, 0.2], cameraHeight: [0.2, 1.5] };   // metres above the table: only 'a positive number the arm can reach'
function cleanSettings(value) {
  const out = {};
  for (const [key, [min, max]] of Object.entries(HEIGHT_LIMITS)) {
    const n = Number(value?.[key]);
    if (value && value[key] !== null && value[key] !== '' && Number.isFinite(n) && n >= min && n <= max) out[key] = Math.round(n * 10000) / 10000;
  }
  if (value?.rimGrasp === true) out.rimGrasp = true;   // grasp the bulb by its rim; refused by the planner unless the rim is verified
  if (value?.wallOffset === true) out.wallOffset = true;
  if (value?.recheck === true) out.recheck = true;
  if (value?.preset === true) out.preset = true;   // heights are the simulation preset, not measured: the plan can be played on the Twin but not run on the robot
  return out;
}

class AiTask {
  constructor({ python, dir, workDir, station, arbiter, log = () => {}, env = process.env, spawn = childProcess.spawn, exists = fs.existsSync, now = Date.now, frames = null }) {
    Object.assign(this, { python, dir, workDir, station, arbiter, log, env, spawn, exists, now, frames });     // frames(seq): the live camera frames of the panel, asked for once per block of actions
    this.detector = null; this.detecting = null; this.detectIdle = null;
    this.planner = null; this.runner = null; this.pose = null; this.plan = null; this.points = []; this.poseServer = null; this.sample = null; this.last = null; this.stopping = false;
  }

  /** One child, JSON lines in and out. `input` is written to stdin and closed. */
  _childEnv() {
    const keep = ['PATH', 'HOME', 'LANG', 'HF_HOME', 'CUDA_VISIBLE_DEVICES', 'VISTA_VLA_HOME', 'VISTA_YOLO_WEIGHTS'];
    return { ...Object.fromEntries(keep.filter((k) => this.env[k] !== undefined).map((k) => [k, this.env[k]])), PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' };
  }

  /** A warm, read-only pose reader for calibration: LeRobot is imported once instead of at every click. Ends when idle, on save, and when a run starts. */
  _warmRead(station) {
    return new Promise((resolve, reject) => {
      let server = this.poseServer;
      if (!server || server.dead) server = this._startPoseServer(station);
      clearTimeout(server.idle);
      const timer = setTimeout(() => { server.pending = null; this._stopPoseServer(); reject(fail('TIMEOUT', 'Quá thời gian chờ đọc tư thế.')); }, TIMEOUT_MS.pose);
      const settle = (fn) => (value) => { clearTimeout(timer); server.idle = setTimeout(() => this._stopPoseServer(), POSE_SERVER_IDLE_MS); server.idle.unref?.(); fn(value); };
      server.pending = { resolve: settle(resolve), reject: settle(reject) };
      const send = () => { try { server.child.stdin.write('READ\n'); } catch (error) { server.pending = null; clearTimeout(timer); reject(fail('WORKER_FAILED', error.message)); } };
      if (server.ready) send(); else server.onReady = send;
    });
  }

  _startPoseServer(station) {
    const child = this.spawn(station.python, this._execArgs('pose-server', station), { env: this._childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const server = { child, ready: false, dead: false, pending: null, idle: null, onReady: null };
    let buffer = '';
    child.stderr?.on('data', () => {});
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (message.type === 'ready') { server.ready = true; server.onReady?.(); }
        else if (message.type === 'result') { const p = server.pending; server.pending = null; p?.resolve({ pose: message.pose }); }
        else if (message.type === 'error') { const p = server.pending; server.pending = null; p?.reject(fail(message.code || 'POSE_FAILED', message.message || 'Không đọc được tư thế.')); }
      }
    });
    child.on('close', () => { server.dead = true; if (this.poseServer === server) this.poseServer = null; const p = server.pending; server.pending = null; p?.reject(fail('WORKER_FAILED', 'Bộ đọc tư thế đã dừng.')); });
    this.poseServer = server;
    return server;
  }

  _stopPoseServer() {
    const server = this.poseServer;
    if (!server) return;
    this.poseServer = null; clearTimeout(server.idle);
    try { server.child.stdin.write('QUIT\n'); } catch { /* already gone */ }
    const kill = setTimeout(() => { try { server.child.kill('SIGTERM'); } catch { /* gone */ } }, 1000); kill.unref?.();
  }

  _call(python, args, { input = null, timeout, onProgress = () => {}, track = false }) {
    return new Promise((resolve, reject) => {
      const child = this.spawn(python, args, { env: this._childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
      if (track) this.planner = child;
      let buffer = '', stderr = '', outcome = null, ended = false;
      const timer = setTimeout(() => { outcome = { type: 'error', code: 'TIMEOUT', message: 'Quá thời gian chờ.' }; child.kill('SIGKILL'); }, timeout);
      const finish = (code) => {
        if (ended) return;
        ended = true; clearTimeout(timer);
        if (this.planner === child) this.planner = null;
        if (child.aiCancelled) outcome = { type: 'error', code: 'CANCELLED', message: 'Đã hủy.' };
        if (outcome?.type === 'result') { const { type: _type, ...data } = outcome; return resolve(data); }
        const error = outcome || { code: 'WORKER_FAILED', message: stderr.split('\n').filter(Boolean).pop()?.slice(0, 200) || `Tiến trình dừng với mã ${code}.` };
        return reject(fail(error.code, error.message));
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
      child.stdin.on?.('error', () => {});
      child.once('error', () => finish(null));
      child.once('close', finish);
      if (input !== null) child.stdin.end(JSON.stringify(input));
    });
  }

  _worker(command, input, onProgress) {
    if (!this.exists(this.python)) return Promise.reject(new Error('vla_runtime_missing'));
    return this._call(this.python, [path.join(this.dir, 'ai_worker.py'), command], { input, timeout: TIMEOUT_MS[command], onProgress, track: command !== 'status' });
  }

  /** The station agent the approved programs already use (userData/execution.json), or null on a machine that has no commissioned robot. */
  _station() {
    const s = this.station();
    return s && [s.python, s.agentDir, s.commissioning].every((p) => typeof p === 'string' && p && this.exists(p)) ? s : null;
  }

  _execArgs(mode, station, extra = []) {
    return [path.join(this.dir, 'ai_execute.py'), mode, '--agent-dir', station.agentDir, '--commissioning', station.commissioning,
      ...(station.modelDir ? ['--model-dir', station.modelDir] : []), ...extra];
  }

  /** After a run: is the bulb in the hole that was chosen? One fresh camera frame, read-only, no robot. */
  async verifyPlacement(request) {
    if (!this.lastPlace) throw fail('NO_PLACE', 'Chưa có điểm đặt từ lượt lập kế hoạch gần nhất.');
    const image = typeof request?.image === 'string' && request.image.startsWith('data:image/') && request.image.length <= MAX_DETECT_IMAGE ? request.image : null;
    if (!image) throw fail('BAD_IMAGE', 'Ảnh kiểm tra không hợp lệ.');
    return this._worker('verify', { image, place: this.lastPlace });
  }

  /** The halogen pick's grasp offsets (grasp-offsets.json, this robot's own): read, and save. The next Preview/Run reads the file again, so a change applies at once. */
  graspOffsets() { return this._worker('offsets', {}); }

  saveGraspOffsets(offsets) {
    if (!offsets || typeof offsets !== 'object' || Array.isArray(offsets)) throw fail('BAD_REQUEST', 'Offset gắp không hợp lệ.');
    return this._worker('offsets-save', { offsets });
  }

  async status() {
    const station = Boolean(this._station());
    const robot = { commissioned: station, pose: this.pose && this.now() - this.pose.at <= POSE_VALID_MS ? this.pose.values : null, calibrationPoints: this.points.length };
    if (!this.exists(this.python)) return { runtime: { ready: false, missing: 'python' }, models: [], samples: [], tasks: {}, calibration: null, robot };
    return { ...(await this._worker('status', null)), robot };
  }

  _idle() {
    if (this.runner) throw fail('RUNNING', 'Robot đang chạy tác vụ AI.');
    if (this.planner) throw fail('BUSY', 'Đang có một tác vụ AI chạy. Chờ xong hoặc bấm Hủy.');
  }

  /** Read the joints with torque off (the operator may then move the arm by hand). */
  async readPose({ warm = false } = {}) {
    this._idle();
    const station = this._station();
    if (!station) throw fail('NOT_COMMISSIONED', 'Máy này chưa thiết lập robot (Robot Setup).');
    this.arbiter.acquire(OWNERS.AI_TASK, 'read pose');
    try {
      const { pose } = warm ? await this._warmRead(station) : await this._call(station.python, this._execArgs('pose', station), { input: {}, timeout: TIMEOUT_MS.pose });
      const values = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'].map((name) => pose?.[name]);
      if (!values.every(Number.isFinite)) throw fail('BAD_POSE', 'Không đọc được đủ 6 khớp.');
      this.pose = { values, at: this.now() };
      return { pose: values };
    } finally { this.arbiter.release(OWNERS.AI_TASK); }
  }

  /**
   * One camera calibration point: the pixel the operator clicked + where the arm is now (gripper tip touching that spot).
   * One request at a time (a second click while one is being read is refused, never queued). The joints are read fresh from the robot every time.
   */
  async addCalibrationPoint(pixel, index = null) {
    if (!Array.isArray(pixel) || pixel.length !== 2 || !pixel.every(Number.isFinite)) throw fail('BAD_POINT', 'Bấm vào đúng đầu gắp trên ảnh.');
    const replacing = Number.isInteger(index);
    if (replacing && !(index >= 0 && index < this.points.length)) throw fail('BAD_POINT', 'Điểm cần ghi lại không tồn tại.');
    if (this.pointBusy) throw fail('POINT_BUSY', 'Đang ghi điểm trước, chờ xong rồi bấm tiếp.');
    if (!replacing && this.points.length >= MAX_CALIBRATION_POINTS) throw fail('BAD_POINT', 'Đã đủ điểm.');
    if (this.points.some((p, i) => i !== index && Math.hypot(p.pixel[0] - pixel[0], p.pixel[1] - pixel[1]) < MIN_POINT_GAP_PX)) throw fail('DUPLICATE_POINT', 'Điểm này trùng một điểm đã ghi (cùng vị trí trên ảnh).');
    this.pointBusy = true;
    const started = this.now();
    try {
      await this.warming;                  // a read that is already on its way finishes first: the reader answers one question at a time
      const { pose } = await this.readPose({ warm: true });
      const joints = pose.slice(0, 5), previous = replacing ? null : this.points.at(-1);
      if (previous && Math.max(...joints.map((v, i) => Math.abs(v - previous.joints[i]))) < MIN_POINT_MOVE_DEG) throw fail('DUPLICATE_POINT', 'Robot chưa di chuyển so với điểm trước: chạm một điểm khác trên bàn.');
      if (replacing) this.points[index] = { pixel, joints }; else this.points.push({ pixel, joints });
      return { points: this.points.length, pose, ms: this.now() - started };
    } finally { this.pointBusy = false; }
  }

  /** Start the warm reader and do its slow first read now, while the Operator is still moving the arm to the first point. Best effort. */
  warmPoseReader() { if (!this._station() || this.runner || this.planner) return; this.warming = this.readPose({ warm: true }).catch(() => {}).finally(() => { this.warming = null; }); }

  undoCalibrationPoint() { if (this.pointBusy) throw fail('POINT_BUSY', 'Đang ghi điểm, chờ xong.'); this.points.pop(); return { points: this.points.length }; }

  resetCalibrationPoints() { if (this.pointBusy) throw fail('POINT_BUSY', 'Đang ghi điểm, chờ xong.'); this.points = []; return { points: 0 }; }

  async saveCalibration({ imageSize, trayPixel } = {}) {
    this._idle();
    if (this.pointBusy) throw fail('POINT_BUSY', 'Đang ghi điểm, chờ xong.');
    if (this.points.length < 4) throw fail('BAD_POINT', 'Cần ít nhất 4 điểm.');
    const fitted = this.points.length >= 5 ? this.points.slice(0, -1) : this.points;       // the 5th, when present, is the independent check
    const result = await this._worker('calibrate', { points: fitted, check: this.points.length >= 5 ? this.points.at(-1) : null, imageSize, trayPixel: Array.isArray(trayPixel) ? trayPixel : null });
    this._stopPoseServer();
    this.plan = null;       // the points stay: one of them can be re-recorded and the calibration saved again
    return result;
  }

  async makePlan(request = {}, onProgress = () => {}) {
    this._idle();
    const method = METHODS.includes(request.method) ? request.method : null;
    if (!method) throw fail('BAD_REQUEST', 'Chọn phương án điều khiển.');
    const prompt = shortText(request.prompt, 300);
    if (!prompt.trim()) throw fail('BAD_PROMPT', 'Nhập prompt từ 1 đến 300 ký tự.');
    const input = { method, prompt, model: shortText(request.model, 200) || null, detector: request.detector === 'yolo' ? 'yolo' : 'color', repeats: 1 };
    const settings = cleanSettings(request.settings);
    if (Object.keys(settings).length) input.settings = settings;
    if (request.sample) input.sample = shortText(request.sample, 16);
    else {
      input.images = Object.fromEntries(Object.entries(request.images || {}).filter(([slot]) => /^[a-z]{1,12}$/.test(slot)).slice(0, 3));
      input.imageSource = request.imageSource === 'camera' ? 'camera' : 'file';
      if (this.pose && this.now() - this.pose.at <= POSE_VALID_MS) { input.state = this.pose.values; input.stateSource = 'robot'; }
    }
    this.plan = null; this.lastPlace = null;
    const planStation = this._station();
    if (planStation) input.commissioning = planStation.commissioning;     // the planner reads the arm's verified joint range from the pinned calibration
    let foldBlocker = null;
    if (planStation && input.state) {
      // from a folded pose the gripper can sweep through the shoulder: the station's own MuJoCo check finds the way out (and, flown backwards, the way home)
      try {
        const fold = await this._call(planStation.python, this._execArgs('fold-path', planStation, ['--state', JSON.stringify(input.state.slice(0, 5))]), { input: {}, timeout: TIMEOUT_MS.fold, track: true });
        if (Array.isArray(fold?.path) && Array.isArray(fold?.qUp)) input.fold = { path: fold.path, qUp: fold.qUp };
      } catch (error) { foldBlocker = error.message.split(':').slice(2).join(':') || error.message; }
    }
    const result = await this._worker('plan', input, onProgress);
    this.lastPlace = result.place || null;        // where the bulb was meant to go (hole mask or the T point): the evidence check after the run needs it
    const planId = crypto.randomUUID();
    const blockers = [...(result.physicalBlockers || [])];
    if (foldBlocker) blockers.push(`Đường mở tay máy khỏi tư thế hiện tại: ${foldBlocker}`);
    let stationCheck = null;
    const station = this._station();
    if (result.trajectory && station) {
      fs.mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
      const file = path.join(this.workDir, 'trajectory.json');
      fs.writeFileSync(file, JSON.stringify({ waypoints: result.trajectory, ...(input.settings?.recheck && result.pick?.centerPixel ? { recheck: true } : {}), tableZ: result.tableZ ?? null, tablePlane: Array.isArray(result.tablePlane) && result.tablePlane.length === 3 && result.tablePlane.every(Number.isFinite) ? result.tablePlane : null }), { mode: 0o600 });
      try {
        stationCheck = await this._call(station.python, this._execArgs('check', station, ['--trajectory', file]), { input: {}, timeout: TIMEOUT_MS.check, track: true });
      } catch (error) { stationCheck = { ok: false, reason: error.message }; blockers.push(`Kiểm tra giới hạn robot không đạt: ${error.message.split(':').slice(2).join(':') || error.message}`); }
    }
    // the grasp/drop heights are measured numbers of THIS robot: typed in the panel, or saved in grasp-offsets.json (the pick then reports it); only the simulation preset is not enough
    const fromFile = result.pick?.fileHeights || {};
    const typed = (key) => !input.settings?.preset && Boolean(input.settings?.[key]);
    if (!request.sample && HALOGEN_PROMPT.test(prompt) && !((fromFile.grasp || typed('graspHeight')) && (fromFile.place || typed('placeHeight')))) blockers.push('Chiều cao kẹp/thả chưa nhập: kế hoạch chỉ để mô phỏng. Nhập số đo thật rồi Preview lại để chạy robot.');
    if (!station) blockers.push('Máy này chưa thiết lập robot.');
    if (!result.trajectory) blockers.push('Không có quỹ đạo để chạy.');
    this.plan = result.trajectory ? { id: planId, at: this.now(), blockers, method, prompt, model: result.model?.repo || null, file: stationCheck?.ok ? path.join(this.workDir, 'trajectory.json') : null, robotId: stationCheck?.robotId || null,
      tableZ: result.tableZ ?? null, tablePlane: Array.isArray(result.tablePlane) && result.tablePlane.length === 3 && result.tablePlane.every(Number.isFinite) ? result.tablePlane : null } : null;
    this.log({ event: 'ai_plan', method, model: result.model?.repo || null, refusal: result.refusal?.code || null, pick: result.pick || null, waypoints: result.trajectory?.length || 0, physicalReady: Boolean(this.plan && !blockers.length) });
    if (this.plan && result.pick?.centerPixel) this.plan.recheck = { expected: result.pick.centerPixel, bbox: result.pick.bbox };
    return { ...result, planId: this.plan ? planId : null, stationCheck, physicalBlockers: blockers };
  }

  /** Physical run of the last plan. `supported`: the Operator confirmed the arm is supported (same meaning as for an approved program). */
  start(planId, { supported = false, allows = () => true, durationS = null } = {}) {
    this._idle();
    this._stopPoseServer();
    const plan = this.plan, station = this._station();
    if (!plan || plan.id !== planId) throw fail('PLAN_STALE', 'Lập kế hoạch lại trước khi Start.');
    if (this.now() - plan.at > PLAN_VALID_MS || !this.pose || this.now() - this.pose.at > PLAN_VALID_MS) throw fail('PLAN_EXPIRED', 'Kế hoạch đã quá 5 phút: đọc tư thế và lập lại.');
    if (plan.blockers.length || !plan.file || !station) throw fail('NOT_READY', plan.blockers.join(' ') || 'Chưa đủ điều kiện chạy robot thật.');
    if (!allows(plan.robotId)) throw fail('RESOURCE_NOT_BOUND', 'Robot của trạm không khớp Resource đã gắn.');
    if (plan.method !== 'hybrid') {        // ACT / SmolVLA run closed-loop: one chunk is never the whole task
      const seconds = Number(durationS);
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > ROLLOUT_MAX_S) throw fail('BAD_DURATION', `Nhập thời gian chạy tối đa trong (0, ${ROLLOUT_MAX_S}] giây.`);
      if (typeof this.frames !== 'function') throw fail('NO_CAMERA_FEED', 'Màn hình AI chưa cung cấp được ảnh camera trực tiếp.');
      return this._startRollout(plan, station, seconds);
    }
    this.arbiter.acquire(OWNERS.AI_TASK, 'AI task');
    this.plan = null; this.pose = null;       // one plan, one run; the arm will have moved
    this.sample = null; this.stopping = false;
    const startedAt = this.now();
    this.last = { state: 'RUNNING', prompt: plan.prompt, method: plan.method, startedAt };
    let result = null, buffer = '', ended = false;
    const finish = (code) => {
      if (ended) return;
      ended = true;
      this.runner = null; this.stopping = false;
      this.arbiter.release(OWNERS.AI_TASK);
      this.last = { ...this.last, state: result?.state || 'FAILED', code: result ? result.code || null : `PROCESS_EXIT_${code}`, commands: result?.commands ?? null, detail: result?.detail || null, durationMs: this.now() - startedAt };
      this.log({ event: 'ai_run_finished', ...this.last });
    };
    try {
      this.runner = this.spawn(station.python, this._execArgs('run', station, ['--trajectory', plan.file, '--confirm-physical']), { env: { PATH: this.env.PATH, HOME: this.env.HOME, LANG: this.env.LANG || 'C.UTF-8', PYTHONUNBUFFERED: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) { finish('spawn'); throw error; }
    this.runner.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === 'telemetry') this.sample = telemetrySample(m, this.now()) || this.sample;
        else if (m.type === 'recheck') void this._recheck(plan.recheck);
        else if (m.type === 'result') result = m;
        else if (m.type === 'error') result = { state: 'FAILED', code: m.code, detail: m.message };
      }
    });
    this.runner.stderr.on('data', () => {});
    this.runner.stdin.on?.('error', () => {});
    this.runner.once('error', () => finish('error'));
    this.runner.once('close', finish);
    this.log({ event: 'ai_run_started', method: plan.method });
    return this.runStatus();
  }

  /** The runner waits at the pre-grasp: one fresh Head frame, the detector, then GO or ABORT. Anything that goes wrong is ABORT. */
  async _recheck(target) {
    const runner = this.runner;
    let verdict = { ok: false, reason: 'Không kiểm tra lại được.' };
    try {
      let timer;
      const got = await Promise.race([this.frames(Date.now()), new Promise((_, reject) => { timer = setTimeout(() => reject(fail('NO_CAMERA_FRAMES', 'Không lấy được ảnh camera mới.')), ROLLOUT_FRAMES_MS); })]);
      clearTimeout(timer);
      const images = got && got.images ? got.images : got;
      verdict = await this._worker('recheck', { image: images?.top, ...target });
    } catch (error) { verdict = { ok: false, reason: error.message }; }
    this.log({ event: 'ai_pregrasp_recheck', ok: verdict.ok === true, reason: verdict.reason || null, deltaMm: verdict.deltaMm || null, confidence: verdict.confidence ?? null });
    try { runner?.stdin.write(verdict.ok === true ? 'GO\n' : 'ABORT\n'); } catch { /* the runner ended: its close handler finishes */ }
  }

  /**
   * Closed-loop rollout of a learned policy (LeRobot's rollout, not a single replayed chunk). Two children: the policy server (checkpoint loaded once, VLA environment, no robot)
   * and the runner (station agent, the robot). The runner says "I need actions" with the arm's measured pose; the panel supplies fresh camera frames; the policy answers one block;
   * the runner checks it like a plan and runs it, then asks again. Ends at the time budget, STOP, or any refusal; the arm is never sent home between blocks.
   */
  /** A model's own start pose from `<VISTA_VLA_HOME>/initial-poses.json` ({ "owner/name": [pan, lift, elbow, wristFlex, wristRoll, gripper] }, degrees in THIS robot's convention). Anything malformed is ignored. */
  _initialPose(repo) {
    try {
      const home = this.env.VISTA_VLA_HOME || path.join(os.homedir(), '.local/share/vista-vla');
      const pose = JSON.parse(fs.readFileSync(path.join(home, 'initial-poses.json'), 'utf8'))[repo];
      return Array.isArray(pose) && pose.length === 6 && pose.every((v) => Number.isFinite(v) && Math.abs(v) <= 200) ? pose : null;
    } catch { return null; }
  }

  _startRollout(plan, station, durationS) {
    this.arbiter.acquire(OWNERS.AI_TASK, 'AI task');
    this.plan = null; this.pose = null; this.sample = null; this.stopping = false;
    const startedAt = this.now();
    const rollout = { chunks: 0, inferenceSeconds: 0, lastInferenceSeconds: null, timeStretch: null, fps: null, fpsSource: null, block: null, durationS, stage: 'loading' };
    this.last = { state: 'RUNNING', prompt: plan.prompt, method: plan.method, startedAt, rollout };
    let result = null, ended = false, policy = null, runner = null, aborted = null;
    const chunkLog = [], traceFile = path.join(this.workDir, 'rollout-runner-trace.json');
    const finish = (code) => {
      if (ended) return;
      ended = true;
      this.runner = null; this.stopping = false; this.rolloutPolicy = null;
      try { policy?.stdin.write(`${JSON.stringify({ op: 'close' })}\n`); } catch { /* gone */ }
      const kill = setTimeout(() => { try { policy?.kill('SIGTERM'); } catch { /* gone */ } }, 1500); kill.unref?.();
      this.arbiter.release(OWNERS.AI_TASK);
      const state = result?.state || 'FAILED';
      this.last = { ...this.last, state, code: result ? result.code || null : (aborted?.code || `PROCESS_EXIT_${code}`), commands: result?.commands ?? null, detail: result?.detail || aborted?.message || null,
        durationMs: this.now() - startedAt, rollout: { ...rollout, stage: 'ended', endReason: result?.endReason || aborted?.code || null, steps: result?.steps ?? null, waitSeconds: result?.waitSeconds ?? null,
          taskCompletion: 'UNVERIFIED' } };      // the end of the budget is not the end of the task: only the camera check after the run says anything about the task
      try {      // the evidence of this run, whatever its end: what the model asked for, what the robot did (read with the runner's own trace)
        let runnerTrace = null;
        try { runnerTrace = JSON.parse(fs.readFileSync(traceFile, 'utf8')); fs.rmSync(traceFile, { force: true }); } catch { /* the runner never wrote one */ }
        fs.writeFileSync(path.join(this.workDir, 'last-rollout-trace.json'), JSON.stringify({ at: new Date(startedAt).toISOString(), model: plan.model, prompt: plan.prompt, durationS, state, code: this.last.code, rollout: this.last.rollout,
          chunks: chunkLog, joins: runnerTrace?.outcome?.joins ?? null, trace: runnerTrace?.trace ?? null }));
      } catch { /* the evidence is a help, never a reason to fail the stop */ }
      this.log({ event: 'ai_run_finished', ...this.last });
    };
    // the policy server: JSON lines, replies matched by seq
    const waiting = new Map();
    let ready = null, loadFailed = null;
    try {
      policy = this.spawn(this.python, [path.join(this.dir, 'ai_worker.py'), 'rollout-server'], { env: this._childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) { finish('spawn'); throw error; }
    this.rolloutPolicy = policy;
    let pbuf = '';
    policy.stdout.on('data', (chunk) => {
      pbuf += chunk.toString('utf8');
      for (let i = pbuf.indexOf('\n'); i >= 0; i = pbuf.indexOf('\n')) {
        const line = pbuf.slice(0, i); pbuf = pbuf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === 'ready') ready?.resolve(m);
        else if (m.type === 'chunk' || (m.type === 'error' && m.seq !== undefined)) waiting.get(m.seq)?.(m);
        else if (m.type === 'error') { loadFailed = m; ready?.reject(fail(m.code || 'POLICY_FAILED', m.message || 'Không nạp được model.')); }
      }
    });
    policy.stderr.on('data', () => {});
    policy.stdin.on?.('error', () => {});
    policy.once('close', () => { ready?.reject(fail('POLICY_STOPPED', 'Tiến trình model đã dừng.')); for (const resolve of waiting.values()) resolve({ type: 'error', code: 'POLICY_STOPPED', message: 'Tiến trình model đã dừng.' }); });
    const readyPromise = new Promise((resolve, reject) => { ready = { resolve, reject }; });
    readyPromise.catch(() => {});
    const loadTimer = setTimeout(() => ready?.reject(fail('TIMEOUT', 'Quá thời gian nạp model.')), ROLLOUT_LOAD_MS);
    policy.stdin.write(`${JSON.stringify({ op: 'open', model: plan.model, prompt: plan.prompt, device: 'auto', commissioning: station.commissioning })}\n`);

    const send = (message) => { try { runner.stdin.write(`${JSON.stringify(message)}\n`); } catch { /* the runner ended: its close handler finishes */ } };
    const answer = async (need) => {
      const seq = need.seq;
      try {
        const got = await Promise.race([this.frames(seq), new Promise((_, reject) => setTimeout(() => reject(fail('NO_CAMERA_FRAMES', 'Không lấy được ảnh camera mới: giữ màn hình AI mở trong lúc robot chạy.')), ROLLOUT_FRAMES_MS))]);
        const frames = got && got.images ? got.images : got, frameMeta = got && got.meta ? got.meta : {};
        const state = ARM_ORDER.map((joint) => need.pose?.[`${joint}.pos`]);
        const reply = await new Promise((resolve) => {
          const timer = setTimeout(() => { waiting.delete(seq); resolve({ type: 'error', code: 'POLICY_TIMEOUT', message: 'Model không trả lời kịp.' }); }, ROLLOUT_STEP_MS);
          waiting.set(seq, (m) => { clearTimeout(timer); waiting.delete(seq); resolve(m); });
          policy.stdin.write(`${JSON.stringify({ op: 'step', seq, images: frames, frames: frameMeta, state })}\n`);
        });
        if (reply.type === 'chunk') {
          chunkLog.push({ seq, atS: need.elapsed, state, frames: reply.frames ?? frameMeta, stateZ: reply.stateZ, inferenceSeconds: reply.inferenceSeconds, timeStretch: reply.info?.timeStretch ?? null, first: reply.raw?.[0], last: reply.raw?.at(-1),
            gripperMin: reply.raw ? Math.min(...reply.raw.map((r) => r[5])) : null, gripperMax: reply.raw ? Math.max(...reply.raw.map((r) => r[5])) : null, raw: reply.raw });
          rollout.cameras = reply.frames ?? frameMeta; rollout.stateZ = reply.stateZ ?? null;
          rollout.chunks += 1; rollout.inferenceSeconds = Math.round((rollout.inferenceSeconds + reply.inferenceSeconds) * 1000) / 1000; rollout.lastInferenceSeconds = reply.inferenceSeconds; rollout.timeStretch = reply.info?.timeStretch ?? null;
          send({ op: 'actions', seq, trajectory: reply.trajectory });
        } else { aborted = { code: reply.code, message: reply.message }; send({ op: 'error', code: reply.code, message: reply.message }); }
      } catch (error) { aborted = { code: error.code || 'POLICY_FAILED', message: error.message }; send({ op: 'error', code: aborted.code, message: aborted.message }); }
    };
    readyPromise.then((info) => {
      clearTimeout(loadTimer);
      Object.assign(rollout, { fps: info.fps, fpsSource: info.fpsSource, block: info.block, stage: 'running', device: info.device, loadSeconds: info.loadSeconds, jointOrder: info.jointOrder, temporalEnsemble: info.temporalEnsemble });
      if (this.stopping) { result = { state: 'STOPPED', code: 'STOP_REQUESTED', endReason: 'STOP', commands: 0 }; return finish('stopped-while-loading'); }
      const extra = ['--confirm-physical', '--trace-file', traceFile, '--duration', String(durationS), '--inference-timeout', String(ROLLOUT_STEP_MS / 1000 + ROLLOUT_FRAMES_MS / 1000)];
      if (plan.tableZ !== null && plan.tableZ !== undefined) extra.push('--table-z', String(plan.tableZ));
      if (plan.tablePlane) extra.push('--table-plane', JSON.stringify(plan.tablePlane));
      const initial = this._initialPose(plan.model);
      if (initial) { extra.push('--initial-pose', JSON.stringify(initial)); rollout.initialPose = initial; }
      runner = this.spawn(station.python, this._execArgs('rollout', station, extra), { env: { PATH: this.env.PATH, HOME: this.env.HOME, LANG: this.env.LANG || 'C.UTF-8', PYTHONUNBUFFERED: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      this.runner = runner;
      let buffer = '';
      runner.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
          const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
          let m; try { m = JSON.parse(line); } catch { continue; }
          if (m.type === 'telemetry') this.sample = telemetrySample(m, this.now()) || this.sample;
          else if (m.type === 'need') void answer(m);
          else if (m.type === 'result') result = m;
          else if (m.type === 'error') result = { state: 'FAILED', code: m.code, detail: m.message };
        }
      });
      runner.stderr.on('data', () => {});
      runner.stdin.on?.('error', () => {});
      runner.once('error', () => finish('error'));
      runner.once('close', finish);
      this.log({ event: 'ai_run_started', method: plan.method, rollout: { durationS, fps: info.fps, fpsSource: info.fpsSource, block: info.block } });
    }, (error) => { clearTimeout(loadTimer); aborted = { code: error.code || 'POLICY_FAILED', message: error.message }; finish('policy'); });
    this.log({ event: 'ai_run_started', method: plan.method, rollout: { durationS, loading: true } });
    return this.runStatus();
  }

  /** The model the pending plan was made with (null for Vision + FK/IK): the Desktop asks the server again whether it may still run before Start. */
  planModel() { return this.plan?.model || null; }

  runStatus() {
    return { running: Boolean(this.runner || this.rolloutPolicy), stopping: this.stopping, last: this.last, sample: this.sample, ageMs: this.sample ? Math.max(0, this.now() - this.sample.receivedAt) : null };
  }

  /**
   * Live view detection: read only. One long-lived ai_worker.py (detection only: no model, no serial port, no station Python, no arbiter) answers one frame at a time;
   * a second frame while one is pending is refused so the renderer cannot queue work. The child ends by itself after IDLE_DETECT_MS without a frame.
   */
  detect(request = {}) {
    if (!this.exists(this.python)) return Promise.reject(new Error('vla_runtime_missing'));
    const { id, image } = request;
    if (typeof id !== 'string' || !/^[\w-]{1,40}$/.test(id)) return Promise.reject(fail('BAD_REQUEST', 'Thiếu mã khung hình.'));
    if (typeof image !== 'string' || !/^data:image\/(jpeg|png);base64,/.test(image) || image.length > MAX_DETECT_IMAGE) return Promise.reject(fail('BAD_IMAGE', 'Ảnh không hợp lệ hoặc quá lớn.'));
    if (this.detecting) return Promise.reject(fail('BUSY', 'Đang nhận diện khung hình trước.'));
    const child = this._detectorChild();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.stopDetect(); reject(fail('TIMEOUT', 'Nhận diện quá thời gian chờ.')); }, TIMEOUT_MS.detectFrame);
      this.detecting = { id, resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } };
      clearTimeout(this.detectIdle);
      this.detectIdle = setTimeout(() => this.stopDetect(), IDLE_DETECT_MS);
      this.detectIdle.unref?.();
      try { child.stdin.write(`${JSON.stringify({ id, image, detector: request.detector === 'yolo' ? 'yolo' : 'color' })}\n`); } catch { this.stopDetect(); }
    });
  }

  _detectorChild() {
    if (this.detector) return this.detector;
    const keep = ['PATH', 'HOME', 'LANG', 'VISTA_VLA_HOME', 'VISTA_YOLO_WEIGHTS', 'CUDA_VISIBLE_DEVICES'];
    const env = { ...Object.fromEntries(keep.filter((k) => this.env[k] !== undefined).map((k) => [k, this.env[k]])), PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' };
    const child = this.spawn(this.python, [path.join(this.dir, 'ai_worker.py'), 'detect-stream'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        const pending = this.detecting;
        if (!pending || message.id !== pending.id) continue;
        this.detecting = null;
        if (message.type === 'detections') pending.resolve({ id: message.id, detections: message.detections, imageSize: message.imageSize, seconds: message.seconds });
        else if (message.type === 'error') pending.reject(fail(message.code || 'WORKER_FAILED', message.message || 'Nhận diện lỗi.'));
      }
    });
    child.stderr?.on?.('data', () => {});
    child.stdin.on?.('error', () => {});
    const ended = () => {
      if (this.detector === child) this.detector = null;
      const pending = this.detecting; this.detecting = null; clearTimeout(this.detectIdle);
      pending?.reject(fail('CANCELLED', 'Đã dừng nhận diện.'));
    };
    child.once('error', ended); child.once('close', ended);
    this.detector = child;
    return child;
  }

  /** Ends the live detector (leaving the page, another method, idle). Safe to call any time; touches nothing else. */
  stopDetect() {
    const child = this.detector;
    clearTimeout(this.detectIdle);
    if (!child) return false;
    this.detector = null;
    try { child.stdin.end(); } catch { /* already closed */ }
    child.kill('SIGTERM');
    const pending = this.detecting; this.detecting = null;
    pending?.reject(fail('CANCELLED', 'Đã dừng nhận diện.'));
    return true;
  }

  /** Never gated. */
  stop() {
    if (!this.runner && this.rolloutPolicy) { this.stopping = true; return true; }      // still loading the model: nothing has moved; the run ends as soon as it is ready
    if (!this.runner) return false;
    this.stopping = true;
    try { this.runner.stdin.write('STOP\n'); } catch { this.runner.kill('SIGTERM'); }
    return true;
  }

  cancel() {
    if (!this.planner) return false;
    this.planner.aiCancelled = true;
    this.planner.kill('SIGKILL');
    return true;
  }
}

module.exports = { AiTask, PLAN_VALID_MS };
