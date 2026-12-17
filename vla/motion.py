"""Motion planning for one SO-101: top-down pick and place with the repository's checkIk FK/IK, and validation of a learned policy's action chunk.

A trajectory is a list of waypoints at DT seconds: {'t', 'joints': [5 arm joints, degrees, LeRobot centred convention], 'gripper': percent, 'phase'}.
It is only data. Nothing here opens a port; ai_execute.py re-validates every waypoint against the station's commissioned limits before any motion.
"""
from __future__ import annotations

import math
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'edge'))
from checkik_kinematics.kinematics import JOINT_NAMES, SO101Kinematics   # noqa: E402

DT = 0.05
SPEED_DEG_S = 30.0
GRIPPER_PCT_S = 50.0
GRIPPER_NOISE = 3.0
# the same plan limits as the station agent (vista_edge.plan.JOINT_LIMITS_DEG); the commissioned arm may be narrower
LIMITS_DEG = np.array([[-90, 90], [-90, 90], [-90, 90], [-90, 90], [-150, 150]], dtype=float)
HOME = np.zeros(5)
DOWN = np.array([0.0, 0.0, -1.0])
TOOL_AXIS = 2                    # gripper_frame_link +Z points out of the jaws
MAX_TILT_DEG = 35.0
POSITION_TOL_M = 0.006
DEFAULTS = {'tableZ': 0.0, 'graspHeight': 0.015, 'approachHeight': 0.08, 'placeHeight': 0.045, 'gripperOpen': 60.0, 'gripperClosed': 8.0, 'sideOffset': 0.10}

_MODEL = None


class PlanRefused(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def model() -> SO101Kinematics:
    global _MODEL
    if _MODEL is None:
        _MODEL = SO101Kinematics(HERE.parent / 'edge/checkik_kinematics/so101_new_calib.urdf')
    return _MODEL


def fk(joints_deg):
    return model().forward_kinematics(np.radians(joints_deg))


def solve_topdown(position, seed=None) -> np.ndarray:
    """Joint angles (deg) putting the gripper frame at `position` (m, base frame) with the jaws pointing down as nearly as the 5-joint arm allows."""
    target = np.asarray(position, dtype=float)
    lower, upper = np.radians(LIMITS_DEG[:, 0]), np.radians(LIMITS_DEG[:, 1])
    pan = math.atan2(-target[1], target[0])
    seeds = [np.radians(seed) if seed is not None else None, np.array([pan, 0.0, 0.3, 1.2, 0.0]), np.array([pan, -0.5, 0.8, 1.2, 0.0]), np.array([pan, 0.5, -0.3, 1.3, 0.0])]

    def error(q):
        pose = model().forward_kinematics(q)
        return np.concatenate((pose.position - target, 0.04 * (pose.rotation[:, TOOL_AXIS] - DOWN), [0.01 * q[4]]))

    best, best_cost = None, math.inf
    for start in (s for s in seeds if s is not None):
        q, damping = np.clip(start, lower, upper), 1e-3
        for _ in range(120):
            e = error(q)
            jacobian = np.empty((e.size, 5))
            for i in range(5):
                shifted = q.copy()
                shifted[i] += 1e-6
                jacobian[:, i] = (error(shifted) - e) / 1e-6
            step = -np.linalg.solve(jacobian.T @ jacobian + damping * np.eye(5), jacobian.T @ e)
            candidate = np.clip(q + step * min(1.0, 0.25 / (np.linalg.norm(step) + 1e-12)), lower, upper)
            if np.linalg.norm(error(candidate)) < np.linalg.norm(e):
                q, damping = candidate, max(damping * 0.5, 1e-7)
            else:
                damping *= 8
                if damping > 1e3:
                    break
        pose = model().forward_kinematics(q)
        miss = float(np.linalg.norm(pose.position - target))
        tilt = math.degrees(math.acos(float(np.clip(pose.rotation[:, TOOL_AXIS] @ DOWN, -1, 1))))
        if miss <= POSITION_TOL_M and tilt <= MAX_TILT_DEG and miss + 1e-4 * tilt < best_cost:
            best, best_cost = np.degrees(q), miss + 1e-4 * tilt
            if seed is not None:
                break
    if best is None:
        raise PlanRefused('UNREACHABLE', f'Điểm ({target[0] * 100:.0f}, {target[1] * 100:.0f}, {target[2] * 100:.0f}) cm ngoài tầm với của tay máy khi gắp từ trên xuống.')
    return best


class _Builder:
    def __init__(self, start_joints, start_gripper, min_z):
        self.q, self.gripper, self.min_z = np.asarray(start_joints, dtype=float), float(start_gripper), min_z
        self.points = [{'t': 0.0, 'joints': self.q.round(3).tolist(), 'gripper': round(self.gripper, 2), 'phase': 'start'}]

    def move(self, joints, gripper, phase, speed=SPEED_DEG_S):
        goal_q = np.asarray(joints, dtype=float)
        goal_g = self.gripper if gripper is None else float(gripper)
        seconds = max(np.abs(goal_q - self.q).max() / speed, abs(goal_g - self.gripper) / GRIPPER_PCT_S, DT)
        ticks = max(1, math.ceil(seconds / DT - 1e-9))
        for k in range(1, ticks + 1):
            q = self.q + (goal_q - self.q) * k / ticks
            g = self.gripper + (goal_g - self.gripper) * k / ticks
            self.points.append({'t': round(len(self.points) * DT, 3), 'joints': q.round(3).tolist(), 'gripper': round(g, 2), 'phase': phase})
        self.q, self.gripper = goal_q, goal_g

    def line(self, start_xyz, end_xyz, phase, steps=8):
        """Straight Cartesian segment (descend, lift): IK every centimetre or so, each seeded by the previous solution."""
        for k in range(1, steps + 1):
            point = np.asarray(start_xyz) + (np.asarray(end_xyz) - np.asarray(start_xyz)) * k / steps
            self.move(solve_topdown(point, seed=self.q), None, phase, speed=20.0)

    def done(self):
        for point in self.points:
            if fk(point['joints']).position[2] < self.min_z:
                raise PlanRefused('TABLE_COLLISION', f"Đường đi hạ đầu gắp thấp hơn mặt bàn ở pha {point['phase']}.")
        return self.points


def pick_place(object_xy, place_xy, *, start_joints=None, start_gripper=10.0, **settings) -> list[dict]:
    """home -> above object -> open -> down -> close -> up -> above destination -> down -> open -> up -> home. place_xy None = lift, hold 2 s, set it back."""
    s = {**DEFAULTS, **{k: float(v) for k, v in settings.items() if k in DEFAULTS and v is not None}}
    z = s['tableZ']
    at = lambda xy, height: np.array([xy[0], xy[1], z + height])
    grasp, over = at(object_xy, s['graspHeight']), at(object_xy, s['approachHeight'])
    plan = _Builder(HOME if start_joints is None else start_joints, start_gripper, z + 0.005)
    plan.move(HOME, s['gripperOpen'], 'home')
    plan.move(solve_topdown(over), None, 'approach')
    plan.line(over, grasp, 'descend')
    plan.move(plan.q, s['gripperClosed'], 'grasp')
    plan.line(grasp, over, 'lift')
    if place_xy is None:
        # "pick up" only: hold it up, then set it back. A run ends with torque off, so the arm never ends a run holding something in the air.
        plan.move(plan.q, None, 'hold')
        for _ in range(int(2.0 / DT)):
            plan.points.append({**plan.points[-1], 't': round(len(plan.points) * DT, 3), 'phase': 'hold'})
        plan.line(over, grasp, 'lower')
        plan.move(plan.q, s['gripperOpen'], 'release')
        plan.line(grasp, over, 'retreat')
        plan.move(HOME, None, 'return')
    else:
        drop, above = at(place_xy, s['placeHeight']), at(place_xy, s['approachHeight'] + 0.02)
        plan.move(solve_topdown(above), None, 'transfer')
        plan.line(above, drop, 'lower')
        plan.move(plan.q, s['gripperOpen'], 'release')
        plan.line(drop, above, 'retreat')
        plan.move(HOME, None, 'return')
    return plan.done()


def from_actions(actions, state, *, fps=30.0, max_speed=SPEED_DEG_S) -> tuple[list[dict], dict]:
    """A policy chunk [[5 arm degrees, gripper percent], ...] at `fps`, starting from `state`. Arm joints are never clipped: an out-of-range or non-finite chunk is
    refused. The gripper alone tolerates GRIPPER_NOISE percent beyond 0..100 (a policy trained on a closed jaw predicts values such as -0.3) and reports it.
    A step faster than `max_speed` takes longer; the path through joint space is unchanged."""
    actions, state = np.array(actions, dtype=float), np.asarray(state, dtype=float)
    if actions.ndim != 2 or actions.shape[1] != 6 or not len(actions) or state.shape != (6,):
        raise PlanRefused('BAD_SHAPE', 'Action phải có 6 giá trị mỗi bước.')
    if not (np.isfinite(actions).all() and np.isfinite(state).all()):
        raise PlanRefused('NOT_FINITE', 'Model trả về giá trị không hữu hạn.')
    gripper = actions[:, 5]
    noisy = int(((gripper < 0) | (gripper > 100)).sum())
    if gripper.min() >= -GRIPPER_NOISE and gripper.max() <= 100 + GRIPPER_NOISE:
        actions[:, 5] = gripper.clip(0, 100)
    low, high = np.r_[LIMITS_DEG[:, 0], 0.0], np.r_[LIMITS_DEG[:, 1], 100.0]
    outside = (actions < low - 1e-6) | (actions > high + 1e-6)
    if outside.any():
        names = [*JOINT_NAMES, 'gripper']
        worst = sorted({names[j] for j in np.nonzero(outside)[1]})
        raise PlanRefused('OUT_OF_RANGE', f"Action vượt giới hạn khớp: {', '.join(worst)}.")
    knots = np.vstack([np.clip(state, low, high), actions])
    delta = np.abs(np.diff(knots, axis=0))
    seconds = np.maximum.reduce([np.full(len(actions), 1.0 / fps), delta[:, :5].max(axis=1) / max_speed, delta[:, 5] / GRIPPER_PCT_S])
    times = np.r_[0.0, np.cumsum(seconds)]
    grid = np.arange(math.ceil(times[-1] / DT - 1e-9) + 1) * DT
    values = np.stack([np.interp(grid, times, knots[:, i]) for i in range(6)], axis=1)
    points = [{'t': round(float(t), 3), 'joints': row[:5].round(3).tolist(), 'gripper': round(float(row[5]), 2), 'phase': 'policy'} for t, row in zip(grid, values)]
    return points, {'timeStretch': round(float(times[-1] / (len(actions) / fps)), 2), 'steps': len(actions), 'fps': fps, 'gripperClamped': noisy}


def summary(points) -> dict:
    joints = np.array([p['joints'] for p in points])
    tips = np.array([fk(q).position for q in joints[:: max(1, len(joints) // 200)]])
    speed = float(np.abs(np.diff(joints, axis=0)).max(initial=0.0) / DT)
    return {'waypoints': len(points), 'durationSeconds': round(points[-1]['t'], 1), 'maxSpeedDegS': round(speed, 1),
            'minTipZmm': round(float(tips[:, 2].min()) * 1000, 1), 'phases': list(dict.fromkeys(p['phase'] for p in points))}
