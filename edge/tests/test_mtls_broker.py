"""Physical-transport scenarios over REAL mutual TLS against a LOCAL mosquitto (loopback only), with a FAKE follower and throw-away test certificates.
Never contacts AWS. Skipped unless VISTA_MTLS_BROKER_TESTS=1 and docker is available:
    VISTA_MTLS_BROKER_TESTS=1 python -m unittest edge.tests.test_mtls_broker
It needs port 127.0.0.1:8883 free and the image eclipse-mosquitto:2."""
import hashlib
import json
import os
import shutil
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

ENABLED = os.environ.get("VISTA_MTLS_BROKER_TESTS") == "1" and shutil.which("docker") and shutil.which("openssl")


@unittest.skipUnless(ENABLED, "set VISTA_MTLS_BROKER_TESTS=1 (needs docker, openssl, eclipse-mosquitto:2, free port 8883)")
class MtlsBrokerTests(unittest.TestCase):
    NAME = "vista-test-mtls-broker"

    @classmethod
    def setUpClass(cls):
        import paho.mqtt.client as mqtt
        cls.mqtt = mqtt
        cls.dir = Path(tempfile.mkdtemp(prefix="vista-mtls-")); os.chmod(cls.dir, 0o755)
        c = cls.dir
        def sh(*args): subprocess.run(args, cwd=c, check=True, capture_output=True)
        sh("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=vista-test-ca")
        (c / "san.ext").write_text("subjectAltName=DNS:localhost,IP:127.0.0.1\n")
        for name, cn, ext in (("server", "localhost", True), ("device", "vista-test-thing", False), ("tester", "tester", False)):
            sh("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", f"{name}.key", "-out", f"{name}.csr", "-subj", f"/CN={cn}")
            args = ["openssl", "x509", "-req", "-in", f"{name}.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", f"{name}.pem", "-days", "2"]
            if ext: args += ["-extfile", "san.ext"]
            sh(*args)
        for f in c.glob("*.key"): os.chmod(f, 0o644)
        (c / "mosquitto.conf").write_text("listener 8883 0.0.0.0\ncafile /m/ca.pem\ncertfile /m/server.pem\nkeyfile /m/server.key\nrequire_certificate true\ntls_version tlsv1.2\nallow_anonymous true\npersistence false\n")
        cls.start_broker()

    @classmethod
    def start_broker(cls):
        subprocess.run(["docker", "rm", "-f", cls.NAME], capture_output=True)
        subprocess.run(["docker", "run", "-d", "--name", cls.NAME, "-p", "127.0.0.1:8883:8883", "-v", f"{cls.dir}:/m:ro", "eclipse-mosquitto:2", "mosquitto", "-c", "/m/mosquitto.conf"], check=True, capture_output=True)
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                import socket; socket.create_connection(("127.0.0.1", 8883), 1).close(); return
            except OSError: time.sleep(0.3)
        raise RuntimeError("broker did not start")

    @classmethod
    def tearDownClass(cls):
        subprocess.run(["docker", "rm", "-f", cls.NAME], capture_output=True); shutil.rmtree(cls.dir, ignore_errors=True)

    # ---- fixture --------------------------------------------------------------------------------------------------------------------------
    def setUp(self):
        from edge.fake_follower import FakeFollowerRobot
        from edge.runtime import EdgeRuntime, LeRobotSO101Adapter
        from edge.teleoperation import LIMITS
        from edge.physical_profile import JOINTS
        self.robot_id = str(uuid4())
        self.work = Path(tempfile.mkdtemp(prefix="vista-edge-")); os.chmod(self.work, 0o700); self.addCleanup(shutil.rmtree, self.work, True)
        for name in ("ca", "device"): shutil.copy(self.dir / f"{name}.pem", self.work / f"{name}.pem")
        shutil.copy(self.dir / "device.key", self.work / "device.key"); os.chmod(self.work / "device.key", 0o600)
        cal = self.work / "cal.json"; cal.write_text("{}")
        profile = {"schemaVersion": 1, "verified": True, "verifiedBy": "TEST ONLY", "verifiedAt": "2026-12-01T00:00:00Z", "deviceId": "fake-follower-01", "arm": "left",
                   "calibrationFile": str(cal), "calibrationFileSha256": hashlib.sha256(cal.read_bytes()).hexdigest(),
                   "positionLimitsRad": {n: [LIMITS[n][0] * .5, LIMITS[n][1] * .5] for n in JOINTS}, "maxVelocityRadPerSec": {n: 1.0 for n in JOINTS}, "safeHomeRad": [0.0] * 6,
                   "gripperOpenRad": 0.5, "gripperClosedRad": 0.0, "speedFraction": 0.5, "stepTimeLimitSeconds": 10, "tickHz": 10, "stopToleranceRad": 0.01,
                   "stopSettleSeconds": 0.2, "safeStop": {"strategy": "hold_position"}}
        (self.work / "profile.json").write_text(json.dumps(profile))
        self.follower = FakeFollowerRobot()
        adapter = LeRobotSO101Adapter("follower", "follower-a"); adapter.robot, adapter.calibration_ready, adapter.device_id, adapter.port = self.follower, True, "fake-follower-01", "fake"
        self.runtime = EdgeRuntime(arms={"follower-a": adapter}, physical_profile_path=self.work / "profile.json")
        self.addCleanup(self.runtime.close)
        self.runtime.initialize_mqtt({"host": "localhost", "thingName": "vista-test-thing", "robotId": self.robot_id, "caFile": str(self.work / "ca.pem"), "certFile": str(self.work / "device.pem"),
                                      "keyFile": str(self.work / "device.key"), "dedupePath": str(self.work / "dedupe.json"), "topicPrefix": "vista/test/robots", "runtimeKind": "PHYSICAL_ROBOT"})
        with patch.dict(os.environ, {"VISTA_IOT_ENABLED": "true"}): self.runtime.connect_mqtt()
        self.prefix = f"vista/test/robots/{self.robot_id}"
        self.seen, self.lock = [], threading.Lock()
        self.tester = self.mqtt.Client(callback_api_version=self.mqtt.CallbackAPIVersion.VERSION2, client_id=f"tester-{uuid4().hex[:6]}", protocol=self.mqtt.MQTTv311, clean_session=True)
        ctx = ssl.create_default_context(cafile=str(self.dir / "ca.pem")); ctx.load_cert_chain(str(self.dir / "tester.pem"), str(self.dir / "tester.key")); self.tester.tls_set_context(ctx)
        self.tester.on_message = lambda c, u, m: self._store(m)
        self.tester.on_connect = lambda c, u, f, rc, p=None: (c.subscribe(f"{self.prefix}/#", 1), c.subscribe("$aws/things/vista-test-thing/shadow/update", 1))
        self.tester.connect("127.0.0.1", 8883, 30); self.tester.loop_start(); self.addCleanup(lambda: (self.tester.loop_stop(), self.tester.disconnect()))
        time.sleep(1.0)

    def _store(self, m):
        try: body = json.loads(m.payload)
        except Exception: return
        with self.lock: self.seen.append((m.topic, body, bool(m.retain)))

    def events(self, **match):
        with self.lock: rows = [b for t, b, r in self.seen if not t.endswith("/commands")]
        return [e for e in rows if all(e.get(k) == v for k, v in match.items())]

    def wait(self, pred, timeout=15):
        end = time.time() + timeout
        while time.time() < end:
            if pred(): return True
            time.sleep(0.1)
        return False

    def run_env(self, steps=None, **over):
        now = int(time.time() * 1000); self._seq = max(getattr(self, "_seq", 0) + 10, now)
        env = {"schemaVersion": 1, "kind": "run", "commandId": str(uuid4()), "robotId": self.robot_id, "sequence": self._seq, "issuedAtMs": now, "expiresAtMs": now + 30000,
               "payload": {"runId": f"wf03-{uuid4()}", "robotId": self.robot_id, "programVersionId": "v1", "profile": "lesson",
                           "program": {"kind": "robot_program", "schemaVersion": 1, "steps": steps or [{"type": "arm.select", "arm": "left"}, {"type": "gripper.open"}, {"type": "wait", "durationMs": 1500}, {"type": "gripper.close"}]}}}
        env.update(over); return env

    def publish(self, env, retain=False): self.tester.publish(f"{self.prefix}/commands", json.dumps(env), qos=1, retain=retain).wait_for_publish()
    def arm(self, ttl=60): return self.runtime.handle({"id": "arm", "method": "physical_arm", "params": {"ttlSeconds": ttl, "confirmed": True}})
    def terminal(self, cid): return [(e["status"], e.get("code")) for e in self.events(commandId=cid) if e.get("kind") == "status" and e["status"] in {"completed", "failed"}]
    def acks(self, cid): return [(e["status"], e.get("code")) for e in self.events(commandId=cid) if e.get("kind") == "ack"]

    # ---- scenarios ------------------------------------------------------------------------------------------------------------------------
    def test_01_a_client_without_a_valid_certificate_cannot_connect(self):
        rogue = self.mqtt.Client(callback_api_version=self.mqtt.CallbackAPIVersion.VERSION2, client_id="rogue", protocol=self.mqtt.MQTTv311, clean_session=True)
        rogue.tls_set_context(ssl.create_default_context(cafile=str(self.dir / "ca.pem"))); done = {"ok": None}
        rogue.on_connect = lambda c, u, f, rc, p=None: done.__setitem__("ok", int(getattr(rc, "value", rc)) == 0)
        try: rogue.connect("127.0.0.1", 8883, 5); rogue.loop_start(); time.sleep(2)
        except Exception: done["ok"] = False
        rogue.loop_stop(); self.assertFalse(done["ok"])

    def test_02_unauthorized_commands_are_rejected_while_disarmed_and_nothing_moves(self):
        env = self.run_env(); self.publish(env)
        self.assertTrue(self.wait(lambda: self.acks(env["commandId"])))
        self.assertEqual(self.acks(env["commandId"]), [("rejected", "not_armed")]); self.assertEqual(self.follower.actions, [])
        self.runtime.mqtt_transport.publish_shadow_state(); self.assertTrue(self.wait(lambda: any(t.startswith("$aws") for t, b, r in self.seen)))
        shadow = [b["state"]["reported"] for t, b, r in self.seen if t.startswith("$aws")]; self.assertTrue(shadow)
        self.assertFalse(shadow[-1]["armed"]); self.assertFalse(shadow[-1]["hardwareEnabled"])

    def test_03_an_armed_run_completes_with_acks_telemetry_and_no_physical_attestation_for_a_fake_follower(self):
        self.arm(); env = self.run_env(); self.publish(env)
        self.assertTrue(self.wait(lambda: self.terminal(env["commandId"])))
        self.assertEqual(self.acks(env["commandId"]), [("accepted", None)]); self.assertEqual(self.terminal(env["commandId"]), [("completed", None)])
        self.assertTrue(self.events(status="physical_telemetry", commandId=env["commandId"]))
        self.assertTrue(all(e["adapterMode"] == "fake_follower" for e in self.events(status="physical_telemetry")))
        self.assertEqual(self.events(status="physical_attestation"), [])
        # duplicate delivery of the same command id never executes twice
        n = len(self.follower.actions); self.publish(env); time.sleep(1.0); self.assertEqual(len(self.follower.actions), n)

    def test_04_expired_and_wrong_robot_commands_are_refused_and_a_retained_command_is_never_executed_after_a_reconnect(self):
        self.arm()
        old = self.run_env(); old["issuedAtMs"] -= 90000; old["expiresAtMs"] = int(time.time() * 1000) - 1000; self.publish(old)
        wrong = self.run_env(robotId=str(uuid4())); self.publish(wrong)
        self.assertTrue(self.wait(lambda: self.acks(old["commandId"])))
        self.assertEqual(self.acks(old["commandId"]), [("rejected", "command_expired")]); self.assertEqual(self.follower.actions, [])
        # MQTT delivers a retained message to a NEW subscription with the retain flag set: the edge must refuse it (a live delivery carries retain=0 by protocol).
        self.runtime.disconnect_mqtt(); time.sleep(0.5)
        retained = self.run_env(); self.publish(retained, retain=True)
        with patch.dict(os.environ, {"VISTA_IOT_ENABLED": "true"}): self.runtime.connect_mqtt()
        try:
            self.assertTrue(self.wait(lambda: self.acks(retained["commandId"])))
            self.assertEqual(self.acks(retained["commandId"]), [("rejected", "command_replayed")]); self.assertEqual(self.follower.actions, [])
        finally:
            self.tester.publish(f"{self.prefix}/commands", b"", qos=1, retain=True).wait_for_publish()   # clear the retained test message

    def test_05_cancel_stops_the_run_and_the_terminal_status_is_only_published_after_the_confirmed_stop(self):
        self.arm(); env = self.run_env(); self.publish(env)
        self.assertTrue(self.wait(lambda: len(self.follower.actions) >= 3))
        now = int(time.time() * 1000)
        cancel = {"schemaVersion": 1, "kind": "cancel", "commandId": str(uuid4()), "robotId": self.robot_id, "sequence": max(self._seq + 10, now), "issuedAtMs": now, "expiresAtMs": now + 30000,
                  "payload": {"targetCommandId": env["commandId"], "runId": env["payload"]["runId"], "reason": "lab_session_ended"}}
        self.publish(cancel)
        self.assertTrue(self.wait(lambda: self.terminal(env["commandId"])))
        self.assertEqual(self.acks(cancel["commandId"]), [("accepted", None)]); self.assertEqual(self.terminal(env["commandId"]), [("failed", "cancelled")])
        self.assertIsNone(self.runtime.safety.armed_session())
        stopped_at = len(self.follower.actions); time.sleep(1.0); self.assertEqual(len(self.follower.actions), stopped_at)    # nothing moves after the stop

    def test_06_losing_the_broker_mid_run_stops_the_arm_and_disarms_and_reconnecting_does_not_resume(self):
        self.arm(); env = self.run_env(); self.publish(env)
        self.assertTrue(self.wait(lambda: len(self.follower.actions) >= 3))
        subprocess.run(["docker", "stop", "-t", "0", self.NAME], capture_output=True)
        self.assertTrue(self.wait(lambda: self.runtime.safety.armed_session() is None, 20), "arming must not survive the link")
        self.assertTrue(self.wait(lambda: not self.runtime.mqtt_transport._active_runs, 20))
        stopped_at = len(self.follower.actions); time.sleep(1.0); self.assertEqual(len(self.follower.actions), stopped_at)
        self.start_broker()
        self.assertTrue(self.wait(lambda: self.runtime.mqtt_transport.connected.is_set(), 40), "the edge reconnects by itself")
        time.sleep(1.5); self.assertEqual(len(self.follower.actions), stopped_at); self.assertIsNone(self.runtime.safety.armed_session()); self.assertFalse(self.runtime.safety.hardware_enabled)

    def test_07_signing_path_over_real_mtls_for_the_cross_language_check_NOT_a_physical_run(self):
        """The fake follower is deliberately NOT marked fake here, only to exercise the signing path and capture the event for the Education API's verifier test
        (VISTA_PHYSICAL_CAPTURE_DIR). Nothing physical happens; the result proves signature/field compatibility, never a physical run."""
        from edge.physical_attestation import load_signer
        self.follower.is_fake_follower = False
        self.runtime.commissioning.signer = ("kid-p1", b"0123456789abcdef0123456789abcdef")
        self.arm(); env = self.run_env([{"type": "arm.select", "arm": "left"}, {"type": "gripper.open"}, {"type": "gripper.close"}]); self.publish(env)
        self.assertTrue(self.wait(lambda: self.events(status="physical_attestation", commandId=env["commandId"])))
        event = self.events(status="physical_attestation", commandId=env["commandId"])[0]
        self.assertEqual(self.terminal(env["commandId"]), [("completed", None)])
        out = os.environ.get("VISTA_PHYSICAL_CAPTURE_DIR")
        if out:
            profile = json.loads((self.work / "profile.json").read_text())
            Path(out).mkdir(parents=True, exist_ok=True)
            (Path(out) / "physical-attestation.json").write_text(json.dumps({"event": event, "robotId": self.robot_id, "thingName": "vista-test-thing", "deviceId": "fake-follower-01", "profileCalibrationFileSha256": profile["calibrationFileSha256"]}))


if __name__ == "__main__":
    unittest.main()
