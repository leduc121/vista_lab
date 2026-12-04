# Physical commissioning of the SO-101 follower (Edge Runtime)

**Status: implemented and tested with a FAKE follower only (LOCAL PASS). Nothing here was run on hardware. Hardware stays locked by default.**

## What changed (no new runtime)
`EdgeRuntime` gains `PhysicalCommissioning` (`edge/physical_commissioning.py`):
- **Operator arming (M1)** — `LocalSafetyController.arm_hardware` is the only way hardware becomes enabled: explicit confirmation, bound to the robot id and the follower's device id and the profile digest, TTL ≤ 10 min, memory only. It ends by itself on expiry, e-stop, fault, disconnect, stop and never re-arms after reconnect or restart.
- **Authorizer (M2)** — `authorize_envelope`: armed session, robot/device identity, run id never seen before, calibration/profile unchanged, readiness. Anything else → rejected (`not_armed`, `arming_expired`, `robot_identity_mismatch`, `run_identity_mismatch`, `calibration_mismatch`, `profile_missing`, `physical_not_ready`).
- **Executor (M3)** — `edge/physical_executor.py`: only `arm.select`, `home`, `gripper.open`, `gripper.close`, `wait`; every target inside the verified limits, speed capped at `speedFraction × maxVelocity`, per-step and per-run deadlines, the held pose is streamed during `wait` (the safety watchdog treats silence as a fault), cancel honoured every tick, a program is validated completely before the first movement. **It is disabled until the owner writes a verified profile (below).**
- **Cancel / safe stop (M4)** — MQTT `cancel` bound to the target command **and** its run id; the ack only means "accepted"; the target's terminal status is published only after the safe stop is CONFIRMED (stop strategy + two reads showing no motion). An unconfirmable stop or a stop timeout latches the e-stop (FAULT) and reports `stop_unconfirmed`; nothing is ever reported `completed` after a cancel. Link loss cancels, stops and disarms; nothing resumes after reconnect.
- **Telemetry (M5)** — `physical_telemetry` status events (degrees / percent, ≤ 2 Hz, ≤ 120 per command), `adapterMode` `fake_follower` for the fake.
- **Attestation (M6)** — `edge/physical_attestation.py`; signed only for a non-fake follower and only with a 0600 key file; verified by the Education API (`docs/operations/physical-attestation.md` in the `se` repo).

## The physical profile (owner-written; absent by default)
`<userData>/physical-profile.json` (or `VISTA_PHYSICAL_PROFILE`). The app never creates it. Without it `physical_status` says `NOT_COMMISSIONED` / `profile_missing`.
```json
{ "schemaVersion": 1, "verified": true, "verifiedBy": "<person>", "verifiedAt": "<ISO>", "deviceId": "<follower device id>", "arm": "left",
  "calibrationFile": "<path of the follower LeRobot calibration json>", "calibrationFileSha256": "<sha256sum of that file>",
  "positionLimitsRad": { "shoulder_pan": [lo, hi], "...": [lo, hi] },   // all six joints, measured/verified on this arm
  "maxVelocityRadPerSec": { "shoulder_pan": v, "...": v },              // all six, verified
  "safeHomeRad": [6 values], "gripperOpenRad": x, "gripperClosedRad": y,
  "speedFraction": 0.25, "stepTimeLimitSeconds": 10, "tickHz": 10,
  "stopToleranceRad": 0.01, "stopSettleSeconds": 0.3, "safeStop": { "strategy": "hold_position" | "torque_off" } }
```
**Every number must come from the person verifying the arm. None is guessed or defaulted.** A change of the calibration file invalidates the profile (`calibration_changed`). `hold_position` vs `torque_off` is a hardware decision (torque-off can drop the arm under gravity): decide it with the E-stop person present and test it first.

## Operator procedure (hardware day)
Plug the follower; set up/verify calibration (torque off); write the profile; open *SO-101 connection & calibration* → **Physical commissioning**: the status must read `PHYSICAL — READY` (not `NOT COMMISSIONED`); tick the confirmation; choose the time; **Arm follower**. **Disarm** and **Emergency stop** are always available. Nothing is armed after restart.

## Tests (fake follower, no hardware)
`python -m unittest edge.tests.test_physical_commissioning` (30) · `edge.tests.test_safety_controller` · `edge.tests.test_runtime` · `edge.tests.test_mqtt_transport` · `npm test` (26 incl. supervisor/profile) · optional real mutual-TLS scenarios against a loopback mosquitto: `VISTA_MTLS_BROKER_TESTS=1 python -m unittest edge.tests.test_mtls_broker` (7).

## Still open before any physical remote run
Verified profile values and stop strategy (hardware); one supervised local run with the E-stop person; production attestation key/registry (owner); `VISTA_IOT_START_MODE=physical_commissioning` + commissioning variables (owner); packaged build and sandbox step.

## AWS IoT connectivity (explicit opt-in) — added after M1–M6
MQTT is **OFF at every start** and is never saved to disk. One connection needs ALL of: the process launched with `VISTA_IOT_ENABLED=true` (operator policy, not settable from the UI or the saved config), a local operator session, externally issued CA/certificate/key files (key `0600`, POSIX only), and an explicit confirmation in *Settings → Kết nối AWS IoT* for that single connection. Nothing connects at startup; switching the Edge runtime profile or disconnecting clears the opt-in.
Four facts are reported separately and never inferred from each other: **MQTT connectivity**, **hardware detected** (a real follower is connected; a fake one never counts), **hardware commissioned** (verified profile, matching calibration, no fault) and **physical execution authorized** (this follower is armed locally and MQTT is up). Connecting arms nothing, enables no torque and authorizes no motion; the M2 authorizer still rejects every command unless the operator armed the follower. The Shadow reports `adapterMode=so101_disconnected` when no follower is connected (never `so101_follower`/`fake_follower`), so "the Desktop Edge is online" cannot be mistaken for "a physical SO-101 is present". Disconnect publishes `offline` and clears the opt-in.
Policy is in `iot-policy.js` (pure, unit-tested: `tests/iot-policy.test.cjs`); Edge honesty tests: `edge/tests/test_iot_connectivity_honesty.py`.
