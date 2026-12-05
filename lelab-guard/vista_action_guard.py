"""VISTA action guard: a validated boundary in front of every Goal_Position write of a LeRobot (Feetech) motor bus.

Why: LeRobot's default `send_action` forwards a 500-degree target to the bus (it is only clamped by accident when the integer conversion overflows) and its
relative step cap lets NaN through (VISTA-SAFETY-P0-001, Claude 02). LeLab calls `robot.send_action(action)` in its teleoperation loop; the same follower
class is used by record/replay/rollout. Instead of patching LeLab (run unmodified) the Desktop starts it with this module on PYTHONPATH (`sitecustomize.py`),
which wraps `MotorsBus.sync_write` and `MotorsBus.write` for the `Goal_Position` register - the single choke point every path goes through.

Teleoperation (owner decision 2026-12-04) has no first-step / step / velocity limit: see install_teleop_goal_sync.

Outside Teleoperation the guard never clamps or rewrites a value: it forwards the original call or raises `ActionRefused`. In Teleoperation the
only rewrite is bounding a target that overshoots the calibrated range by at most TELEOP_OVERSHOOT_MAX. In the LeLab teleoperation loop a raised exception
ends the loop and its `finally` disconnects both arms (torque off): fail closed. Stop/Disconnect are untouched (only `Goal_Position` writes are checked).
Limits come from the calibration loaded in the bus (mechanical range of THIS robot); with no calibration every write is refused.
"""
from __future__ import annotations

import json, math, os, sys, threading, time

VERSION = 1
DEFAULT_MAX_STEP = 25.0     # max change per write (degrees / normalized units) after the first command
DEFAULT_FIRST_STEP = 60.0   # max distance between the present position and the first command (arms must start roughly aligned)
DEFAULT_MAX_VELOCITY = 900.0  # units per second, evaluated with a 20 ms floor on the time between writes (so jitter cannot trip it)
DT_FLOOR = 0.02
# Teleoperation only: the Leader and Follower calibrations differ slightly, so a Leader pushed onto its end stop can ask for a little more than the
# Follower's range. Up to this overshoot the target is bounded to the range edge (what LeRobot itself does for percent joints); more is an invalid value.
TELEOP_OVERSHOOT_MAX = 5.0


class ActionRefused(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(f"VISTA action guard refused the command [{code}]: {message}")
        self.code, self.detail = code, message


def _is_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None: return default
    value = float(raw)
    if not math.isfinite(value) or value <= 0: raise ValueError(f"{name} must be a positive finite number")
    return value


class Guard:
    def __init__(self, max_step=None, first_step=None, max_velocity=None, clock=time.monotonic, status_path=None):
        self.max_step = max_step if max_step is not None else _env_float("VISTA_GUARD_MAX_STEP", DEFAULT_MAX_STEP)
        self.first_step = first_step if first_step is not None else _env_float("VISTA_GUARD_FIRST_STEP", DEFAULT_FIRST_STEP)
        self.max_velocity = max_velocity if max_velocity is not None else _env_float("VISTA_GUARD_MAX_VELOCITY", DEFAULT_MAX_VELOCITY)
        for v in (self.max_step, self.first_step, self.max_velocity):
            if not _is_number(v) or not math.isfinite(v) or v <= 0: raise ValueError("guard thresholds must be positive finite numbers")
        self.clock, self.status_path, self.lock = clock, status_path, threading.Lock()
        self.refusals, self.last_refusal, self.installed = 0, None, False

    # ---- limits from the calibration of THIS robot (never from LeRobot defaults)
    @staticmethod
    def limits(bus, motor: str, normalized: bool):
        cal = getattr(bus, "calibration", None) or {}
        if motor not in cal: raise ActionRefused("NO_LIMITS", f"no calibration for '{motor}': refusing to move without joint limits")
        lo, hi = cal[motor].range_min, cal[motor].range_max
        if not _is_number(lo) or not _is_number(hi) or not hi > lo: raise ActionRefused("NO_LIMITS", f"calibration of '{motor}' is not usable")
        if not normalized: return float(lo), float(hi)
        mode = getattr(getattr(bus.motors[motor], "norm_mode", None), "value", None)
        if mode == "degrees":
            max_res = bus.model_resolution_table[bus.motors[motor].model] - 1
            half = (hi - lo) / 2 * 360 / max_res
            return -half, half
        if mode == "range_m100_100": return -100.0, 100.0
        if mode == "range_0_100": return 0.0, 100.0
        raise ActionRefused("NO_LIMITS", f"unknown normalisation mode for '{motor}'")

    def _refuse(self, code: str, message: str):
        self.refusals += 1; self.last_refusal = {"code": code, "message": message, "at": time.time()}
        self.write_status()
        raise ActionRefused(code, message)

    def check(self, bus, values, normalize: bool, read_present):
        """`values`: {motor: number}. Raises ActionRefused; returns None when the write may proceed unchanged, or (Teleoperation follower only) a copy
        in which a slightly-out-of-range target is bounded to the calibrated edge."""
        try:
            if not isinstance(values, dict) or not values: raise ActionRefused("BAD_VALUES", "a motor -> value mapping is required")
            targets, bounded = {}, {}
            native = getattr(bus, "_vista_native_teleop", False)
            for motor, v in values.items():
                if motor not in bus.motors: raise ActionRefused("UNKNOWN_MOTOR", f"unknown joint '{motor}'")
                if not _is_number(v): raise ActionRefused("NOT_A_NUMBER", f"target of '{motor}' is not a number")
                if not math.isfinite(v): raise ActionRefused("NOT_FINITE", f"target of '{motor}' is NaN/Infinity")
                lo, hi = self.limits(bus, motor, normalize)
                if not lo <= v <= hi:
                    if not (native and normalize and lo - TELEOP_OVERSHOOT_MAX <= v <= hi + TELEOP_OVERSHOOT_MAX):
                        raise ActionRefused("OUT_OF_RANGE", f"target {v:g} of '{motor}' is outside [{lo:g}, {hi:g}]")
                    noted = bus.__dict__.setdefault("_vista_bounded_joints", set())
                    if motor not in noted:  # once per joint per session: visible in the LeLab log, never per tick
                        noted.add(motor); print(f"VISTA guard: '{motor}' target {v:.2f} bounded to the Follower range [{lo:.2f}, {hi:.2f}]", file=sys.stderr)
                    v = bounded[motor] = min(hi, max(lo, v))
                targets[motor] = float(v)
            # Teleoperation follower (marked in configure(), see install_teleop_goal_sync): native LeRobot behaviour, no first-step / step / velocity limit.
            if native: return {**values, **bounded} if bounded else None
            now = self.clock()
            with self.lock:
                last = getattr(bus, "_vista_guard_last", None)
                if last is None:  # first command: compare with where the arm really is
                    present = read_present()
                    for motor, v in targets.items():
                        cur = present.get(motor) if isinstance(present, dict) else None
                        if not _is_number(cur) or not math.isfinite(cur): raise ActionRefused("BAD_STATE", f"present position of '{motor}' is unreadable")
                        if not abs(v - cur) <= self.first_step: raise ActionRefused("FIRST_STEP_TOO_LARGE", f"'{motor}' would jump {abs(v - cur):.1f} from its present position (limit {self.first_step:g}); align the arms first")
                    bus._vista_guard_last = ({**targets}, now)
                else:
                    prev, t = last
                    allowed = min(self.max_step, self.max_velocity * max(now - t, DT_FLOOR))
                    for motor, v in targets.items():
                        if motor in prev and not abs(v - prev[motor]) <= allowed:  # negated <= so NaN could never pass
                            raise ActionRefused("STEP_TOO_LARGE", f"'{motor}' step {abs(v - prev[motor]):.1f} exceeds {allowed:.1f}")
                    bus._vista_guard_last = ({**prev, **targets}, now)
        except ActionRefused as e:
            self._refuse(e.code, e.detail)
        except Exception as e:  # any unexpected guard failure is a refusal, never a pass
            self._refuse("GUARD_ERROR", f"{type(e).__name__}")

    def write_status(self):
        if not self.status_path: return
        data = {"guard": "vista_action_guard", "version": VERSION, "installed": self.installed, "maxStep": self.max_step, "firstStep": self.first_step,
                "maxVelocity": self.max_velocity, "refusals": self.refusals, "lastRefusal": self.last_refusal and {"code": self.last_refusal["code"], "message": self.last_refusal["message"]}}
        tmp = f"{self.status_path}.tmp"
        try:
            with open(tmp, "w") as f: json.dump(data, f)
            os.replace(tmp, self.status_path)
        except OSError:
            pass


def install(guard: Guard, motors_bus_cls) -> None:
    """Wrap Goal_Position writes of `motors_bus_cls` (idempotent)."""
    if getattr(motors_bus_cls, "_vista_guarded", False): return
    orig_sync_write, orig_write = motors_bus_cls.sync_write, motors_bus_cls.write

    def sync_write(self, data_name, values, *args, normalize=True, **kw):
        if data_name == "Goal_Position":
            vals = values if isinstance(values, dict) else {m: values for m in self.motors}
            adjusted = guard.check(self, vals, normalize, lambda: self.sync_read("Present_Position"))
            if adjusted is not None: values = adjusted
        return orig_sync_write(self, data_name, values, *args, normalize=normalize, **kw)

    def write(self, data_name, motor, value, *args, normalize=True, **kw):
        if data_name == "Goal_Position":
            adjusted = guard.check(self, {motor: value}, normalize, lambda: self.sync_read("Present_Position"))
            if adjusted is not None: value = adjusted[motor]
        return orig_write(self, data_name, motor, value, *args, normalize=normalize, **kw)

    motors_bus_cls.sync_write, motors_bus_cls.write, motors_bus_cls._vista_guarded = sync_write, write, True
    guard.installed = True; guard.write_status()


def install_teleop_goal_sync(follower_cls, *, caller_module: str = "lelab.teleoperate") -> None:
    """Teleoperation only (idempotent): mark the follower bus as native (no step limits) and, before LeLab's configure() turns torque back on,
    set Goal_Position := Present_Position.

    The servo keeps the last commanded goal while torque is off, so a Follower moved by hand would otherwise drive back towards that old goal as soon as
    torque returns. `send_action` is LeRobot's own and Leader commands are not step- or speed-limited, as in upstream LeLab. NaN/Inf, unknown joint and
    calibration-range checks still apply to every write. Record, Replay and Rollout keep the full guard.
    """
    if getattr(follower_cls, "_vista_goal_sync", False): return
    orig_configure = follower_cls.configure

    def configure(self, *args, **kwargs):
        if sys._getframe(1).f_globals.get("__name__") == caller_module:
            self.bus._vista_native_teleop = True   # this bus instance only: LeLab builds a new one per Teleoperation session
            self.bus.sync_write("Goal_Position", {m: float(v) for m, v in self.bus.sync_read("Present_Position").items()})
        return orig_configure(self, *args, **kwargs)

    follower_cls.configure, follower_cls._vista_goal_sync = configure, True


def install_from_environment() -> Guard:
    from lerobot.motors.motors_bus import SerialMotorsBus as MotorsBus  # the concrete class whose sync_write/write every Feetech follower uses
    guard = Guard(status_path=os.environ.get("VISTA_GUARD_STATUS"))
    install(guard, MotorsBus)
    from lerobot.robots.so_follower.so_follower import SOFollower
    install_teleop_goal_sync(SOFollower)
    return guard
