"""Owner-verified mechanical profile of ONE SO-101 follower. Nothing here is guessed: without a profile written (and `verified: true` set) by the person who checked the
arm, the physical executor stays disabled. The profile is also what the physical attestation binds to (via its digest and the pinned calibration file hash)."""
from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

JOINTS = ("shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper")
SAFE_STOP_STRATEGIES = {"hold_position", "torque_off"}   # which one is right for the arm is a hardware decision recorded in the profile
MAX_TICK_HZ, MIN_TICK_HZ = 20.0, 4.0                       # the safety watchdog expires a lease after 0.25 s without an action


class ProfileError(ValueError):
    pass


def _finite(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)


@dataclass(frozen=True)
class PhysicalProfile:
    device_id: str
    arm: str
    position_limits_rad: dict[str, tuple[float, float]]
    max_velocity_rad_s: dict[str, float]
    safe_home_rad: tuple[float, ...]
    gripper_open_rad: float
    gripper_closed_rad: float
    speed_fraction: float
    step_time_limit_s: float
    tick_hz: float
    stop_tolerance_rad: float
    stop_settle_s: float
    safe_stop_strategy: str
    calibration_file: str
    calibration_file_sha256: str
    verified_by: str
    verified_at: str

    def digest(self) -> str:
        """Stable identity of everything the executor trusts: device, limits, poses, stop strategy and the pinned calibration file hash."""
        body = {"deviceId": self.device_id, "arm": self.arm, "limits": {k: list(v) for k, v in self.position_limits_rad.items()},
                "maxVelocity": self.max_velocity_rad_s, "home": list(self.safe_home_rad), "open": self.gripper_open_rad, "closed": self.gripper_closed_rad,
                "speedFraction": self.speed_fraction, "stop": self.safe_stop_strategy, "calibrationSha256": self.calibration_file_sha256}
        return hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    def calibration_file_matches(self) -> bool:
        """The calibration the operator verified is still the file on disk (a re-calibration invalidates the profile)."""
        try:
            return hashlib.sha256(Path(self.calibration_file).read_bytes()).hexdigest() == self.calibration_file_sha256
        except OSError:
            return False


def parse_profile(raw: Any) -> PhysicalProfile:
    if not isinstance(raw, dict) or raw.get("schemaVersion") != 1: raise ProfileError("profile_schema_invalid")
    if raw.get("verified") is not True: raise ProfileError("profile_not_verified")
    for key in ("verifiedBy", "verifiedAt", "deviceId", "calibrationFile", "calibrationFileSha256"):
        if not isinstance(raw.get(key), str) or not raw[key].strip() or len(raw[key]) > 512: raise ProfileError(f"profile_field_missing:{key}")
    if raw.get("arm") not in {"left", "right"}: raise ProfileError("profile_arm_invalid")
    if not isinstance(raw["calibrationFileSha256"], str) or len(raw["calibrationFileSha256"]) != 64: raise ProfileError("profile_calibration_hash_invalid")
    limits, velocity = raw.get("positionLimitsRad"), raw.get("maxVelocityRadPerSec")
    if not isinstance(limits, dict) or set(limits) != set(JOINTS) or not isinstance(velocity, dict) or set(velocity) != set(JOINTS): raise ProfileError("profile_limits_incomplete")
    parsed: dict[str, tuple[float, float]] = {}
    for name in JOINTS:
        bounds = limits[name]
        if not isinstance(bounds, (list, tuple)) or len(bounds) != 2 or not all(_finite(v) for v in bounds) or not bounds[0] < bounds[1]: raise ProfileError(f"profile_limit_invalid:{name}")
        if not _finite(velocity[name]) or velocity[name] <= 0: raise ProfileError(f"profile_velocity_invalid:{name}")
        parsed[name] = (float(bounds[0]), float(bounds[1]))
    home = raw.get("safeHomeRad")
    if not isinstance(home, (list, tuple)) or len(home) != 6 or not all(_finite(v) for v in home): raise ProfileError("profile_home_invalid")
    for name, value in zip(JOINTS, home, strict=True):
        if not parsed[name][0] <= value <= parsed[name][1]: raise ProfileError(f"profile_home_outside_limits:{name}")
    opened, closed = raw.get("gripperOpenRad"), raw.get("gripperClosedRad")
    if not _finite(opened) or not _finite(closed) or opened == closed: raise ProfileError("profile_gripper_invalid")
    for value in (opened, closed):
        if not parsed["gripper"][0] <= value <= parsed["gripper"][1]: raise ProfileError("profile_gripper_outside_limits")
    fraction, step_limit, tick = raw.get("speedFraction"), raw.get("stepTimeLimitSeconds"), raw.get("tickHz")
    if not _finite(fraction) or not 0 < fraction <= 1: raise ProfileError("profile_speed_fraction_invalid")
    if not _finite(step_limit) or not 1 <= step_limit <= 30: raise ProfileError("profile_step_limit_invalid")
    if not _finite(tick) or not MIN_TICK_HZ <= tick <= MAX_TICK_HZ: raise ProfileError("profile_tick_invalid")
    tolerance, settle = raw.get("stopToleranceRad"), raw.get("stopSettleSeconds")
    if not _finite(tolerance) or not 0 < tolerance <= 0.2 or not _finite(settle) or not 0.05 <= settle <= 2: raise ProfileError("profile_stop_check_invalid")
    stop = raw.get("safeStop")
    if not isinstance(stop, dict) or stop.get("strategy") not in SAFE_STOP_STRATEGIES: raise ProfileError("profile_safe_stop_invalid")
    return PhysicalProfile(raw["deviceId"].strip(), raw["arm"], parsed, {k: float(v) for k, v in velocity.items()}, tuple(float(v) for v in home), float(opened), float(closed),
                           float(fraction), float(step_limit), float(tick), float(tolerance), float(settle), stop["strategy"], raw["calibrationFile"], raw["calibrationFileSha256"].lower(),
                           raw["verifiedBy"].strip(), raw["verifiedAt"].strip())


def load_profile(path: str | Path | None) -> tuple[PhysicalProfile | None, str | None]:
    """(profile, None) or (None, reason). A missing file is the normal, locked state."""
    if not path: return None, "profile_missing"
    try:
        text = Path(path).read_text(encoding="utf-8")
        if len(text) > 64_000: return None, "profile_too_large"
        return parse_profile(json.loads(text)), None
    except FileNotFoundError: return None, "profile_missing"
    except (OSError, json.JSONDecodeError): return None, "profile_unreadable"
    except ProfileError as error: return None, str(error)
