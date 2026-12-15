'use strict';
/**
 * One-click Robot Setup: the existing Robot Setup contracts (StationBinding / StationApi) run in order by the main process, each stage reporting what REALLY happened.
 *
 *   hardware -> runtime -> auth -> resource -> identity -> binding -> verify
 *
 * It adds no new server API and no new rule. It reads discovery, enrols or reuses an Edge identity through `binding`, runs the same preflight and the same journaled,
 * backed-up `apply` as before, then asks the same `acceptance` check. It opens no serial port, sends no motor command, writes no calibration, never removes a
 * server record, never touches another Edge identity and never stores a password or token (the account is signed in separately through `setup:login`).
 *
 * Two things the existing contract demands an explicit person for stay explicit: suspending the Edge Device the station still uses, and acknowledging that open sessions of
 * the old resource could not be checked. They come back as `needs_confirmation`, never as a silent default.
 */
const STEPS = Object.freeze([
  ['hardware', 'Phát hiện phần cứng'],
  ['runtime', 'Kiểm tra runtime'],
  ['auth', 'Xác thực trường'],
  ['resource', 'Tìm Robot Resource'],
  ['identity', 'Chuẩn bị Edge identity'],
  ['binding', 'Thiết lập binding'],
  ['verify', 'Xác minh kết nối'],
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Preflight checks that a person may resolve explicitly. Every other failed check ends the setup. */
const CONFIRMABLE = new Set(['old_device', 'current_sessions', 'confirmation']);

class Stop extends Error {
  constructor(code, extra = {}) { super(code); this.code = code; Object.assign(this, extra); }
}

/** Only a short machine code ever leaves this module: no message text of a library, no stack, no URL. */
const codeOf = (error) => {
  if (error instanceof Stop) return error.code;
  const raw = String(error?.message || '');
  if (/^preflight_failed:/.test(raw)) return raw;
  return /^[a-z][a-z0-9_]{2,60}$/.test(raw) ? raw : 'unexpected_error';
};

class AutoSetup {
  constructor({ binding, api, applyBinding, suspendOld, log = () => {}, now = () => Date.now() }) {
    Object.assign(this, { binding, api, applyBinding, suspendOld, log, now });
    this.run = null;
  }

  /** After sign-in: the account, the schools and every Robot Resource it may configure, with the reason a resource cannot be used. Nothing is chosen for an ambiguous list. */
  async prepare() {
    const account = this.api.status();
    if (!account.signedIn) throw new Error('setup_sign_in_required');
    const resources = []; const errors = [];
    const own = this.binding.current().binding.robotId;   // approved programs waiting for it read as "executing" and must not block its own station
    for (const organization of account.organizations) {
      try {
        for (const r of await this.binding.resources(organization.organizationId)) {
          const reason = !r.entitled ? 'resource_not_authorized' : r.adminState !== 'available' ? 'resource_not_available' : r.usage === 'executing' && r.robotId !== own ? 'resource_busy' : null;
          resources.push({ organizationId: organization.organizationId, robotId: r.robotId, name: r.name, serialNo: r.serialNo, schoolName: r.schoolName, usable: reason === null, reason });
        }
      } catch (error) { errors.push({ organizationId: organization.organizationId, code: codeOf(error) }); }
    }
    if (!resources.length && errors.length === account.organizations.length) throw new Error(errors[0].code);
    const usable = resources.filter((r) => r.usable);
    return { account: { email: account.email, canManageDevices: account.organizations.some((o) => o.canManageDevices) }, resources, errors,
      selected: usable.length === 1 ? { organizationId: usable[0].organizationId, robotId: usable[0].robotId } : null };
  }

  /** Read only: what the station is configured with right now, for the collapsed Advanced Diagnostics. Opens no port; the Edge private key is never read out. */
  async diagnostics() {
    const view = this.binding.current();
    let acceptance = null;
    try { acceptance = await this.binding.acceptance(); } catch { /* shown as not checked */ }
    const by = Object.fromEntries((acceptance?.checks || []).map((c) => [c.id, c.state]));
    return { usbSerial: { expected: view.follower.expected, present: view.follower.present }, edgeDeviceId: view.binding.deviceId, organizationId: view.binding.organizationId,
      robotId: view.binding.robotId, binding: acceptance?.overall || 'not_checked', runtimePath: view.runtime.agentDir, apiEndpoint: view.binding.apiBase,
      calibration: view.calibration.ok ? 'verified' : (view.calibration.reason || 'not_verified'), stop: acceptance?.stop?.state || 'not_checked',
      physicalExecution: view.binding.physicalEnabled ? 'enabled' : 'disabled', checks: by };
  }

  status() {
    const run = this.run;
    if (!run) return { running: false, steps: STEPS.map(([id, label]) => ({ id, label, state: 'pending', detail: '' })), outcome: null, cancellable: false };
    return { running: run.running, steps: run.steps.map((s) => ({ ...s })), outcome: run.outcome, cancellable: run.running && !run.committing };
  }

  /** Cancelling is safe until the binding is being replaced; from then on the journaled switch finishes or rolls itself back. */
  cancel() {
    const run = this.run;
    if (!run?.running) return { cancelled: false, reason: 'not_running' };
    if (run.committing) return { cancelled: false, reason: 'applying' };
    run.cancelRequested = true;
    return { cancelled: true };
  }

  start({ organizationId, robotId, confirm = {} } = {}) {
    if (this.run?.running) throw new Error('setup_operation_running');
    if (!UUID_RE.test(String(organizationId || '')) || !UUID_RE.test(String(robotId || ''))) throw new Error('setup_target_invalid');
    this.run = { running: true, committing: false, cancelRequested: false, outcome: null, steps: STEPS.map(([id, label]) => ({ id, label, state: 'pending', detail: '' })) };
    const run = this.run;
    this._execute(run, { organizationId, robotId, confirm: { suspendOld: confirm?.suspendOld === true, acknowledgeSessions: confirm?.acknowledgeSessions === true } })
      .catch((error) => { run.outcome = { state: 'failed', step: run.steps.find((s) => s.state === 'running')?.id || 'unknown', code: codeOf(error) }; })
      .finally(() => {
        for (const s of run.steps) if (s.state === 'running') s.state = 'fail';
        run.running = false;
        this.log({ event: 'setup_auto_finished', outcome: run.outcome?.state, step: run.outcome?.step, code: run.outcome?.code });
      });
    return this.status();
  }

  async _stage(run, id, work) {
    const step = run.steps.find((s) => s.id === id);
    if (run.cancelRequested) throw new Stop('cancelled');
    step.state = 'running';
    try {
      const result = await work();
      step.state = result?.skipped ? 'skipped' : 'ok'; step.detail = result?.detail || '';
      return result;
    } catch (error) {
      step.state = error?.state || 'fail'; step.detail = codeOf(error);
      throw error;
    }
  }

  async _execute(run, { organizationId, robotId, confirm }) {
    const fail = (step, error, extra = {}) => { run.outcome = { state: 'failed', step, code: codeOf(error), ...extra }; };
    let stage = 'hardware';
    try {
      // 1. hardware: the Follower the station is configured for must really be on USB, with its pinned calibration intact
      stage = 'hardware';
      let view;
      await this._stage(run, 'hardware', async () => {
        view = this.binding.current();
        if (!view.configured) throw new Stop('station_not_configured');
        if (!view.follower.expected) throw new Stop('follower_not_configured');
        if (!view.follower.present) throw new Stop(this.binding.discover().adapters.length ? 'follower_serial_mismatch' : 'follower_not_detected');
        if (!view.calibration.ok) throw new Stop(view.calibration.reason || 'calibration_missing');
        return { detail: `${view.follower.model} · ${view.follower.expected}` };
      });
      // 2. runtime
      stage = 'runtime';
      await this._stage(run, 'runtime', async () => {
        if (!view.runtime.available) throw new Stop('runtime_missing');
        if (view.interrupted) throw new Stop('interrupted');
        if (view.overrides.length) throw new Stop('env_override');
        const busy = await this.binding.busyReason();
        if (busy) throw new Stop('station_busy');
        return { detail: view.runtime.version || 'Edge runtime' };
      });
      // 3. the school, from the signed-in account
      stage = 'auth';
      let account;
      await this._stage(run, 'auth', async () => {
        account = this.api.status();
        if (!account.signedIn) throw new Stop('setup_sign_in_required');
        const membership = this.api.requireSchool(organizationId);
        return { detail: `${membership.roleCode}` };
      });
      // 4. the Resource: must be authorized, available and idle
      stage = 'resource';
      let resource;
      await this._stage(run, 'resource', async () => {
        resource = (await this.binding.resources(organizationId)).find((r) => r.robotId === robotId);
        if (!resource || !resource.entitled) throw new Stop('resource_not_authorized');
        if (resource.adminState !== 'available') throw new Stop('resource_not_available');
        if (resource.usage === 'executing' && robotId !== this.binding.current().binding.robotId) throw new Stop('resource_busy');
        return { detail: `${resource.name} · ${resource.serialNo}` };
      });
      // 5. a dedicated Edge identity of this school and this Resource: reuse a valid one, otherwise enrol one. Another robot's identity is never reused.
      stage = 'identity';
      let deviceId, reused = false;
      await this._stage(run, 'identity', async () => {
        const found = await this.binding.findReusableIdentity({ organizationId, robotId });
        if (found) { deviceId = found.deviceId; reused = true; return { detail: found.current ? 'identity hiện tại đã đúng' : 'dùng lại identity đã đăng ký', skipped: found.current }; }
        const created = await this.binding.enrollIdentity({ organizationId, robotId });
        deviceId = created.deviceId;
        return { detail: 'đã đăng ký identity mới' };
      });
      if (run.cancelRequested) throw new Stop('cancelled');
      // 6. binding: idempotent; a station that already serves this Resource with this identity is left exactly as it is
      stage = 'binding';
      await this._stage(run, 'binding', async () => {
        const current = this.binding.current().binding;
        if (current.organizationId === organizationId && current.robotId === robotId && current.deviceId === deviceId) return { detail: 'đã đúng, không thay đổi', skipped: true };
        const want = { organizationId, robotId, deviceId, confirmSerial: view.follower.expected, approvedBy: String(account.email || '').slice(0, 120),
          acknowledgeSessionsUnverified: confirm.acknowledgeSessions };
        let report = await this.binding.preflight(want, { forApply: true });
        const failed = report.checks.filter((c) => c.state !== 'PASS');
        if (failed.some((c) => !CONFIRMABLE.has(c.id))) throw new Stop(`preflight_failed:${failed.filter((c) => !CONFIRMABLE.has(c.id)).map((c) => c.id).join(',')}`);
        if (failed.length) {
          const actions = [];
          if (failed.some((c) => c.id === 'old_device')) {
            if (!this.api.requireSchool(this.binding.current().binding.organizationId || organizationId).canManageDevices) throw new Stop('device_permission_required');
            actions.push('suspend_old_device');
          }
          if (failed.some((c) => c.id === 'current_sessions')) {
            if (!report.needsAcknowledgement) throw new Stop('current_sessions_open');     // work is really waiting on the old resource: nothing to acknowledge
            actions.push('acknowledge_sessions');
          }
          const wanted = actions.every((a) => (a === 'suspend_old_device' ? confirm.suspendOld : confirm.acknowledgeSessions));
          if (!wanted) { run.outcome = { state: 'needs_confirmation', step: 'binding', actions }; throw new Stop('needs_confirmation', { state: 'warn' }); }
          if (actions.includes('suspend_old_device')) { await this.binding.checkSessions(); await this.suspendOld(); }
          report = await this.binding.preflight({ ...want, acknowledgeSessionsUnverified: confirm.acknowledgeSessions }, { forApply: true });
          if (!report.ok) throw new Stop(`preflight_failed:${report.checks.filter((c) => c.state !== 'PASS').map((c) => c.id).join(',')}`);
        }
        if (run.cancelRequested) throw new Stop('cancelled');
        run.committing = true;
        const applied = await this.applyBinding({ ...want, acknowledgeSessionsUnverified: confirm.acknowledgeSessions });
        run.committing = false;
        if (!applied?.verified) throw new Stop('binding_unverified');
        return { detail: `profile ${applied.profile}` };
      });
      // 7. verification: the same acceptance check as Diagnostics; nothing is reported connected unless it passes
      stage = 'verify';
      await this._stage(run, 'verify', async () => {
        const report = await this.binding.acceptance();
        const bad = report.checks.filter((c) => c.state === 'FAIL' || c.state === 'BLOCKED');
        if (report.overall !== 'PASS') {
          const blocked = bad.length > 0 && bad.every((c) => c.state === 'BLOCKED');
          throw new Stop(blocked ? 'verification_blocked' : 'verification_failed', { checks: bad.map((c) => c.id), state: blocked ? 'blocked' : 'fail' });
        }
        return { detail: 'binding đạt' };
      });
      const final = this.binding.current();
      run.outcome = { state: 'success', reused, summary: { model: final.follower.model, serial: final.follower.expected, organizationId, schoolName: resource.schoolName || null,
        robotId, robotName: resource.name, robotSerial: resource.serialNo, deviceId, stationStatus: 'Connected', edgeStatus: 'Online', configuration: 'Verified', physicalEnabled: final.binding.physicalEnabled } };
    } catch (error) {
      run.committing = false;
      if (error instanceof Stop && error.code === 'needs_confirmation') return;                      // outcome already set
      if (error instanceof Stop && error.code === 'cancelled') { run.outcome = { state: 'cancelled', step: stage }; return; }
      fail(stage, error, error instanceof Stop && error.checks ? { checks: error.checks } : {});
    }
  }
}

module.exports = { AutoSetup, STEPS };
