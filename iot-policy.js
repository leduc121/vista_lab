'use strict';
/**
 * AWS IoT connectivity policy of the Desktop app (pure functions, no I/O, unit-tested).
 *
 * Four things are deliberately DIFFERENT and never inferred from each other:
 *   1. MQTT connectivity enabled/connected   (this module + the Edge transport)
 *   2. Hardware detected                      (a follower is connected to the Edge)
 *   3. Hardware commissioned                  (verified profile + calibration, no fault)
 *   4. Physical execution authorized          (an operator armed THIS follower, and it has not expired)
 * Connecting to AWS proves (1) only. It never arms, never enables torque and never makes the robot READY.
 */

const CONFIRMATION_REQUIRED = 'Kết nối AWS IoT cần xác nhận rõ ràng của người vận hành trên máy này.';

/**
 * Throws unless every condition for ONE explicit connection is met. Default is DENY.
 * - operator policy: the process was launched with VISTA_IOT_ENABLED=true (never settable from the UI or the saved config)
 * - an explicit confirmation from the local operator for this single connection (never persisted)
 */
function assertMayConnect({ envEnabled, confirmed, certificateReady, localSession }) {
  if (localSession !== true) throw new Error('A local operator session is required.');
  if (envEnabled !== true) throw new Error('AWS IoT is disabled by operator policy (VISTA_IOT_ENABLED is not true).');
  if (confirmed !== true) throw new Error(CONFIRMATION_REQUIRED);
  if (certificateReady !== true) throw new Error('Provision valid externally issued IoT certificates before connecting.');
  return true;
}

/** Four independent facts; each one is false unless positively reported. */
function connectivityFacts({ envEnabled, optedIn, certificateReady, mqtt, physical }) {
  const m = mqtt && typeof mqtt === 'object' ? mqtt : {};
  const p = physical && typeof physical === 'object' ? physical : {};
  const reasons = Array.isArray(p.reasons) ? p.reasons : null;
  const hardwareDetected = p.follower?.connected === true && p.fake !== true;
  const hardwareCommissioned = hardwareDetected && reasons !== null && reasons.length === 0 && (p.state === 'READY' || p.state === 'ARMED');
  const physicalExecutionAuthorized = hardwareCommissioned && p.armed === true && m.connected === true;
  const connected = m.connected === true;
  let connectivity = 'DISABLED';
  if (connected) connectivity = 'CONNECTED';
  else if (optedIn) connectivity = 'ENABLED_NOT_CONNECTED';
  else if (envEnabled && certificateReady) connectivity = 'READY_TO_ENABLE';
  else if (envEnabled) connectivity = 'ENABLED_BY_OPERATOR_NO_CREDENTIALS';
  return {
    mqttConnectivity: { state: connectivity, policyEnabled: envEnabled === true, optedIn: optedIn === true, connected },
    hardwareDetected,
    hardwareCommissioned,
    physicalExecutionAuthorized,
    runtimeKind: m.runtimeKind ?? null,
    note: 'Các trạng thái này độc lập: kết nối MQTT không có nghĩa là robot sẵn sàng hay được phép chuyển động.'
  };
}

module.exports = { assertMayConnect, connectivityFacts, CONFIRMATION_REQUIRED };
