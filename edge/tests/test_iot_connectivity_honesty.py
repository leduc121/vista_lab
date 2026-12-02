"""Desktop <-> AWS IoT connectivity must not weaken the physical safety gates (LOCAL PASS only: FAKE client, no network, no AWS, no hardware).
MQTT connectivity, hardware detected, hardware commissioned and physical execution authorized are four different facts."""
import os
import unittest
from unittest.mock import patch

from test_physical_commissioning import Harness, POSIX_ONLY, ROBOT, THING


def last_shadow(client):
    posts = [p for t, p in client.published if t == f"$aws/things/{THING}/shadow/update"]
    return posts[-1]["state"]["reported"] if posts else None


@POSIX_ONLY
class ConnectivityIsNotReadiness(unittest.TestCase):
    def no_hardware(self, **kw):
        h = Harness(self, **kw)
        h.runtime.arms["follower-a"].robot = None            # no SO-101 detected on this machine
        return h

    def test_connected_without_hardware_is_not_reported_as_physical_or_ready(self):
        h = self.no_hardware(with_profile=False)
        h.transport.publish_shadow_state()
        s = last_shadow(h.client)
        self.assertEqual(s["connection"], "connected")        # the exact value the API treats as online (never "online")
        self.assertEqual(s["runtimeKind"], "PHYSICAL_ROBOT")            # what kind of Edge this is, NOT a claim that hardware exists
        self.assertEqual(s["adapterMode"], "so101_disconnected")        # never "so101_follower"/"fake_follower" when nothing is connected
        self.assertIs(s["hardwareEnabled"], False)
        self.assertIs(s["armed"], False)
        self.assertIs(s["calibrationReady"], False)
        readiness = h.runtime.commissioning.readiness(install=False)
        self.assertEqual(readiness["state"], "NOT_COMMISSIONED")
        self.assertIn("follower_not_connected", readiness["reasons"])

    def test_connecting_never_arms_and_commands_are_rejected_without_motion(self):
        h = self.no_hardware(with_profile=False)
        self.assertFalse(h.runtime.safety.status().get("armed"))
        self.assertFalse(h.runtime.safety.hardware_enabled)
        h.deliver(h.envelope())
        self.assertEqual(h.ack_codes()[-1], ("rejected", "not_armed"))
        self.assertEqual(h.robot.actions, [])

    def test_a_connected_follower_without_a_verified_profile_is_detected_but_not_commissioned(self):
        h = Harness(self, with_profile=False)                           # fake follower present, no owner-written profile
        readiness = h.runtime.commissioning.readiness(install=False)
        self.assertTrue(readiness["follower"]["connected"])
        self.assertEqual(readiness["state"], "NOT_COMMISSIONED")
        self.assertIn("profile_missing", readiness["reasons"])
        h.deliver(h.envelope())
        self.assertEqual(h.ack_codes()[-1], ("rejected", "not_armed"))

    def test_disconnect_publishes_offline_and_reports_not_connected(self):
        h = self.no_hardware(with_profile=False)
        status = h.runtime.handle({"id": "d1", "method": "mqtt_disconnect", "params": {}})
        self.assertIs(status["connected"], False)
        s = last_shadow(h.client)
        self.assertEqual(s["connection"], "disconnected")
        self.assertIs(s["hardwareEnabled"], False)
        self.assertIs(s["armed"], False)

    def test_default_is_fail_closed_without_operator_policy(self):
        h = self.no_hardware(with_profile=False)
        h.runtime.handle({"id": "d2", "method": "mqtt_disconnect", "params": {}})
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("VISTA_IOT_ENABLED", None)
            with self.assertRaisesRegex(PermissionError, "disabled by operator policy"):
                h.runtime.connect_mqtt()

    def test_a_connected_non_fake_follower_still_reports_the_declared_physical_mode(self):
        h = Harness(self, fake=False)                                   # follower present; the fake marker is cleared ONLY to exercise this branch
        h.transport.publish_shadow_state()
        s = last_shadow(h.client)
        self.assertEqual(s["adapterMode"], "so101_follower")
        self.assertIs(s["armed"], False)                                # still not armed: connectivity and detection never arm
        self.assertIs(s["hardwareEnabled"], False)

    def test_a_fake_follower_is_always_reported_as_fake(self):
        h = Harness(self)
        h.transport.publish_shadow_state()
        self.assertEqual(last_shadow(h.client)["adapterMode"], "fake_follower")


if __name__ == "__main__":
    unittest.main()
