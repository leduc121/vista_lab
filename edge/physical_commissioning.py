"""Physical commissioning of ONE SO-101 follower inside the existing EdgeRuntime (not a new runtime): readiness, operator arming, command authorization, the
cancel-aware executor, safe-stop confirmation, physical telemetry and the physical attestation. Nothing here enables hardware by itself: hardware stays locked until a
person arms it on this machine, and every path below fails closed."""
from __future__ import annotations

import datetime
import logging
import math
import secrets
import threading
import time
from typing import Any

try:
    from edge import physical_attestation
    from edge.physical_executor import Cancelled, PhysicalLessonExecutor
    from edge.physical_profile import JOINTS, PhysicalProfile, load_profile
except ModuleNotFoundError:   # direct source invocation / frozen entry point
    import physical_attestation
    from physical_executor import Cancelled, PhysicalLessonExecutor
    from physical_profile import JOINTS, PhysicalProfile, load_profile

logger = logging.getLogger(__name__)
FOLLOWER_SLOT = "follower-a"
MAX_REMEMBERED_RUNS = 256


def make_safe_stop(strategy: str):
    """Hardware-specific stop strategies; the profile (written by the person who verified the arm) selects one. Not exercised on hardware yet."""
    def hold_position(robot: Any) -> bool:
        observation = robot.get_observation()
        robot.send_action({k: float(v) for k, v in observation.items() if k.endswith(".pos")})
        return True
    def torque_off(robot: Any) -> bool:
        bus = getattr(robot, "bus", None)
        if bus is None or not callable(getattr(bus, "disable_torque", None)): raise RuntimeError("torque_off is not available on this device")
        bus.disable_torque(); return True
    return {"hold_position": hold_position, "torque_off": torque_off}[strategy]


class PhysicalCommissioning:
    def __init__(self, runtime: Any, *, profile_path: Any = None, signer: tuple[str, bytes] | None = None,
                 clock=time.monotonic, sleep=time.sleep, wall=time.time) -> None:
        self.runtime = runtime
        self.profile_path = profile_path
        self.signer = signer
        self.clock, self.sleep, self.wall = clock, sleep, wall
        self._runs: set[str] = set()
        self._order: list[str] = []
        self._lock = threading.RLock()
        self._sequence = 0
        self._active_started: dict[str, int] = {}

    # ---- helpers ------------------------------------------------------------------------------------------------------------------------
    @property
    def follower(self) -> Any:
        return self.runtime.arms[FOLLOWER_SLOT]

    def is_fake(self) -> bool:
        return bool(getattr(getattr(self.follower, "robot", None), "is_fake_follower", False))

    def adapter_mode(self) -> str:
        return "fake_follower" if self.is_fake() else "so101_follower"

    def _profile(self) -> tuple[PhysicalProfile | None, str | None]:
        return load_profile(self.profile_path)

    def _transport(self) -> Any:
        return getattr(self.runtime, "mqtt_transport", None)

    def _robot_identity(self) -> str:
        config = getattr(self.runtime, "_mqtt_config", None)
        if isinstance(config, dict) and isinstance(config.get("robotId"), str): return config["robotId"]
        return f"local:{self.follower.device_id}"

    def armed_for(self, slot: str) -> bool:
        session = self.runtime.safety.armed_session()
        return bool(session and slot == FOLLOWER_SLOT and session["deviceId"] == self.follower.device_id)

    # ---- readiness ----------------------------------------------------------------------------------------------------------------------
    def readiness(self, *, install: bool = True) -> dict[str, Any]:
        reasons: list[str] = []
        safety = self.runtime.safety.status()
        follower = self.follower
        status = follower.status()
        if safety.get("emergencyStopLatched"): reasons.append("estop_latched")
        elif safety.get("fault"): reasons.append(f"fault:{safety['fault']}")
        if not status.get("connected"): reasons.append("follower_not_connected")
        elif not status.get("calibrated"): reasons.append("follower_not_calibrated")
        profile, problem = self._profile()
        if profile is None: reasons.append(problem or "profile_missing")
        else:
            if status.get("deviceId") and profile.device_id != status.get("deviceId"): reasons.append("device_identity_mismatch")
            if not profile.calibration_file_matches(): reasons.append("calibration_changed")
        if install and profile is not None and not reasons: self._install(profile)
        armed = safety.get("armed")
        if safety.get("emergencyStopLatched") or safety.get("fault"): state = "FAULT"
        elif armed: state = "ARMED"
        elif reasons: state = "NOT_COMMISSIONED"
        else: state = "READY"
        fake = self.is_fake()
        return {"state": state, "kind": "MOCK" if fake else "PHYSICAL", "fake": fake, "reasons": reasons, "armed": armed,
                "follower": {"connected": bool(status.get("connected")), "calibrated": bool(status.get("calibrated")), "deviceId": status.get("deviceId"), "port": status.get("port")},
                "profile": {"loaded": profile is not None, "problem": problem, "digest": profile.digest() if profile else None, "arm": profile.arm if profile else None,
                            "verifiedBy": profile.verified_by if profile else None, "safeStop": profile.safe_stop_strategy if profile else None},
                "maxArmSeconds": self.runtime.safety.MAX_ARM_TTL_SECONDS, "lastDisarm": safety.get("lastDisarm"), "hardwareEnabled": bool(safety.get("hardwareEnabled"))}

    def ensure_stop_handler(self) -> None:
        """An e-stop must be able to use the verified stop strategy even when the arm is not READY (disarmed, faulted): install it whenever the profile is valid."""
        profile, _ = self._profile()
        status = self.follower.status()
        if profile is not None and (not status.get("deviceId") or status.get("deviceId") == profile.device_id):
            self.follower.safe_stop_handler = make_safe_stop(profile.safe_stop_strategy)

    def _install(self, profile: PhysicalProfile) -> None:
        """Verified limits and stop strategy are installed into the adapter from the profile (and only from it)."""
        follower = self.follower
        follower.position_limits_rad = {k: tuple(v) for k, v in profile.position_limits_rad.items()}
        follower.velocity_limits_rad = dict(profile.max_velocity_rad_s)
        follower.safe_stop_handler = make_safe_stop(profile.safe_stop_strategy)

    # ---- operator arming ----------------------------------------------------------------------------------------------------------------
    def arm(self, *, ttl_seconds: Any, confirmed: Any) -> dict[str, Any]:
        info = self.readiness()
        if info["state"] != "READY": raise PermissionError(f"physical_not_ready:{','.join(info['reasons']) or info['state']}")
        profile, _ = self._profile()
        assert profile is not None
        transport = self._transport()
        remote = bool(transport is not None and transport.connected.is_set() and getattr(transport, "runtime_kind", "") == "PHYSICAL_ROBOT")
        session = self.runtime.safety.arm_hardware(session_id=secrets.token_hex(8), robot_id=self._robot_identity(), device_id=str(self.follower.device_id),
                                                   calibration_digest=profile.digest(), ttl_seconds=ttl_seconds, confirmed=confirmed is True,
                                                   calibrated=bool(self.follower.status().get("calibrated")), remote=remote)
        self._publish_shadow()
        return {**session, "kind": info["kind"]}

    def disarm(self, reason: str = "operator") -> dict[str, Any]:
        self.cancel_all(f"disarm:{reason}")
        status = self.runtime.safety.disarm_hardware(reason)
        self._publish_shadow()
        return {"armed": None, "state": status["state"], "reason": reason}

    def _publish_shadow(self) -> None:
        transport = self._transport()
        if transport is not None:
            try: transport.publish_shadow_state()
            except Exception: logger.exception("shadow publish after arming change failed")

    # ---- authorization of a cloud command -----------------------------------------------------------------------------------------------
    def authorize_envelope(self, envelope: dict[str, Any]) -> bool:
        safety = self.runtime.safety
        session = safety.armed_session()
        if session is None:
            raise PermissionError("arming_expired" if safety.status().get("lastDisarm") == "arming_expired" else "not_armed")
        payload = envelope.get("payload") or {}
        config = getattr(self.runtime, "_mqtt_config", None) or {}
        if not (envelope.get("robotId") == payload.get("robotId") == session["robotId"] == config.get("robotId")): raise PermissionError("robot_identity_mismatch")
        if session["deviceId"] != self.follower.device_id: raise PermissionError("robot_identity_mismatch")
        run_id = payload.get("runId")
        with self._lock:
            if not isinstance(run_id, str) or run_id in self._runs: raise PermissionError("run_identity_mismatch")
        profile, problem = self._profile()
        if profile is None: raise PermissionError("profile_missing")
        if profile.digest() != session["calibrationDigest"] or not profile.calibration_file_matches(): raise PermissionError("calibration_mismatch")
        info = self.readiness(install=False)
        if info["reasons"]: raise PermissionError("physical_not_ready")
        return True

    # ---- execution ----------------------------------------------------------------------------------------------------------------------
    def _read_rad(self) -> list[float]:
        joints = self.follower.joint_state()["joints"]
        gripper_low, gripper_high = self.follower.position_limits_rad["gripper"]
        values = []
        for name in JOINTS:
            raw = joints[name]
            values.append(gripper_low + (gripper_high - gripper_low) * raw / 100.0 if name == "gripper" else math.radians(raw))
        return values

    def execute(self, envelope: dict[str, Any], cancel: threading.Event) -> dict[str, Any]:
        self.authorize_envelope(envelope)
        profile, _ = self._profile()
        assert profile is not None
        session = self.runtime.safety.armed_session()
        assert session is not None
        payload, command_id = envelope["payload"], envelope["commandId"]
        with self._lock:
            self._runs.add(payload["runId"]); self._order.append(payload["runId"])
            while len(self._order) > MAX_REMEMBERED_RUNS: self._runs.discard(self._order.pop(0))
            self._sequence = 0
        fake = self.is_fake()
        transport = self._transport()
        last_telemetry = {"at": 0.0}
        started = int(time.time() * 1000)

        def send(positions: list[float]) -> None:
            with self._lock: self._sequence += 1; sequence = self._sequence
            self.runtime._physical_action(FOLLOWER_SLOT, positions, sequence, self.wall(), source="MQTT", acquire=False, hardware_authorized=True, robot_id=envelope["robotId"])

        def frame(_positions: list[float]) -> None:
            if transport is None or self.clock() - last_telemetry["at"] < 0.5: return
            last_telemetry["at"] = self.clock()
            try:
                joints = self.follower.joint_state()["joints"]
                observation = {f"{name}.pos": joints[name] for name in JOINTS}
                measured_at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
                transport.publish_physical_telemetry(command_id=command_id, adapter_mode=self.adapter_mode(), observation=observation, measured_at=measured_at)
            except Exception:
                logger.warning("physical telemetry frame dropped")

        executor = PhysicalLessonExecutor(profile, send=send, read_state=self._read_rad, clock=self.clock, sleep=self.sleep,
                                          heartbeat=self.runtime.safety.heartbeat, on_frame=frame)
        try:
            outcome = executor.run(payload["program"]["steps"], cancel)
        except Cancelled:
            raise
        except Exception:
            # any failure while the arm may have been moving: stop it and CONFIRM before reporting; an unconfirmed stop is a latched fault.
            # A run rejected before its first action (plan, pre-flight) never moved the arm, so nothing is sent to it.
            if executor.actions_sent > 0 and not self.stop_run():
                raise RuntimeError("stop_unconfirmed")
            raise
        self._active_started[command_id] = started
        return {**outcome, "physical": {"fake": fake, "armingSessionId": session["sessionId"], "profileDigest": profile.digest(), "startedAtMs": started,
                                        "endedAtMs": int(time.time() * 1000), "calibrationFileSha256": profile.calibration_file_sha256,
                                        "deviceId": str(self.follower.device_id), "arm": profile.arm, "strategy": profile.safe_stop_strategy}}

    # ---- stop ---------------------------------------------------------------------------------------------------------------------------
    def stop_run(self) -> bool:
        """Safe-stop the follower and CONFIRM it stands still. True only when confirmed. Any other outcome latches the e-stop (FAULT) and disarms."""
        confirmed = False
        try:
            profile, _ = self._profile()
            follower = self.follower
            if profile is not None and follower.status().get("connected") and callable(getattr(follower, "safe_stop", None)):
                follower.safe_stop()
                first = self._read_rad(); self.sleep(profile.stop_settle_s); second = self._read_rad()
                confirmed = max(abs(a - b) for a, b in zip(first, second, strict=True)) <= profile.stop_tolerance_rad
        except Exception:
            logger.warning("safe stop could not be confirmed")
            confirmed = False
        if confirmed:
            self.runtime.safety.disarm_hardware("run_stopped")      # no automatic resume: the operator must arm again
            self._publish_shadow()
        else:
            self.runtime._latch_emergency_stop("stop_unconfirmed")    # latches e-stop, disarms, tries the adapter stop once more
            self._publish_shadow()
        return confirmed

    def cancel_all(self, reason: str) -> None:
        transport = self._transport()
        if transport is None: return
        with transport.lock: active = list(transport._active_runs.values())
        for run in active: run["cancel"].set()

    def on_connection_lost(self) -> None:
        """AWS link lost: any run is cancelled (the run thread performs and confirms the stop); a remote-capable arming does not survive the link."""
        session = self.runtime.safety.armed_session()
        self.cancel_all("connection_lost")
        if session and session.get("remote"):
            transport = self._transport()
            busy = bool(transport and transport._active_runs)
            if not busy: self.runtime.safety.disarm_hardware("connection_lost")

    # ---- after the terminal status ------------------------------------------------------------------------------------------------------
    def after_terminal(self, envelope: dict[str, Any], terminal: str, code: str | None, result: Any) -> None:
        transport = self._transport()
        if transport is None: return
        info = result.get("physical") if isinstance(result, dict) else None
        if terminal != "completed" or not info or info.get("fake") or self.signer is None: return    # a fake follower is never signed for
        config = getattr(self.runtime, "_mqtt_config", None) or {}
        body = physical_attestation.build_attestation(device_id=info["deviceId"], calibration_digest=info["profileDigest"], calibration_file_sha256=info["calibrationFileSha256"],
                                                      arm=info["arm"], strategy=info["strategy"], arming_session_id=info["armingSessionId"], steps=result["steps"],
                                                      actions_sent=result["actionsSent"], started_at_ms=info["startedAtMs"], ended_at_ms=info["endedAtMs"])
        fields = physical_attestation.sign(self.signer, command_id=envelope["commandId"], run_id=envelope["payload"]["runId"], robot_id=envelope["robotId"],
                                           runtime_identity=str(config.get("thingName")), attestation=body)
        transport.publish_physical_attestation(fields, command_id=envelope["commandId"])
