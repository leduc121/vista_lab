'use strict';
/**
 * Glue between the Robot Setup screen and the station: the IPC surface, the local "is the station idle" rule and what must be reset after a switch.
 * Every channel takes plain values only; no path, command or URL ever comes from the renderer.
 */

const { AutoSetup } = require('./robot-setup-auto');

const text = (value, max = 256) => (typeof value === 'string' ? value.slice(0, max) : '');
const targetOf = (req) => ({ organizationId: text(req?.organizationId, 64), robotId: text(req?.robotId, 64), deviceId: text(req?.deviceId, 64), confirmSerial: text(req?.confirmSerial, 64),
  approvedBy: text(req?.approvedBy, 120), acknowledgeSessionsUnverified: req?.acknowledgeSessionsUnverified === true });

/** Why configuration must not change right now, or null. Nothing here opens a port. */
function stationBusyReason({ programStatus, arbiterOwner, edgeBusy }) {
  return async () => {
    if (programStatus()?.running) return 'program_running';
    if (arbiterOwner() !== 'NONE') return `motor_lease:${arbiterOwner()}`;
    return (await edgeBusy()) || null;
  };
}

/**
 * `beforeSwitch` stops what still holds the old configuration (services, simulation worker); `afterSwitch` makes the station read the new one and
 * ends the Operator session of the previous school.
 */
function registerRobotSetup({ register, binding, api, worker, beforeSwitch, afterSwitch }) {
  const switching = async (work) => {
    if (await binding.busyReason()) throw new Error('station_busy');
    await beforeSwitch();
    try { return await work(); } finally { await afterSwitch(); }
  };
  register('setup:status', () => ({ ...binding.current(), account: api.status(), identities: binding.identities(), worker: worker.status() }));
  register('setup:login', (req) => api.login({ email: text(req?.email), password: typeof req?.password === 'string' ? req.password : '' }));
  register('setup:logout', () => api.logout());
  register('setup:resources', (organizationId) => binding.resources(text(organizationId, 64)));
  register('setup:enroll', (req) => binding.enrollIdentity({ organizationId: text(req?.organizationId, 64), robotId: text(req?.robotId, 64), enrollmentCode: text(req?.enrollmentCode, 100), name: text(req?.name, 120) }));
  register('setup:acceptance', () => binding.acceptance());
  register('setup:check-sessions', () => binding.checkSessions());
  register('setup:suspend-current', (confirm) => { worker.stop(); return binding.suspendCurrentDevice({ confirm: confirm === true }); });
  register('setup:resume-current', (confirm) => binding.resumeCurrentDevice({ confirm: confirm === true }));
  register('setup:preflight', (req) => binding.preflight(targetOf(req)));
  register('setup:apply', (req) => {
    if (req?.confirmed !== true) throw new Error('confirmation_required');
    return switching(() => binding.apply(targetOf(req)));
  });
  register('setup:restore', (req) => {
    if (req?.confirmed !== true) throw new Error('confirmation_required');
    return switching(() => binding.restore({ profile: text(req.profile, 41), confirmSerial: text(req.confirmSerial, 64), acknowledgeUnverified: req.acknowledgeUnverified === true }));
  });
  register('setup:enable-physical', (req) => {
    if (req?.confirmed !== true) throw new Error('confirmation_required');
    return switching(() => binding.enablePhysical({ confirmSerial: text(req.confirmSerial, 64) }));
  });
  register('setup:worker-start', () => {
    if (!api.status().signedIn) throw new Error('setup_sign_in_required');
    return worker.start();
  });
  register('setup:worker-stop', () => worker.stop());
  // One-click configuration: the same contracts as above, run in order. Plain values in; the confirmations stay explicit booleans.
  const auto = new AutoSetup({ binding, api, applyBinding: (want) => switching(() => binding.apply(want)),
    suspendOld: () => { worker.stop(); return binding.suspendCurrentDevice({ confirm: true }); }, log: (entry) => binding.log(entry) });
  register('setup:auto-prepare', () => auto.prepare());
  register('setup:auto-start', (req) => auto.start({ organizationId: text(req?.organizationId, 64), robotId: text(req?.robotId, 64),
    enrollmentCode: text(req?.enrollmentCode, 100), confirm: { suspendOld: req?.suspendOld === true, acknowledgeSessions: req?.acknowledgeSessions === true } }));
  register('setup:auto-station', () => auto.station());
  register('setup:auto-unbind', (req) => auto.unbind({ confirm: req?.confirmed === true }));
  register('setup:auto-resume', (req) => auto.resume({ confirm: req?.confirmed === true }));
  register('setup:auto-status', () => auto.status());
  register('setup:auto-cancel', () => auto.cancel());
  register('setup:auto-diagnostics', () => auto.diagnostics());
}

module.exports = { registerRobotSetup, stationBusyReason };
