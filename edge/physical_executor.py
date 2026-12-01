"""Executes the cloud lesson allowlist (arm.select, home, gripper.open, gripper.close, wait) on ONE follower through a supplied `send` that goes through the
LocalSafetyController. It owns no hardware, enables nothing and trusts no number that is not in the verified profile. A fake follower and the real one use the same code."""
from __future__ import annotations

import math
import threading
import time
from typing import Any, Callable

try:
    from edge.physical_profile import JOINTS, PhysicalProfile
except ModuleNotFoundError:
    from physical_profile import JOINTS, PhysicalProfile

ALLOWED = {"arm.select", "home", "gripper.open", "gripper.close", "wait"}
MAX_WAIT_MS = 5000
MAX_STEPS = 200


class Cancelled(Exception):
    """The run was cancelled; the caller performs and confirms the safe stop."""


class StepRejected(Exception):
    pass


class PhysicalLessonExecutor:
    def __init__(self, profile: PhysicalProfile, *, send: Callable[[list[float]], Any], read_state: Callable[[], list[float]],
                 clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep,
                 heartbeat: Callable[[], None] | None = None, on_frame: Callable[[list[float]], None] | None = None):
        self.profile, self.send, self.read_state = profile, send, read_state
        self.clock, self.sleep, self.heartbeat, self.on_frame = clock, sleep, heartbeat, on_frame
        self.actions_sent = 0
        self.steps_done = 0
        self._position: list[float] | None = None

    # ---- planning (no motion) -------------------------------------------------------------------------------------------------------------
    def plan(self, steps: Any) -> list[dict[str, Any]]:
        """Validates the whole program before the first movement; any problem rejects the entire run."""
        if not isinstance(steps, list) or not 1 <= len(steps) <= MAX_STEPS: raise StepRejected("command_payload_invalid")
        selected: str | None = None
        plan: list[dict[str, Any]] = []
        p = self.profile
        for step in steps:
            kind = step.get("type") if isinstance(step, dict) else None
            if kind not in ALLOWED: raise StepRejected("operation_not_allowed")
            if kind == "arm.select":
                if step.get("arm") not in {"left", "right"}: raise StepRejected("command_payload_invalid")
                if step["arm"] != p.arm: raise StepRejected("arm_not_commissioned")
                selected = step["arm"]
            elif kind == "wait":
                ms = step.get("durationMs")
                if isinstance(ms, bool) or not isinstance(ms, int) or not 0 <= ms <= MAX_WAIT_MS: raise StepRejected("command_payload_invalid")
            else:
                arm = step.get("arm") or selected
                if arm is None: raise StepRejected("arm_context_missing")
                if arm != p.arm: raise StepRejected("arm_not_commissioned")
            plan.append({"type": kind, **({"durationMs": step["durationMs"]} if kind == "wait" else {})})
        return plan

    def _target_for(self, kind: str, current: list[float]) -> list[float]:
        p = self.profile
        if kind == "home": return list(p.safe_home_rad)
        target = list(current)
        target[JOINTS.index("gripper")] = p.gripper_open_rad if kind == "gripper.open" else p.gripper_closed_rad
        return target

    def _duration(self, current: list[float], target: list[float]) -> float:
        p = self.profile
        need = max((abs(t - c) / (p.max_velocity_rad_s[n] * p.speed_fraction) for n, c, t in zip(JOINTS, current, target, strict=True)), default=0.0)
        return max(need, 0.0)

    # ---- execution --------------------------------------------------------------------------------------------------------------------------
    def run(self, steps: Any, cancel: threading.Event, *, run_deadline_s: float | None = None) -> dict[str, Any]:
        plan = self.plan(steps)
        p = self.profile
        started = self.clock()
        deadline = started + (run_deadline_s if run_deadline_s is not None else p.step_time_limit_s * len(plan) + 5.0)
        current = [float(v) for v in self.read_state()]
        if len(current) != 6 or not all(math.isfinite(v) for v in current): raise StepRejected("physical_not_ready")
        for name, value in zip(JOINTS, current, strict=True):
            low, high = p.position_limits_rad[name]
            if not low - 1e-6 <= value <= high + 1e-6: raise StepRejected("physical_not_ready")   # starts outside verified limits: refuse, do not move
        # pre-flight: every target is inside the verified limits and reachable within the step time limit at the capped speed
        probe = list(current)
        for item in plan:
            if item["type"] in {"home", "gripper.open", "gripper.close"}:
                target = self._target_for(item["type"], probe)
                if self._duration(probe, target) > p.step_time_limit_s: raise StepRejected("step_exceeds_time_limit")
                probe = target
        self._position = current
        for item in plan:
            self._check(cancel, deadline)
            if item["type"] == "arm.select": pass
            elif item["type"] == "wait": self._hold(item["durationMs"] / 1000.0, cancel, deadline)
            else: self._move(self._target_for(item["type"], self._position), cancel, deadline)
            self.steps_done += 1
        return {"steps": self.steps_done, "actionsSent": self.actions_sent, "finalPositionsRad": list(self._position or current), "durationSeconds": round(self.clock() - started, 3)}

    def _check(self, cancel: threading.Event, deadline: float) -> None:
        if self.heartbeat: self.heartbeat()
        if cancel.is_set(): raise Cancelled()
        if self.clock() > deadline: raise StepRejected("run_deadline_exceeded")

    def _tick(self) -> float:
        return 1.0 / self.profile.tick_hz

    def _emit(self, positions: list[float]) -> None:
        self.send(positions)
        self.actions_sent += 1
        self._position = list(positions)
        if self.on_frame: self.on_frame(list(positions))

    def _move(self, target: list[float], cancel: threading.Event, deadline: float) -> None:
        start = list(self._position or [])
        duration = max(self._duration(start, target), self._tick())
        step_deadline = self.clock() + duration * 1.5 + 1.0     # duration <= step_time_limit_s was checked before the first movement
        began = self.clock()
        while True:
            self._check(cancel, deadline)
            if self.clock() > step_deadline: raise StepRejected("step_timeout")
            fraction = min(1.0, (self.clock() - began) / duration)
            positions = [s + (t - s) * fraction for s, t in zip(start, target, strict=True)]
            self._emit(positions)
            if fraction >= 1.0: return
            self.sleep(self._tick())

    def _hold(self, seconds: float, cancel: threading.Event, deadline: float) -> None:
        """A wait keeps streaming the held pose: the safety watchdog treats silence as a fault."""
        end = self.clock() + seconds
        while True:
            self._check(cancel, deadline)
            self._emit(list(self._position or []))
            if self.clock() >= end: return
            self.sleep(min(self._tick(), max(0.0, end - self.clock())))
