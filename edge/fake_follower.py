"""A fake SO-101 follower for tests and local rehearsal. It is marked as fake (`is_fake_follower`) and everything derived from it is labelled TEST/MOCK: the runtime
never signs a physical attestation for it and its telemetry says `fake_follower`. It never touches a serial port."""
from __future__ import annotations

import threading
from typing import Any

JOINTS = ("shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper")


class FakeFollowerRobot:
    is_fake_follower = True

    def __init__(self, start_deg: dict[str, float] | None = None):
        self.is_connected = True
        self.is_calibrated = True
        self.state: dict[str, float] = {f"{n}.pos": float((start_deg or {}).get(n, 0.0)) for n in JOINTS}
        self.actions: list[dict[str, float]] = []
        self.fail_on_send: str | None = None
        self.stall_stop = False          # when True, `hold` does not settle (simulates a stop that cannot be confirmed)
        self.holds = 0
        self._lock = threading.Lock()

    def connect(self, calibrate: bool = False) -> None: self.is_connected = True
    def disconnect(self) -> None: self.is_connected = False

    def send_action(self, action: dict[str, float]) -> dict[str, float]:
        if self.fail_on_send: raise RuntimeError(self.fail_on_send)
        with self._lock:
            self.actions.append(dict(action)); self.state.update({k: float(v) for k, v in action.items()})
        return action

    def get_observation(self) -> dict[str, float]:
        with self._lock: return dict(self.state)

    def get_action(self) -> dict[str, float]: return self.get_observation()

    def hold(self) -> None:
        self.holds += 1
