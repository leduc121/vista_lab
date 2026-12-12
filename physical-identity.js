'use strict';
/**
 * Gives the approved-program executor of this Station its OWN Edge device identity, without touching any other service.
 *
 * Why: a Station that was set up by hand can point `execution.json` at the same device key a Simulation Edge service already uses. Two processes
 * then authenticate as one device (shared rate limit, one name in the audit trail). Robot Setup's switch would fix that but it first requires the
 * old device to be SUSPENDED, and suspending that key would switch the Simulation Edge off. This adopts a second identity instead.
 *
 * What it does: enrols a device from a one-time enrolment code (the Web "Edge devices" page only registers SIMULATION devices without a robot, so a code
 * for this Station's robot is made here: `obtainCode` registers a device bound to the Station's robot with a School Admin account, or a code that already
 * exists is passed in), checks with the NEW key that the server accepts it for this Station's school and robot, stores it as <configDir>/edge-identities/<deviceId>.json
 * (0600), and points `execution.json` `identity` at it (after a backup). Nothing is suspended, revoked or deleted, no other file is edited,
 * commissioning and physical settings stay exactly as they were. Restart the Desktop afterwards (it reads execution.json at start).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

function atomicWrite(file, data) {
  const temp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const handle = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(handle, data); fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
  fs.renameSync(temp, file);
}

/** What this Station is bound to, from its own files; the refusal reason when it cannot be used. */
function stationTarget(configDir) {
  const execution = readJson(path.join(configDir, 'execution.json'));
  const pair = readJson(path.join(configDir, 'so101-pair.json'));
  if (!execution) throw new Error('station_not_configured');
  const recordPath = execution.commissioning || execution.commissioningRecord;
  const record = recordPath ? readJson(recordPath) : null;
  const robotId = record?.robotId || execution.boundRobotId || null;
  const organizationId = pair?.operatorOrganizationId || null;
  if (!robotId || !UUID_RE.test(robotId)) throw new Error('station_robot_unknown');
  if (!organizationId || !UUID_RE.test(organizationId)) throw new Error('station_school_not_pinned');
  const current = execution.identity ? readJson(execution.identity) : null;
  return { execution, robotId, organizationId, currentIdentityPath: execution.identity || null, currentDeviceId: current?.deviceId || null };
}

/**
 * `api` is a StationApi (enroll, deviceSession). Options `agentDir` / `python` replace those two paths in execution.json only when given and present.
 * `dryRun` validates the Station files and the options and writes nothing and enrols nothing.
 */
async function adoptPhysicalIdentity({ configDir, api, enrollmentCode, obtainCode, agentDir, python, dryRun = false, now = () => new Date(), log = () => {} }) {
  const target = stationTarget(configDir);
  for (const [label, value] of [['agent_dir', agentDir], ['python', python]]) if (value && !fs.existsSync(value)) throw new Error(`${label}_not_found`);
  if (dryRun) return { dryRun: true, robotId: target.robotId, organizationId: target.organizationId, currentDeviceId: target.currentDeviceId };

  const code = enrollmentCode || (obtainCode ? await obtainCode({ organizationId: target.organizationId, robotId: target.robotId }) : '');
  const dir = path.join(configDir, 'edge-identities');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let file = null, identity = null;
  try {
    await api.enroll(code, (value) => {
      identity = value;
      if (!UUID_RE.test(String(value.deviceId))) throw new Error('edge_identity_invalid');
      file = path.join(dir, `${value.deviceId}.json`);
      fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    });
    if (identity.deviceId === target.currentDeviceId) throw new Error('identity_is_already_in_use_by_this_station');
    const session = await api.deviceSession(identity, { fresh: true });
    if (session.state !== 'active' || !session.device) throw new Error(session.state === 'unreachable' ? 'server_unreachable' : 'edge_identity_rejected');
    if (session.device.organizationId !== target.organizationId) throw new Error('edge_identity_wrong_school');
    if (!session.device.robotId) throw new Error('edge_identity_not_bound_to_resource');
    if (session.device.robotId !== target.robotId) throw new Error('edge_identity_wrong_resource');
  } catch (error) {
    if (file) fs.rmSync(file, { force: true });          // only the key written by this attempt
    throw error;
  }

  const executionFile = path.join(configDir, 'execution.json');
  const stamp = now().toISOString().replace(/\D/g, '').slice(0, 14);
  const backup = `${executionFile}.bak-${stamp}`;
  fs.copyFileSync(executionFile, backup, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(backup, 0o600);
  const next = { ...target.execution, identity: file, ...(agentDir ? { agentDir } : {}), ...(python ? { python } : {}) };
  atomicWrite(executionFile, `${JSON.stringify(next, null, 2)}\n`);
  log({ event: 'physical_identity_adopted', deviceId: identity.deviceId, previousDeviceId: target.currentDeviceId });
  return { deviceId: identity.deviceId, identityFile: file, previousDeviceId: target.currentDeviceId, previousIdentityPath: target.currentIdentityPath, backup, robotId: target.robotId, organizationId: target.organizationId };
}

module.exports = { adoptPhysicalIdentity, stationTarget };
