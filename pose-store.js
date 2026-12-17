'use strict';
/**
 * The last pose the Follower's encoders reported (torque-off preflight, or the last telemetry sample of a run). Display data for the Digital Twin only:
 * nothing here is ever sent to a robot. A pose belongs to one robot, one Follower and one calibration; after any of them changes it is not used.
 */
const fs = require('node:fs');

const JOINTS = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

function identityKey(commissioningFile) {
  const r = commissioningFile ? readJson(commissioningFile) : null;
  return r?.robotId && r.followerSerial && r.calibrationSha256 ? `${r.robotId}:${r.followerSerial}:${r.calibrationSha256}` : null;
}

function poseStore({ file, commissioningFile, now = () => Date.now() }) {
  return {
    save(pose, source) {
      const key = identityKey(commissioningFile());
      if (!key || !JOINTS.every((j) => Number.isFinite(pose?.[j]))) return;
      try { fs.writeFileSync(file, `${JSON.stringify({ key, source, at: now(), pose: Object.fromEntries(JOINTS.map((j) => [j, pose[j]])) })}\n`, { mode: 0o600 }); } catch { /* display only */ }
    },
    load() {
      const saved = readJson(file), key = identityKey(commissioningFile());
      return saved && key && saved.key === key && JOINTS.every((j) => Number.isFinite(saved.pose?.[j])) ? { measured: saved.pose, at: saved.at, source: saved.source } : null;
    },
  };
}

module.exports = { poseStore, identityKey };
