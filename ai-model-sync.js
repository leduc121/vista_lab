'use strict';
/**
 * Models of the Operator's school, synchronised from the server and matched with what is on this computer. Inference stays on this machine.
 *
 *  - The server (`GET .../ai-models/sync`) is the authority for WHICH model may be used (active, ready, this school) and for the pins: full commit, checkpoint SHA-256.
 *  - A checkpoint is fetched only when the Operator clicks Download, one at a time, at the pinned commit, by the existing importer (`vla_demo.py import`): safetensors and JSON
 *    only, no remote code. Its SHA-256 must equal the server's pin or the record is removed again. A checkpoint that is already here (same commit, same hash) is never fetched again.
 *  - Before a plan and again before every physical Start the list is read fresh from the server: a model that was disabled, or an account that lost the right, stops there.
 *    If the server cannot be reached nothing new starts (fail closed).
 *  - Nothing here reads a serial port, talks to the station agent or sends a motor command.
 */
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const HF_ID = /^[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}$/;
const FILE = /^[\w.-]{1,120}\.(json|safetensors)$/;
const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const TYPES = ['act', 'smolvla'];
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const FRESH_MS = 60_000;
/** SHA-256 of a file on disk, streamed (a checkpoint can be hundreds of MB: never read whole into memory). */
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}
const fail = (code, message) => new Error(`ai:${code}:${message}`);

const COLOUR = /^[a-z]{3,16}$/;
const PLACES = ['tray', 'box', 'bin'];
/** The tasks the School Administrator declared for a checkpoint (first one; null when absent or malformed: nothing is guessed). */
function readTask(r) {
  const t = Array.isArray(r.supportedTasks) ? r.supportedTasks[0] : null;
  if (!t || typeof t.task !== 'string' || t.task.length < 3 || t.task.length > 200 || !Array.isArray(t.objects) || !t.objects.length || !Array.isArray(t.destinations) || !t.destinations.length) return null;
  if (!t.objects.every((o) => o === null || (typeof o === 'string' && COLOUR.test(o))) || !t.destinations.every((d) => PLACES.includes(d))) return null;
  return { task: t.task, objects: t.objects, destinations: t.destinations };
}

/** Strict reading of one server row. Anything unexpected drops the row: it is shown as not usable rather than guessed at. */
function normalizeSyncModel(row) {
  if (!row || typeof row !== 'object') return null;
  const r = row.registry;
  if (!r || typeof r !== 'object' || !TYPES.includes(r.type)) return null;      // evo1 and unknown types are listed on the Web, not run here
  if (typeof row.id !== 'string' || typeof row.name !== 'string' || !SHA64.test(String(row.checksumSha256 || ''))) return null;
  if (!HF_ID.test(String(r.huggingFaceId || '')) || !SHA40.test(String(r.revision || ''))) return null;
  if (!Array.isArray(r.files) || !r.files.every((f) => FILE.test(f)) || !r.files.includes('model.safetensors') || !r.files.includes('config.json')) return null;
  if (r.stateDim !== 6 || r.actionDim !== 6) return null;
  const backbone = r.backbone && HF_ID.test(String(r.backbone.huggingFaceId || '')) && SHA40.test(String(r.backbone.revision || '')) ? { huggingFaceId: r.backbone.huggingFaceId, revision: r.backbone.revision } : null;
  if (r.type === 'smolvla' && !backbone) return null;
  return {
    id: row.id, name: row.name.slice(0, 120), version: String(row.version || '').slice(0, 64), license: String(row.license || '').slice(0, 300), source: String(row.source || '').slice(0, 300),
    type: r.type, repo: r.huggingFaceId, revision: r.revision, checksumSha256: row.checksumSha256, cameras: (Array.isArray(r.cameras) ? r.cameras : []).filter((c) => /^[a-z0-9_]{1,24}$/.test(c)),
    origin: r.origin === 'huggingface' ? 'huggingface' : 'catalogue', backbone, task: readTask(r), physicalAcceptance: row.physicalAcceptance === 'ACCEPTED' ? 'ACCEPTED' : 'NOT_ACCEPTED', updatedAt: String(row.updatedAt || ''),
  };
}

class ModelSync {
  constructor({ auth, python, dir, home = process.env.VISTA_VLA_HOME || path.join(os.homedir(), '.local/share/vista-vla'), spawn = childProcess.spawn, now = Date.now, log = () => {}, exists = fs.existsSync, robotId = () => null, hashFile = sha256File, autoVerify = false, readFile = (f) => fs.readFileSync(f, 'utf8') }) {
    Object.assign(this, { auth, python, dir, home, spawn, now, log, exists, robotId, hashFile, autoVerify, readFile });
    this._verifying = new Set();
    this.verifications = new Map();   // repo -> { checksum, reported, at, runtime, error } : what THIS station computed and told the server
    this.last = null;            // { at, organizationId, models, error }
    this.job = null;             // { repo, child, startedAt, stage }
    this.errors = new Map();     // repo -> { code, message }
  }

  _registry() {
    try { return JSON.parse(this.readFile(path.join(this.home, 'models.json'))); } catch { return {}; }
  }

  /**
   * The vision planner reads what each checkpoint is declared to do from this file. It is written only from a successful read of the server, so an administrator's
   * declaration reaches the station with the next sync and an offline station keeps the last one it saw. A failure to write never breaks the sync.
   */
  _writeTasks(models) {
    try {
      const tasks = {};
      for (const m of models || []) if (m.task) tasks[m.repo] = { ...m.task, note: 'Declared in the school AI model registry.' };
      fs.mkdirSync(this.home, { recursive: true });
      fs.writeFileSync(path.join(this.home, 'registry-tasks.json'), JSON.stringify(tasks, null, 1));
    } catch (error) { this.log(`registry-tasks.json was not written: ${error.message}`); }
  }

  /** Only a verdict about the very bytes now on disk counts: a different revision or hash since then means "not verified". */
  _verification(model, registry) {
    const v = this.verifications.get(model.repo);
    const local = registry[model.repo];
    if (!v || !local || v.revision !== local.revision || v.revision !== model.revision || v.artifactSha256 !== model.checksumSha256) return null;
    return { checksum: v.checksum, reported: v.reported, reportError: v.reportError || null, at: v.at, runtime: v.runtime, physical: 'NOT_VERIFIED' };
  }

  /**
   * Hash the checkpoint that is ACTUALLY on disk (not the number the importer wrote down), compare it and the commit with what the server registered, and tell the
   * server. A match is "checksum verified" and nothing more: the runtime check is NOT_TESTED here and the physical task is never verified by a hash. A mismatch removes the
   * local record so the checkpoint cannot run. A server that cannot be reached leaves the local verdict standing and marks it "not reported".
   */
  async verify(repo, model, { quietIfUnchanged = false } = {}) {
    const local = this._registry()[repo];
    const file = local?.path ? path.join(local.path, 'model.safetensors') : null;
    if (!local || !file || !this.exists(file)) throw fail('MODEL_NOT_READY', 'Chưa có checkpoint trên máy để xác minh.');
    let actual;
    try { actual = await this.hashFile(file); } catch { throw fail('VERIFY_FAILED', 'Không đọc được checkpoint để tính SHA-256.'); }
    let checksum = local.revision !== model.revision ? 'REVISION_MISMATCH' : actual === model.checksumSha256 ? 'VERIFIED' : 'CHECKSUM_MISMATCH';
    // The other files the runtime reads (config, pre/post-processor and its statistics, backbone tokenizer) must still be the ones checked at download.
    if (checksum === 'VERIFIED' && !(await this._filesIntact(local))) checksum = 'CHECKSUM_MISMATCH';
    const entry = { checksum, revision: local.revision, artifactSha256: actual, runtime: 'NOT_TESTED', reported: false, at: new Date(this.now()).toISOString() };
    const robotId = this.robotId();
    const before = this.verifications.get(repo);
    // Re-check before use: the same good verdict that the server already has is not sent again at every plan and Start (a mismatch always is).
    if (quietIfUnchanged && checksum === 'VERIFIED' && before?.checksum === 'VERIFIED' && before.reported && before.artifactSha256 === actual && before.revision === local.revision) entry.reported = true;
    else if (!robotId) entry.reportError = 'no_robot_bound';
    else if (typeof this.auth.reportModelVerification !== 'function') entry.reportError = 'not_supported';
    else {
      try { await this.auth.reportModelVerification(model.id, { revision: local.revision, artifactSha256: actual, robotId, runtime: 'NOT_TESTED' }); entry.reported = true; }
      catch (error) { entry.reportError = String(error?.message || error).replace(/^Error: /, '').slice(0, 80); }
    }
    this.verifications.set(repo, entry);
    this.log({ event: 'ai_model_verified', repo, checksum, reported: entry.reported });
    if (checksum !== 'VERIFIED') { this._forget(repo); throw fail('INTEGRITY_MISMATCH', 'Checksum hoặc revision của checkpoint trên máy không khớp với server. Đã bỏ checkpoint này, không dùng để chạy.'); }
    return entry;
  }

  /** Every file of the download manifest, hashed as it is on disk now. A record without a manifest is not intact: it has to be prepared again. */
  async _filesIntact(local) {
    for (const [name, wanted] of Object.entries(local.files || {})) {
      if (name === 'model.safetensors') continue;                     // hashed by the caller, against the server's pin
      const backbone = name.startsWith('backbone:');
      const root = backbone ? local.backbonePath : local.path;
      const file = root ? path.join(root, backbone ? name.slice(9) : name) : null;
      if (!file || !this.exists(file) || (await this.hashFile(file, name)) !== wanted) return false;
    }
    return Boolean(local.files);
  }

  /** Once per model and revision per run, a checkpoint that is already on disk but not yet verified here is hashed in the background (streamed) and reported. */
  _verifyInBackground() {
    const registry = this._registry();
    for (const m of this.last?.models || []) {
      const key = `${m.repo}@${m.revision}`;
      if (this._verifying.has(key) || this._state(m, registry) !== 'ready' || this._verification(m, registry)) continue;
      this._verifying.add(key);
      this.verify(m.repo, m).catch((error) => this.log({ event: 'ai_model_verify_failed', repo: m.repo, code: String(error.message).split(':')[1] || 'VERIFY_FAILED' }));
    }
  }

  /** Operator action: re-check a checkpoint that is already here (also reports the result when the first report could not be sent). */
  async verifyLocal(repo) {
    const view = await this.refresh({ force: true });
    if (view.error) throw fail('MODEL_SYNC_UNAVAILABLE', 'Không đồng bộ được danh sách model của trường.');
    const model = (this.last?.models || []).find((m) => m.repo === repo);
    if (!model) throw fail('MODEL_NOT_ALLOWED', 'Model này không có trong danh sách được phép của trường.');
    await this.verify(repo, model);
    return this.view();
  }

  /** ready / not_downloaded / downloading / incompatible / error, for one synced model. */
  _state(model, registry) {
    if (this.job?.repo === model.repo) return 'downloading';
    const local = registry[model.repo];
    if (local && local.revision === model.revision && local.sha256 === model.checksumSha256 && local.path && this.exists(path.join(local.path, 'model.safetensors'))) {
      if (model.type === 'smolvla' && !(local.backbonePath && this.exists(local.backbonePath))) return 'not_downloaded';
      // Downloaded by an older version (no file manifest), or a listed file is gone: preparing it again reuses the files already on disk.
      if (!local.files || Object.keys(local.files).some((n) => !this.exists(path.join(n.startsWith('backbone:') ? local.backbonePath : local.path, n.replace(/^backbone:/, ''))))) return 'not_downloaded';
      return 'ready';
    }
    if (this.errors.has(model.repo)) return 'error';
    if (local && local.revision === model.revision && local.sha256 && local.sha256 !== model.checksumSha256) return 'incompatible';   // same commit, different bytes: never run it
    return 'not_downloaded';
  }

  /** Read the school's list from the server (cached for FRESH_MS unless `force`). Never throws: the outcome, including the reason, is part of the answer. */
  async refresh({ force = false } = {}) {
    if (!force && this.last && !this.last.error && this.now() - this.last.at < FRESH_MS) return this.view();
    try {
      const data = await this.auth.getModelSync();
      this.last = { at: this.now(), organizationId: data.organizationId, models: data.models, error: null };
      this._writeTasks(data.models);
      if (this.autoVerify) this._verifyInBackground();
    } catch (error) {
      this.last = { at: this.now(), organizationId: null, models: [], error: String(error.message || error).replace(/^Error: /, '') };
    }
    return this.view();
  }

  view() {
    const registry = this._registry();
    const models = (this.last?.models || []).map((m) => ({ ...m, state: this._state(m, registry), error: this.errors.get(m.repo) || null, verification: this._verification(m, registry),
      progress: this.job?.repo === m.repo ? this.job.stage : null,
      download: this.job?.repo === m.repo ? { phase: this.job.phase, downloaded: this.job.downloaded ?? null, total: this.job.total ?? null, cancellable: Boolean(this.job.child) } : null }));
    return { syncedAt: this.last ? new Date(this.last.at).toISOString() : null, error: this.last?.error || null, models, downloading: this.job?.repo || null };
  }

  /**
   * Gate used before a plan and before every physical Start. Reads the server FRESH; the model must be active there and exactly the pinned bytes must be on this computer.
   */
  async assertAllowed(repo) {
    const view = await this.refresh({ force: true });
    if (view.error) throw fail('MODEL_SYNC_UNAVAILABLE', 'Không đồng bộ được danh sách model của trường nên không bắt đầu mới. Kiểm tra mạng và đăng nhập rồi thử lại.');
    const model = view.models.find((m) => m.repo === repo);
    if (!model) throw fail('MODEL_NOT_ALLOWED', 'Model này không còn được trường cho phép (đã tắt, hoặc tài khoản không có quyền).');
    if (model.state !== 'ready') throw fail('MODEL_NOT_READY', model.state === 'incompatible' ? 'Checkpoint trên máy không khớp checksum của server.' : 'Model chưa được tải về máy.');
    // The registry record and the file's existence say nothing about the bytes: hash what is on disk NOW, so a checkpoint edited, replaced or truncated after
    // the download is detected before every plan and Start. A mismatch removes the record, is reported to the server and refuses the run.
    await this.verify(repo, model, { quietIfUnchanged: true });
    return model;
  }

  /** One checkpoint at a time, only a model the server lists, only at its pinned commit. Resolves when the importer has finished and the hash matched. */
  async download(repo) {
    if (this.job) throw fail('DOWNLOAD_BUSY', 'Đang tải một model khác. Chờ tải xong.');
    const view = await this.refresh({ force: true });
    if (view.error) throw fail('MODEL_SYNC_UNAVAILABLE', 'Không đồng bộ được danh sách model của trường.');
    const model = view.models.find((m) => m.repo === repo);
    if (!model) throw fail('MODEL_NOT_ALLOWED', 'Model này không có trong danh sách được phép của trường.');
    if (model.state === 'ready') { if (!model.verification) await this.verify(repo, model).catch(() => {}); return this.view(); }   // already here: nothing is fetched again
    if (!this.exists(this.python)) throw fail('RUNTIME_MISSING', 'Môi trường AI chưa cài; không thể tải model.');
    this.errors.delete(repo);
    this.job = { repo, startedAt: this.now(), stage: 'Bắt đầu tải…', phase: 'prepare' };
    this.log({ event: 'ai_model_download_started', repo, revision: model.revision });
    try {
      const args = [path.join(this.dir, 'vla_demo.py'), 'import', '--repo', repo, '--revision', model.revision];
      if (model.backbone) args.push('--backbone-revision', model.backbone.revision);
      const result = await this._import(args);
      if (!result || result.sha256 !== model.checksumSha256 || result.revision !== model.revision) {
        this._forget(repo);
        throw fail('INTEGRITY_MISMATCH', 'Checksum của checkpoint đã tải không khớp với server. Đã bỏ checkpoint này, không dùng để chạy.');
      }
      Object.assign(this.job, { phase: 'verify', stage: 'Đối chiếu SHA-256 và báo cho server…', child: null });
      await this.verify(repo, model);                                 // hash of the file on disk, compared with the server's pin and reported
      this.log({ event: 'ai_model_download_finished', repo, revision: model.revision });
    } catch (error) {
      if (this.job.cancelled) { this.log({ event: 'ai_model_download_cancelled', repo }); throw fail('CANCELLED', 'Đã hủy tải model. File tải dở không được đánh dấu sẵn sàng.'); }
      this.errors.set(repo, { code: String(error.message).split(':')[1] || 'DOWNLOAD_FAILED', message: String(error.message).split(':').slice(2).join(':') || error.message });
      this.log({ event: 'ai_model_download_failed', repo, code: this.errors.get(repo).code });
      throw error;
    } finally { this.job = null; }
    return this.view();
  }

  _forget(repo) {
    try {
      const file = path.join(this.home, 'models.json');
      const models = this._registry();
      delete models[repo];
      fs.writeFileSync(file, JSON.stringify(models, null, 1));
    } catch { /* the hash comparison already refuses a mismatching record */ }
  }

  _import(args) {
    return new Promise((resolve, reject) => {
      const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG, VISTA_VLA_HOME: this.home, HF_HUB_DISABLE_TELEMETRY: '1' };
      const child = this.spawn(this.python, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      this.job.child = child;
      let buffer = '', result = null, error = null;
      const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* gone */ } }, DOWNLOAD_TIMEOUT_MS);
      timer.unref?.();
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
          const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
          let m; try { m = JSON.parse(line); } catch { continue; }
          if (m.type === 'progress' && this.job) {
            this.job.stage = String(m.stage || '').slice(0, 120);
            if (['prepare', 'download', 'prepare-local', 'verify'].includes(m.phase)) this.job.phase = m.phase;
            const bytes = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
            this.job.total = bytes(m.total) || null;
            this.job.downloaded = this.job.total ? Math.min(this.job.total, bytes(m.downloaded) ?? 0) : null;
          }
          else if (m.type === 'result') result = m.model;
          else if (m.type === 'error') error = m;
        }
      });
      child.stderr.on('data', () => {});
      child.once('error', () => { clearTimeout(timer); reject(fail('DOWNLOAD_FAILED', 'Không chạy được bộ tải model.')); });
      child.once('close', () => {
        clearTimeout(timer);
        if (result) resolve(result); else reject(fail(error?.code || 'DOWNLOAD_FAILED', error?.message || 'Tải model không thành công.'));
      });
    });
  }

  cancel() { if (this.job?.child) { this.job.cancelled = true; try { this.job.child.kill('SIGTERM'); } catch { /* gone */ } return true; } return false; }
}

module.exports = { ModelSync, normalizeSyncModel, sha256File };
