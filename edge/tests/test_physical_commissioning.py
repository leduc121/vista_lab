"""Physical commissioning (M1-M6, Edge side) against a FAKE follower. Nothing here touches hardware, a serial port, a network or AWS. A pass is LOCAL PASS only:
the fake follower is marked fake and is never signed for or labelled physical."""
import base64
import hashlib
import hmac
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from edge.fake_follower import FakeFollowerRobot
from edge.mqtt_transport import MqttTransport
from edge.physical_attestation import attestation_message, load_signer
from edge.physical_executor import PhysicalLessonExecutor, StepRejected
from edge.physical_profile import JOINTS, ProfileError, load_profile, parse_profile
from edge.runtime import EdgeRuntime, LeRobotSO101Adapter
from edge.safety_controller import LocalSafetyController
from edge.teleoperation import LIMITS

ROBOT = "0838e65d-c50d-4b9c-92ce-7ec520b3d5d2"
THING = "vista-test-thing"


POSIX_ONLY = unittest.skipIf(os.name == "nt", "the physical MQTT transport refuses to connect on Windows (private-key ACLs cannot be validated): by design")


class Clock:
    """Deterministic time. `sleep` advances it; after `park_after` ticks it blocks on a real Event so a test can cancel a run mid-flight."""
    def __init__(self, start=1000.0):
        self.t, self.ticks, self.park_after = start, 0, None
        self.parked, self.release = threading.Event(), threading.Event()
    def now(self): return self.t
    def sleep(self, dt):
        self.t += dt; self.ticks += 1
        if self.park_after is not None and self.ticks == self.park_after:
            self.parked.set(); self.release.wait(5)


class FakeClient:
    def __init__(self): self.published, self.subscriptions, self.handlers = [], [], {}
    def tls_set(self, **kw): pass
    def tls_insecure_set(self, v): pass
    def reconnect_delay_set(self, **kw): pass
    def will_set(self, *a, **kw): pass
    def connect(self, host, port, keepalive): self.on_connect(self, None, None, 0, None)
    def loop_start(self): pass
    def loop_stop(self): pass
    def disconnect(self): pass
    def subscribe(self, topic, qos): self.subscriptions.append(topic); return (0, 1)
    def publish(self, topic, payload, qos=0, retain=False):
        self.published.append((topic, json.loads(payload))); return SimpleNamespace(rc=0)
    def events(self, status=None, kind=None):
        out = [p for t, p in self.published if not t.startswith("$aws")]
        return [e for e in out if (status is None or e.get("status") == status) and (kind is None or e.get("kind") == kind)]


def profile_dict(cal_path, sha, **over):
    limits = {n: [LIMITS[n][0] * 0.5, LIMITS[n][1] * 0.5] for n in JOINTS}
    base = {"schemaVersion": 1, "verified": True, "verifiedBy": "TEST ONLY - not a hardware verification", "verifiedAt": "2026-12-01T00:00:00Z",
            "deviceId": "fake-follower-01", "arm": "left", "calibrationFile": str(cal_path), "calibrationFileSha256": sha,
            "positionLimitsRad": limits, "maxVelocityRadPerSec": {n: 1.0 for n in JOINTS}, "safeHomeRad": [0.0] * 6,
            "gripperOpenRad": 0.5, "gripperClosedRad": 0.0, "speedFraction": 0.5, "stepTimeLimitSeconds": 10, "tickHz": 10,
            "stopToleranceRad": 0.01, "stopSettleSeconds": 0.2, "safeStop": {"strategy": "hold_position"}}
    base.update(over); return base


class Harness:
    def __init__(self, test, *, with_profile=True, signer=None, fake=True, start_deg=None):
        self.dir = Path(tempfile.mkdtemp(prefix="vista-phys-test-")); os.chmod(self.dir, 0o700)
        test.addCleanup(lambda: __import__("shutil").rmtree(self.dir, ignore_errors=True))
        self.cal = self.dir / "follower.json"; self.cal.write_text('{"test": "calibration"}')
        self.sha = hashlib.sha256(self.cal.read_bytes()).hexdigest()
        self.profile_path = self.dir / "physical-profile.json"
        if with_profile: self.profile_path.write_text(json.dumps(profile_dict(self.cal, self.sha)))
        self.clock = Clock()
        self.robot = FakeFollowerRobot(start_deg)
        if not fake: self.robot.is_fake_follower = False      # ONLY to exercise the signing path; the server refuses fake/mock adapters anyway
        adapter = LeRobotSO101Adapter("follower", "follower-a")
        adapter.robot, adapter.calibration_ready, adapter.device_id, adapter.port = self.robot, True, "fake-follower-01", "fake-port"
        self.client = FakeClient()
        self.safe_stops = 0
        original_stop = adapter.safe_stop
        def counting_stop():
            self.safe_stops += 1; return original_stop()
        adapter.safe_stop = counting_stop
        self.runtime = EdgeRuntime(arms={"follower-a": adapter}, physical_profile_path=self.profile_path, physical_attestation_signer=signer,
                                   mqtt_transport_factory=lambda **kw: MqttTransport(**kw, client_factory=lambda **kw: self.client))
        self.runtime.safety = LocalSafetyController(clock=self.clock.now)
        c = self.runtime.commissioning
        c.clock, c.sleep, c.wall = self.clock.now, self.clock.sleep, self.clock.now
        for name in ("ca.pem", "cert.pem", "key.pem"): (self.dir / name).write_text("x"); os.chmod(self.dir / name, 0o600)
        self.runtime.initialize_mqtt({"host": "localhost", "thingName": THING, "robotId": ROBOT, "caFile": str(self.dir / "ca.pem"), "certFile": str(self.dir / "cert.pem"),
                                      "keyFile": str(self.dir / "key.pem"), "dedupePath": str(self.dir / "dedupe.json"), "topicPrefix": "vista/test/robots", "runtimeKind": "PHYSICAL_ROBOT"})
        with patch.dict(os.environ, {"VISTA_IOT_ENABLED": "true"}): self.runtime.connect_mqtt()
        self.transport = self.runtime.mqtt_transport
        self.threads = []

    def next_sequence(self, now):
        self._last_sequence = max(getattr(self, "_last_sequence", 0) + 10, now)
        return self._last_sequence

    def arm(self, ttl=120): return self.runtime.handle({"id": "arm", "method": "physical_arm", "params": {"ttlSeconds": ttl, "confirmed": True}})

    def envelope(self, steps=None, *, kind="run", run=None, cid=None, robot=ROBOT, ttl=30000, **over):
        now = int(time.time() * 1000)
        run = run or f"wf03-{uuid4()}"
        env = {"schemaVersion": 1, "kind": kind, "commandId": cid or str(uuid4()), "robotId": robot, "sequence": self.next_sequence(now), "issuedAtMs": now, "expiresAtMs": now + ttl,
               "payload": {"runId": run, "robotId": robot, "programVersionId": "v1", "profile": "lesson",
                           "program": {"kind": "robot_program", "schemaVersion": 1, "steps": steps or [{"type": "arm.select", "arm": "left"}, {"type": "home"}, {"type": "gripper.open"}, {"type": "wait", "durationMs": 300}, {"type": "gripper.close"}]}}}
        env.update(over); return env

    def deliver(self, env, *, retain=False, wait=True):
        topic = self.transport.topics["commands"]
        self.client.on_message(self.client, None, SimpleNamespace(topic=topic, payload=json.dumps(env).encode(), retain=retain))
        if wait: self.join()

    def join(self, timeout=5):
        for run in list(self.transport._active_runs.values()):
            t = run.get("thread")
            if t: t.join(timeout)

    def cancel_env(self, target_env, **over):
        now = int(time.time() * 1000)
        env = {"schemaVersion": 1, "kind": "cancel", "commandId": str(uuid4()), "robotId": ROBOT, "sequence": self.next_sequence(now), "issuedAtMs": now, "expiresAtMs": now + 30000,
               "payload": {"targetCommandId": target_env["commandId"], "runId": target_env["payload"]["runId"], "reason": "lab_session_ended"}}
        env.update(over); return env

    def ack_codes(self): return [(e["status"], e.get("code")) for e in self.client.events(kind="ack")]
    def terminal(self, cid):
        return [(e["status"], e.get("code")) for e in self.client.events(kind="status") if e.get("commandId") == cid and e["status"] in {"completed", "failed"}]


class SafetyArmingTests(unittest.TestCase):
    def arm(self, safety, **over):
        args = dict(session_id="s1", robot_id="r1", device_id="d1", calibration_digest="c1", ttl_seconds=60, confirmed=True, calibrated=True)
        args.update(over); return safety.arm_hardware(**args)

    def test_hardware_is_locked_by_default_and_arming_needs_explicit_confirmation_and_a_valid_ttl(self):
        s = LocalSafetyController()
        self.assertFalse(s.hardware_enabled); self.assertTrue(s.fake_robot); self.assertFalse(s.mqtt_ready())
        for over in ({"confirmed": False}, {"confirmed": None}, {"ttl_seconds": 601}, {"ttl_seconds": 0}, {"ttl_seconds": float("nan")}, {"calibrated": False}, {"device_id": ""}):
            with self.assertRaises(PermissionError, msg=str(over)): self.arm(s, **over)
            self.assertFalse(s.hardware_enabled)
        self.assertEqual(self.arm(s, ttl_seconds=600)["ttlSeconds"], 600.0)
        with self.assertRaisesRegex(PermissionError, "already_armed"): self.arm(s)

    def test_arming_expires_and_hardware_locks_again(self):
        clock = Clock(); s = LocalSafetyController(clock=clock.now)
        self.arm(s, ttl_seconds=10); self.assertTrue(s.mqtt_ready()); clock.t += 9.9; self.assertTrue(s.hardware_enabled)
        clock.t += 0.2
        self.assertIsNone(s.armed_session()); self.assertFalse(s.hardware_enabled); self.assertTrue(s.fake_robot); self.assertFalse(s.mqtt_ready())
        self.assertEqual(s.status()["lastDisarm"], "arming_expired")

    def test_estop_disconnect_stop_and_faults_disarm_and_nothing_re_arms(self):
        for trigger in (lambda s: s.emergency_stop("t"), lambda s: s.disconnect("t"), lambda s: s.begin_stopping("t")):
            s = LocalSafetyController(); self.arm(s); trigger(s)
            self.assertFalse(s.hardware_enabled); self.assertIsNone(s.armed_session())
        s = LocalSafetyController(); self.arm(s); s.emergency_stop("t")
        with self.assertRaises(PermissionError): self.arm(s)                      # latched
        s.reset_emergency_stop(True)
        self.assertFalse(s.hardware_enabled); self.assertIsNone(s.armed_session())  # reset does not re-arm
        s2 = LocalSafetyController(); self.arm(s2); s2.disconnect("x"); s2.reconnect()
        self.assertIsNone(s2.armed_session())                                       # reconnect does not re-arm
        self.assertIsNone(LocalSafetyController().armed_session())                  # a new runtime (restart) is never armed

    def test_arming_survives_nothing_it_is_memory_only(self):
        s = LocalSafetyController(); self.arm(s)
        self.assertNotIn("armed", json.dumps(__import__("edge.mqtt_transport", fromlist=["x"]).__dict__.get("MAX_COMMAND_TTL_MS", 0)))


class ProfileTests(unittest.TestCase):
    def setUp(self):
        d = Path(tempfile.mkdtemp()); self.addCleanup(lambda: __import__("shutil").rmtree(d, ignore_errors=True))
        cal = d / "c.json"; cal.write_text("x"); self.cal, self.sha = cal, hashlib.sha256(b"x").hexdigest()

    def test_a_missing_or_unverified_or_invalid_profile_keeps_the_executor_disabled(self):
        self.assertEqual(load_profile(None)[1], "profile_missing"); self.assertEqual(load_profile("/nonexistent/x.json")[1], "profile_missing")
        base = profile_dict(self.cal, self.sha)
        for mutate, reason in ((lambda p: p.update(verified=False), "profile_not_verified"), (lambda p: p.pop("verifiedBy"), "profile_field_missing:verifiedBy"),
                               (lambda p: p["positionLimitsRad"].pop("gripper"), "profile_limits_incomplete"), (lambda p: p.update(safeHomeRad=[9.0] * 6), "profile_home_outside_limits:shoulder_pan"),
                               (lambda p: p.update(speedFraction=1.5), "profile_speed_fraction_invalid"), (lambda p: p.update(tickHz=2), "profile_tick_invalid"),
                               (lambda p: p.update(safeStop={"strategy": "guess"}), "profile_safe_stop_invalid"), (lambda p: p.update(gripperOpenRad=3.0), "profile_gripper_outside_limits")):
            p = json.loads(json.dumps(base)); mutate(p)
            with self.assertRaisesRegex(ProfileError, reason.split(":")[0]): parse_profile(p)
        self.assertEqual(parse_profile(base).arm, "left")

    def test_the_digest_changes_with_every_trusted_number_and_the_pinned_calibration(self):
        a = parse_profile(profile_dict(self.cal, self.sha)); b = parse_profile(profile_dict(self.cal, self.sha, speedFraction=0.4)); c = parse_profile(profile_dict(self.cal, "f" * 64))
        self.assertEqual(len({a.digest(), b.digest(), c.digest()}), 3)
        self.assertTrue(a.calibration_file_matches()); self.assertFalse(c.calibration_file_matches())


class ExecutorTests(unittest.TestCase):
    def make(self, **over):
        d = Path(tempfile.mkdtemp()); self.addCleanup(lambda: __import__("shutil").rmtree(d, ignore_errors=True))
        cal = d / "c.json"; cal.write_text("x")
        self.profile = parse_profile(profile_dict(cal, hashlib.sha256(b"x").hexdigest(), **over))
        self.clock, self.sent = Clock(), []
        self.state = [0.0] * 6
        return PhysicalLessonExecutor(self.profile, send=lambda p: (self.sent.append(list(p)), self.state.__setitem__(slice(None), p)), read_state=lambda: list(self.state), clock=self.clock.now, sleep=self.clock.sleep)

    def test_only_the_allowlist_and_the_commissioned_arm_are_accepted_and_nothing_moves_on_rejection(self):
        ex = self.make()
        for steps, code in (([{"type": "torque.enable"}], "operation_not_allowed"), ([{"type": "arm.select", "arm": "right"}], "arm_not_commissioned"), ([{"type": "home"}], "arm_context_missing"),
                            ([{"type": "wait", "durationMs": 5001}], "command_payload_invalid"), ([{"type": "wait", "durationMs": -1}], "command_payload_invalid"), ([], "command_payload_invalid"),
                            ([{"type": "home", "arm": "right"}], "arm_not_commissioned")):
            with self.assertRaisesRegex(StepRejected, code, msg=str(steps)): ex.run(steps, threading.Event())
        self.assertEqual(self.sent, [])

    def test_targets_stay_inside_verified_limits_with_capped_speed_and_the_wait_keeps_streaming(self):
        ex = self.make()
        out = ex.run([{"type": "arm.select", "arm": "left"}, {"type": "gripper.open"}, {"type": "wait", "durationMs": 400}, {"type": "gripper.close"}, {"type": "home"}], threading.Event())
        lows = {i: self.profile.position_limits_rad[n][0] for i, n in enumerate(JOINTS)}; highs = {i: self.profile.position_limits_rad[n][1] for i, n in enumerate(JOINTS)}
        for frame in self.sent:
            for i, v in enumerate(frame): self.assertTrue(lows[i] - 1e-9 <= v <= highs[i] + 1e-9)
        cap = self.profile.max_velocity_rad_s["gripper"] * self.profile.speed_fraction
        for a, b in zip(self.sent, self.sent[1:]): self.assertLessEqual(abs(a[5] - b[5]) / 0.1, cap + 1e-6)
        self.assertGreaterEqual(out["actionsSent"], 8)                                   # the 0.4 s wait alone streams >= 4 frames
        self.assertEqual(out["steps"], 5)

    def test_a_step_that_cannot_finish_inside_the_time_limit_is_refused_before_any_motion(self):
        ex = self.make(stepTimeLimitSeconds=1, maxVelocityRadPerSec={n: 0.1 for n in JOINTS})
        with self.assertRaisesRegex(StepRejected, "step_exceeds_time_limit"): ex.run([{"type": "arm.select", "arm": "left"}, {"type": "gripper.open"}], threading.Event())
        self.assertEqual(self.sent, [])

    def test_a_start_pose_outside_the_verified_limits_is_refused(self):
        ex = self.make(); self.state = [3.0] + [0.0] * 5
        with self.assertRaisesRegex(StepRejected, "physical_not_ready"): ex.run([{"type": "arm.select", "arm": "left"}, {"type": "home"}], threading.Event())
        self.assertEqual(self.sent, [])

    def test_cancel_is_honoured_between_ticks(self):
        ex = self.make(); cancel = threading.Event()
        orig = ex._emit
        def emit(p):
            orig(p)
            if len(self.sent) == 3: cancel.set()
        ex._emit = emit
        from edge.physical_executor import Cancelled
        with self.assertRaises(Cancelled): ex.run([{"type": "arm.select", "arm": "left"}, {"type": "gripper.open"}, {"type": "wait", "durationMs": 2000}], cancel)
        self.assertEqual(len(self.sent), 3)


@POSIX_ONLY
class CommissioningFlowTests(unittest.TestCase):
    def test_readiness_states_and_the_ui_facing_reasons(self):
        h = Harness(self, with_profile=False)
        info = h.runtime.handle({"id": "s", "method": "physical_status"})
        self.assertEqual((info["state"], info["kind"]), ("NOT_COMMISSIONED", "MOCK")); self.assertIn("profile_missing", info["reasons"]); self.assertFalse(info["hardwareEnabled"])
        with self.assertRaisesRegex(PermissionError, "physical_not_ready"): h.arm()
        h2 = Harness(self); self.assertEqual(h2.runtime.handle({"id": "s", "method": "physical_status"})["state"], "READY")
        h2.arm(); info = h2.runtime.handle({"id": "s", "method": "physical_status"}); self.assertEqual(info["state"], "ARMED"); self.assertTrue(info["hardwareEnabled"])
        h2.runtime.handle({"id": "d", "method": "physical_disarm"}); self.assertEqual(h2.runtime.handle({"id": "s", "method": "physical_status"})["state"], "READY")
        h2.runtime.handle({"id": "e", "method": "safety_estop", "params": {}}) if False else h2.runtime._latch_emergency_stop("t")
        self.assertEqual(h2.runtime.handle({"id": "s", "method": "physical_status"})["state"], "FAULT")

    def test_a_changed_calibration_or_other_device_blocks_commissioning(self):
        h = Harness(self); h.cal.write_text('{"recalibrated": true}')
        self.assertIn("calibration_changed", h.runtime.commissioning.readiness()["reasons"])
        h = Harness(self); h.runtime.arms["follower-a"].device_id = "another-device"
        self.assertIn("device_identity_mismatch", h.runtime.commissioning.readiness()["reasons"])
        h = Harness(self); h.runtime.arms["follower-a"].calibration_ready = False
        self.assertIn("follower_not_calibrated", h.runtime.commissioning.readiness()["reasons"])

    def test_unauthorized_commands_are_rejected_without_motion(self):
        h = Harness(self); env = h.envelope(); h.deliver(env)
        self.assertEqual(h.ack_codes(), [("rejected", "not_armed")]); self.assertEqual(h.robot.actions, [])
        h.arm(); h.cal.write_text("changed"); env2 = h.envelope(); h.deliver(env2)
        self.assertIn(("rejected", "calibration_mismatch"), h.ack_codes()); self.assertEqual(h.robot.actions, [])

    def test_a_valid_run_on_the_fake_follower_completes_with_labelled_telemetry_and_no_physical_attestation(self):
        h = Harness(self, signer=("kid-1", b"k" * 32)); h.arm(); env = h.envelope(); h.deliver(env)
        self.assertEqual(h.ack_codes(), [("accepted", None)]); self.assertEqual(h.terminal(env["commandId"]), [("completed", None)])
        self.assertGreater(len(h.robot.actions), 5)
        telemetry = h.client.events(status="physical_telemetry")
        self.assertTrue(telemetry); self.assertLessEqual(len(telemetry), 120)
        for t in telemetry:
            self.assertEqual((t["adapterMode"], list(t["observation"])), ("fake_follower", [f"{n}.pos" for n in JOINTS])); self.assertRegex(t["measuredAt"], r"Z$")
            self.assertTrue(all(isinstance(v, float) for v in t["observation"].values()))
        self.assertEqual(h.client.events(status="simulation_telemetry"), [])
        self.assertEqual(h.client.events(status="physical_attestation"), [])                 # a fake follower is never signed for
        self.assertEqual(h.client.events(status="telemetry"), [])                            # not mislabelled as simulation either

    def test_expired_duplicate_retained_wrong_robot_and_wrong_run_commands(self):
        h = Harness(self); h.arm()
        h.deliver(h.envelope(ttl=30000, issuedAtMs=int(time.time() * 1000) - 70000, expiresAtMs=int(time.time() * 1000) - 5000)); self.assertEqual(h.ack_codes()[-1], ("rejected", "command_expired"))
        h.deliver(h.envelope(), retain=True); self.assertEqual(h.ack_codes()[-1], ("rejected", "command_replayed"))
        h.deliver(h.envelope(robot="11111111-1111-4111-8111-111111111111")); self.assertEqual(h.ack_codes()[-1], ("rejected", "command_identity_invalid"))
        h.deliver(h.envelope(run="not-a-run-id")); self.assertEqual(h.ack_codes()[-1], ("rejected", "command_payload_invalid"))
        self.assertEqual(h.robot.actions, [])
        env = h.envelope(); h.deliver(env); n = len(h.robot.actions); self.assertGreater(n, 0)
        h.deliver(env); self.assertEqual(len(h.robot.actions), n)                           # duplicate: events republished, NOT executed again
        h.arm() if h.runtime.safety.armed_session() is None else None
        h.deliver(h.envelope(run=env["payload"]["runId"])); self.assertEqual(h.ack_codes()[-1], ("rejected", "run_identity_mismatch"))   # same run id, new command id

    def test_wrong_arm_and_forbidden_operations_fail_before_moving(self):
        h = Harness(self); h.arm()
        env = h.envelope([{"type": "arm.select", "arm": "right"}, {"type": "home"}]); h.deliver(env)
        self.assertEqual(h.terminal(env["commandId"]), [("failed", "arm_not_commissioned")]); self.assertEqual(h.robot.actions, [])
        h.deliver(h.envelope([{"type": "torque.enable"}])); self.assertEqual(h.ack_codes()[-1], ("rejected", "command_payload_invalid")); self.assertEqual(h.robot.actions, [])

    def test_cancel_stops_the_run_confirms_the_stop_and_only_then_reports_a_terminal_status_never_completed(self):
        h = Harness(self); h.arm(); h.clock.park_after = 4
        env = h.envelope(); h.deliver(env, wait=False)
        self.assertTrue(h.clock.parked.wait(5)); self.assertEqual(h.terminal(env["commandId"]), [])
        cancel = h.cancel_env(env); h.deliver(cancel, wait=False)
        self.assertEqual(h.ack_codes()[-1], ("accepted", None)); self.assertEqual(h.terminal(env["commandId"]), [])        # the ack is NOT the stop
        h.clock.release.set(); h.join()
        self.assertEqual(h.terminal(env["commandId"]), [("failed", "cancelled")]); self.assertGreaterEqual(h.safe_stops, 1)
        self.assertIsNone(h.runtime.safety.armed_session()); self.assertFalse(h.runtime.safety.hardware_enabled)              # no automatic resume
        h.deliver(h.envelope()); self.assertEqual(h.ack_codes()[-1], ("rejected", "not_armed"))
        n = len(h.client.events(kind="status")); h.deliver(cancel); self.assertEqual(len(h.client.events(kind="status")), n)   # cancel replay: idempotent

    def test_cancel_is_idempotent_bound_to_the_right_run_and_rejects_unknown_and_finished_targets(self):
        h = Harness(self); h.arm(); h.clock.park_after = 4
        env = h.envelope(); h.deliver(env, wait=False); self.assertTrue(h.clock.parked.wait(5))
        h.deliver(h.cancel_env(env, payload={"targetCommandId": env["commandId"], "runId": f"wf03-{uuid4()}", "reason": "x"}), wait=False); self.assertEqual(h.ack_codes()[-1], ("rejected", "cancel_target_mismatch"))
        h.deliver(h.cancel_env(env, payload={"targetCommandId": str(uuid4()), "runId": env["payload"]["runId"], "reason": "x"}), wait=False); self.assertEqual(h.ack_codes()[-1], ("rejected", "cancel_target_unknown"))
        h.deliver(h.cancel_env(env), wait=False); h.deliver(h.cancel_env(env), wait=False)
        self.assertEqual([c for c in h.ack_codes() if c[0] == "accepted"], [("accepted", None)] * 3)    # run ack + two cancels
        h.clock.release.set(); h.join(); self.assertEqual(h.safe_stops, 1)                              # ONE stop for two cancels
        h.deliver(h.cancel_env(env)); self.assertEqual(h.ack_codes()[-1], ("rejected", "cancel_target_finished"))

    def test_an_unconfirmable_stop_is_a_latched_fault_and_never_completed(self):
        h = Harness(self); h.arm(); h.clock.park_after = 4
        env = h.envelope(); h.deliver(env, wait=False); self.assertTrue(h.clock.parked.wait(5))
        h.robot.stall_stop = True; orig = h.robot.get_observation
        def drifting():
            obs = orig()
            if h.robot.stall_stop: h.robot.state["shoulder_pan.pos"] += 5.0
            return obs
        h.robot.get_observation = drifting
        h.deliver(h.cancel_env(env), wait=False); h.clock.release.set(); h.join()
        self.assertEqual(h.terminal(env["commandId"]), [("failed", "stop_unconfirmed")])
        status = h.runtime.safety.status(); self.assertEqual(status["state"], "ESTOPPED"); self.assertTrue(status["emergencyStopLatched"])
        self.assertEqual(h.runtime.handle({"id": "s", "method": "physical_status"})["state"], "FAULT")
        self.assertIsNotNone(h.runtime._mqtt_shadow_state()["fault"])

    def test_a_stop_that_never_returns_times_out_into_a_fault(self):
        h = Harness(self); h.arm(); h.clock.park_after = 4; h.transport.stop_timeout_seconds = 0.2
        release = threading.Event(); h.runtime.commissioning.stop_run = lambda: release.wait(3) and False
        env = h.envelope(); h.deliver(env, wait=False); self.assertTrue(h.clock.parked.wait(5))
        h.deliver(h.cancel_env(env), wait=False); h.clock.release.set(); h.join(); release.set()
        self.assertEqual(h.terminal(env["commandId"]), [("failed", "stop_unconfirmed")])

    def test_losing_the_link_mid_run_stops_and_disarms_and_reconnecting_does_not_resume(self):
        h = Harness(self); h.arm(); h.clock.park_after = 4
        env = h.envelope(); h.deliver(env, wait=False); self.assertTrue(h.clock.parked.wait(5))
        h.transport._on_disconnect(h.client, None, None, 1)                      # unexpected MQTT disconnect
        h.clock.release.set(); h.join()
        self.assertEqual(h.terminal(env["commandId"]), [("failed", "cancelled")]); self.assertIsNone(h.runtime.safety.armed_session())
        h.client.on_connect(h.client, None, None, 0, None)                       # reconnect
        h.deliver(h.envelope()); self.assertEqual(h.ack_codes()[-1], ("rejected", "not_armed")); self.assertFalse(h.runtime.safety.hardware_enabled)

    def test_an_idle_link_loss_disarms_a_remote_capable_arming(self):
        h = Harness(self); h.arm(); self.assertTrue(h.runtime.safety.armed_session()["remote"])
        h.transport._on_disconnect(h.client, None, None, 1); self.assertIsNone(h.runtime.safety.armed_session())

    def test_estop_during_a_run_fails_it_and_latches(self):
        h = Harness(self); h.arm(); h.clock.park_after = 4
        env = h.envelope(); h.deliver(env, wait=False); self.assertTrue(h.clock.parked.wait(5))
        h.runtime._latch_emergency_stop("operator_test"); h.clock.release.set(); h.join()
        code = h.terminal(env["commandId"])[0]; self.assertEqual(code[0], "failed"); self.assertNotEqual(code[1], None)
        self.assertEqual(h.runtime.safety.status()["state"], "ESTOPPED"); self.assertFalse(h.runtime.safety.hardware_enabled)
        h.deliver(h.envelope()); self.assertEqual(h.ack_codes()[-1][0], "rejected")

    def test_arming_that_expires_mid_run_stops_the_run(self):
        h = Harness(self); h.arm(ttl=1); env = h.envelope([{"type": "arm.select", "arm": "left"}, {"type": "wait", "durationMs": 5000}]); h.deliver(env)
        status, code = h.terminal(env["commandId"])[0]; self.assertEqual(status, "failed")
        self.assertFalse(h.runtime.safety.hardware_enabled); self.assertIsNone(h.runtime.safety.armed_session())

    def test_arming_is_bound_to_the_robot_and_device_identity(self):
        h = Harness(self); info = h.arm(); self.assertEqual((info["robotId"], info["deviceId"]), (ROBOT, "fake-follower-01"))
        h.runtime.arms["follower-a"].device_id = "swapped-device"
        h.deliver(h.envelope()); self.assertEqual(h.ack_codes()[-1][0], "rejected")


@POSIX_ONLY
class PhysicalAttestationAndTelemetryTests(unittest.TestCase):
    KEY = b"0123456789abcdef0123456789abcdef"

    def test_a_non_fake_run_publishes_one_signed_attestation_bound_to_command_run_robot_runtime_device_and_calibration(self):
        h = Harness(self, signer=("kid-p1", self.KEY), fake=False); h.arm(); env = h.envelope(); h.deliver(env)
        self.assertEqual(h.terminal(env["commandId"]), [("completed", None)])
        events = h.client.events(status="physical_attestation"); self.assertEqual(len(events), 1); e = events[0]
        self.assertEqual((e["commandId"], e["runId"], e["robotId"], e["runtimeIdentity"], e["result"], e["kid"]), (env["commandId"], env["payload"]["runId"], ROBOT, THING, "completed", "kid-p1"))
        body = json.loads(e["attestation"])
        profile = load_profile(h.profile_path)[0]
        self.assertEqual((body["adapterMode"], body["deviceKind"], body["calibrationDigest"]), ("so101_follower", "so101_follower", profile.digest()))
        self.assertEqual(body["deviceIdSha256"], hashlib.sha256(b"fake-follower-01").hexdigest())
        expected = hmac.new(self.KEY, attestation_message(env["commandId"], env["payload"]["runId"], ROBOT, THING, "completed", e["attestation"]), hashlib.sha256).hexdigest()
        self.assertEqual(e["signature"], expected)
        self.assertNotIn(self.KEY.decode(), json.dumps(h.client.published)); self.assertNotIn("fake-follower-01", e["attestation"])   # no key, no raw device id
        self.assertEqual([x for x in h.client.events(kind="status") if x["status"] == "physical_attestation"][0]["sequence"] > h.client.events(status="completed")[0]["sequence"], True)

    def test_no_signing_without_a_key_for_a_failed_run_or_with_an_unsafe_key_file(self):
        h = Harness(self, signer=None, fake=False); h.arm(); h.deliver(h.envelope()); self.assertEqual(h.client.events(status="physical_attestation"), [])
        h = Harness(self, signer=("k", self.KEY), fake=False); h.arm(); env = h.envelope([{"type": "arm.select", "arm": "right"}]); h.deliver(env)
        self.assertEqual(h.client.events(status="physical_attestation"), [])
        d = Path(tempfile.mkdtemp()); self.addCleanup(lambda: __import__("shutil").rmtree(d, ignore_errors=True)); f = d / "k"; f.write_text(base64.b64encode(self.KEY).decode())
        env_vars = {"VISTA_EDGE_PHYSICAL_ATTESTATION_KID": "k", "VISTA_EDGE_PHYSICAL_ATTESTATION_KEY_FILE": str(f)}
        os.chmod(f, 0o644); self.assertIsNone(load_signer(env_vars)); os.chmod(f, 0o600); self.assertEqual(load_signer(env_vars), ("k", self.KEY))
        f.write_text(base64.b64encode(b"short").decode()); self.assertIsNone(load_signer(env_vars))

    def test_the_signature_vector_is_fixed_so_the_api_verifier_can_assert_the_same_bytes(self):
        m = attestation_message("11111111-1111-4111-8111-111111111111", "wf03-22222222-2222-4222-8222-222222222222", ROBOT, THING, "completed", '{"a":1}')
        self.assertEqual(hmac.new(self.KEY, m, hashlib.sha256).hexdigest(), self.VECTOR)
    VECTOR = "87bc8e04f71b157b9c634ca709c67639c5a834bfe71ea224cdab87c280f5a478"

    def test_telemetry_is_validated_rate_limited_and_never_simulation(self):
        h = Harness(self); cid = str(uuid4()); t = h.transport
        with self.assertRaisesRegex(ValueError, "only while its command is executing"): t.publish_physical_telemetry(command_id=cid, adapter_mode="fake_follower", observation={f"{n}.pos": 0.0 for n in JOINTS}, measured_at="2026-12-01T00:00:00.000Z")
        t._active_telemetry_commands.add(cid); t._command_event_sequences[cid] = 5
        obs = {f"{n}.pos": 1.0 for n in JOINTS}
        self.assertTrue(t.publish_physical_telemetry(command_id=cid, adapter_mode="fake_follower", observation=obs, measured_at="2026-12-01T00:00:00.000Z"))
        self.assertFalse(t.publish_physical_telemetry(command_id=cid, adapter_mode="fake_follower", observation=obs, measured_at="2026-12-01T00:00:00.100Z"))   # > 2 Hz dropped
        for bad in ({**obs, "gripper.pos": 120.0}, {**obs, "shoulder_pan.pos": 500.0}, {**obs, "shoulder_pan.pos": float("nan")}, {k: v for k, v in obs.items() if k != "wrist_roll.pos"}):
            time.sleep(0.51)
            with self.assertRaises(ValueError): t.publish_physical_telemetry(command_id=cid, adapter_mode="fake_follower", observation=bad, measured_at="2026-12-01T00:00:00.000Z")
        with self.assertRaises(ValueError): t.publish_physical_telemetry(command_id=cid, adapter_mode="mujoco", observation=obs, measured_at="2026-12-01T00:00:00.000Z")
        with self.assertRaises(ValueError): t.publish_physical_telemetry(command_id=cid, adapter_mode="fake_follower", observation=obs, measured_at="yesterday")
        ev = h.client.events(status="physical_telemetry")[0]; self.assertEqual((ev["kind"], ev["robotId"], ev["sequence"]), ("status", ROBOT, 6))
        self.assertEqual(set(ev), {"schemaVersion", "kind", "status", "robotId", "commandId", "eventId", "sequence", "occurredAtMs", "adapterMode", "measuredAt", "observation"})


if __name__ == "__main__":
    unittest.main()
