"""The joint range the AI planner and the physical runner share, taken from where it is actually verified: the follower's pinned LeRobot calibration.

LeRobot's degree mode is (raw position - middle of the recorded range) * 360 / 4095, so each joint's verified operating range is centred on 0 and is
+-(range_max - range_min) * 180 / 4095 degrees: the span the operator swept by hand when the arm was calibrated, the same figure the station agent uses for
its pose check and its transit moves. The station agent's plan schema also carries fixed +-90 degree limits for students' programs; they are not a
property of this arm and are not used for AI runs. An owner-written `jointLimitsDeg` in the commissioning file can only tighten the range, never widen it."""
from __future__ import annotations

import json
from pathlib import Path

ENCODER_STEPS = 4095
PLANNER_MARGIN_DEG = 3.0    # the planner keeps its own targets this far from a recorded end (the agent's POSE_MARGIN_DEG: a joint resting on its stop reads past the record)
JOINTS = ('shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll')


def span_from_calibration(calibration_file) -> dict[str, list[float]]:
    data = json.loads(Path(calibration_file).read_text())
    out = {}
    for joint in JOINTS:
        half = (data[joint]['range_max'] - data[joint]['range_min']) * 180 / ENCODER_STEPS
        if not 0 < half <= 180:
            raise ValueError(f'{joint}: the calibrated range is not usable')
        out[joint] = [-half, half]
    return out


def gripper_range_from_commissioning(commissioning_file):
    """(range_min, range_max) of the follower's gripper from its pinned calibration, in encoder counts; range_min is the closed stop. None without one."""
    try:
        record = json.loads(Path(commissioning_file).read_text())
        gripper = json.loads(Path(record['calibrationFile']).read_text())['gripper']
        low, high = int(gripper['range_min']), int(gripper['range_max'])
        return (low, high) if 100 <= high - low <= ENCODER_STEPS else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def span_from_commissioning(commissioning_file) -> dict[str, list[float]] | None:
    """The span for the planner, which never opens a serial port. None when this machine has no readable commissioning (a simulation-only install)."""
    try:
        record = json.loads(Path(commissioning_file).read_text())
        return span_from_calibration(record['calibrationFile'])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def operating_limits(profile: dict, commissioning_file) -> dict[str, list[float]]:
    """Limits for a physical AI run: the calibrated span, narrowed by the owner's own `jointLimitsDeg` when the commissioning file gives one."""
    span = profile['calibrationSpanDeg']
    limits = {joint: [float(span[joint][0]), float(span[joint][1])] for joint in JOINTS}
    try:
        explicit = json.loads(Path(commissioning_file).read_text()).get('jointLimitsDeg')
    except (OSError, ValueError):
        explicit = None
    if isinstance(explicit, dict):
        for joint, pair in explicit.items():
            if joint in limits and isinstance(pair, list) and len(pair) == 2:
                limits[joint] = [max(limits[joint][0], float(pair[0])), min(limits[joint][1], float(pair[1]))]
    return limits


def planner_limits(span: dict[str, list[float]]) -> list[list[float]]:
    return [[span[j][0] + PLANNER_MARGIN_DEG, span[j][1] - PLANNER_MARGIN_DEG] for j in JOINTS]


COMPENSATION_DEG = 8.0      # the most the runner adds to a goal to make up for the arm's sag (ai_execute.SAG_MAX_DEG): a planned joint closer than this to its limit cannot be compensated
