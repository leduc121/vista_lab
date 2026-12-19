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
import limits   # noqa: E402

DT = 0.05
SPEED_DEG_S = 30.0
GRIPPER_PCT_S = 50.0
GRIPPER_NOISE = 3.0
# Joint range used by the IK and the policy chunk check. With a commissioned follower it is that arm's verified (calibrated) range less a margin (see limits.py);
# without one, the SO-101 URDF's own limits. Never the station agent's fixed student-program limits.
_URDF = SO101Kinematics(HERE.parent / 'edge/checkik_kinematics/so101_new_calib.urdf')
LIMITS_DEG = np.degrees(np.column_stack((_URDF.lower_limits[:5], _URDF.upper_limits[:5])))


def set_limits(span) -> None:
    """Use the commissioned follower's verified range (limits.span_from_commissioning); None keeps the URDF range."""
    global LIMITS_DEG
    if span:
        LIMITS_DEG = np.array(limits.planner_limits(span), dtype=float)
# Gripper opening comes from the follower's own calibration, never from "as wide as possible". Counts above the closed stop (range_min); the opening between the jaws is
# GRIPPER_FACE_MM + GRIPPER_MM_PER_COUNT * counts (SO-101 jaw geometry, measured in the reference station: inner face 3 mm from the fixed jaw when closed, ~0.107 mm per count).
# The reference station opens +200 counts to approach, +260 just before lowering, and closes to +5; an object wider than that gets its width plus the 7.5 mm clearance it keeps
# from the fixed jaw on each side (grasp_plan.FIXED_CLEARANCE_MM) instead.
GRIPPER_RANGE = None            # (range_min, range_max) of this follower's gripper, set by set_gripper_range(); None = no calibration (simulation only)
GRIPPER_FACE_MM, GRIPPER_MM_PER_COUNT = 3.0, 0.107
OPEN_COUNTS, WIDE_COUNTS, CLOSED_COUNTS = 200, 260, 5
JAW_CLEARANCE_MM = 7.5
ROLL_CONSISTENCY_DEG = 40 * 360 / 4095     # the reference refuses a calibration whose wrist-roll samples differ by more than 40 counts
HOME = np.zeros(5)
DOWN = np.array([0.0, 0.0, -1.0])
TOOL_AXIS = 2                    # gripper_frame_link +Z points out of the jaws
MAX_TILT_DEG = 35.0
POSITION_TOL_M = 0.006
DEFAULTS = {'tableZ': 0.0, 'graspHeight': 0.015, 'approachHeight': 0.08, 'placeHeight': 0.045, 'gripperOpen': 60.0, 'gripperWide': None, 'gripperClosed': 8.0, 'sideOffset': 0.10, 'roll': None, 'travelHeight': None, 'hoverHeight': None, 'liftHeight': None, 'jawTilt': None}

_MODEL = None


def set_gripper_range(rng) -> None:
    global GRIPPER_RANGE
    GRIPPER_RANGE = tuple(rng) if rng else None


def gripper_settings(width_mm=None) -> dict:
    """gripperOpen / gripperWide / gripperClosed in percent of the calibrated range, or {} when this arm's gripper range is unknown (the defaults then apply: simulation only)."""
    if not GRIPPER_RANGE:
        return {}
    span = float(GRIPPER_RANGE[1] - GRIPPER_RANGE[0])
    wide = float(WIDE_COUNTS)
    if width_mm:
        wide = max(wide, (float(width_mm) + 2 * JAW_CLEARANCE_MM - GRIPPER_FACE_MM) / GRIPPER_MM_PER_COUNT)
    wide = min(wide, span - 5)
    opened = min(float(OPEN_COUNTS), wide)
    return {'gripperOpen': 100.0 * opened / span, 'gripperWide': 100.0 * wide / span, 'gripperClosed': 100.0 * CLOSED_COUNTS / span}


def calibration_roll(points):
    """The wrist roll the camera calibration was taken with (median, degrees, LeRobot centred): the jaws are held that way while grasping, so the grasp has the posture the
    camera mapping was measured in. None when the points carry no joints; a calibration whose rolls disagree is refused (the arm was not held the same way)."""
    rolls = [float(p['joints'][4]) for p in points or [] if isinstance(p.get('joints'), list) and len(p['joints']) >= 5]
    if not rolls:
        return None
    median = float(np.median(rolls))
    if max(abs(r - median) for r in rolls) > ROLL_CONSISTENCY_DEG:
        raise PlanRefused('ROLL_INCONSISTENT', f'Hướng xoay ngàm (wrist roll) giữa các điểm calibration lệch nhau {max(abs(r - median) for r in rolls):.1f}° '
                          f'(tối đa {ROLL_CONSISTENCY_DEG:.1f}°): giữ nguyên ngàm khi chạm các điểm và calibration lại.')
    return median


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


def solve_topdown(position, seed=None, axis=None, roll=None, vertical=False) -> np.ndarray:
    """Joint angles (deg) putting the gripper frame at `position` (m, base frame) with the jaws pointing down as nearly as the 5-joint arm allows. `vertical`: try every seed and keep the solution whose jaws are nearest vertical (the default takes the first one reached from `seed`, which keeps a path continuous but can settle on a leaned posture)."""
    target = np.asarray(position, dtype=float)
    if vertical and axis is None:
        # the soft weight on the jaw direction below trades up to a few centimetres of position for lean; here the jaws are asked for explicitly, a little more outward each time,
        # and the posture that really ends nearest vertical is kept (the frame of the gripper cannot always be vertical at the place: the arm then leans as little as it must)
        azimuth, found = math.atan2(target[1], target[0]), []
        for lean in (0.0, 5.0, 10.0, 15.0, 20.0, 25.0):
            t = math.radians(lean)
            try:
                q = solve_topdown(target, seed=seed, axis=np.array([math.sin(t) * math.cos(azimuth), math.sin(t) * math.sin(azimuth), -math.cos(t)]), roll=roll)
            except PlanRefused:
                continue
            found.append((math.degrees(math.acos(float(np.clip(model().forward_kinematics(np.radians(q)).rotation[:, TOOL_AXIS] @ DOWN, -1, 1)))), q))
        if not found:
            raise PlanRefused('UNREACHABLE', f'Điểm ({target[0] * 100:.0f}, {target[1] * 100:.0f}, {target[2] * 100:.0f}) cm ngoài tầm với của tay máy khi gắp từ trên xuống.')
        return min(found, key=lambda item: item[0])[1]
    want = DOWN if axis is None else np.asarray(axis, dtype=float)      # the jaws' direction: straight down, or (when leaving a folded start pose) the direction they already have
    lower, upper = np.radians(LIMITS_DEG[:, 0]), np.radians(LIMITS_DEG[:, 1])
    if roll is not None:        # the wrist roll of the calibration: that joint is held, the other four reach the point
        if not LIMITS_DEG[4, 0] <= roll <= LIMITS_DEG[4, 1]:
            raise PlanRefused('ROLL_OUT_OF_RANGE', f'Hướng ngàm của calibration ({roll:.1f}°) nằm ngoài dải wrist roll của servo hiện tại [{LIMITS_DEG[4, 0]:.1f}, {LIMITS_DEG[4, 1]:.1f}]°.')
        lower, upper = lower.copy(), upper.copy()
        lower[4] = upper[4] = math.radians(roll)
    pan = math.atan2(-target[1], target[0])
    seeds = [np.radians(seed) if seed is not None else None, np.array([pan, 0.0, 0.3, 1.2, 0.0]), np.array([pan, -0.5, 0.8, 1.2, 0.0]), np.array([pan, 0.5, -0.3, 1.3, 0.0])]

    axis_weight = 0.04

    def error(q):
        pose = model().forward_kinematics(q)
        return np.concatenate((pose.position - target, axis_weight * (pose.rotation[:, TOOL_AXIS] - want), [0.01 * q[4]]))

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
        tilt = math.degrees(math.acos(float(np.clip(pose.rotation[:, TOOL_AXIS] @ want, -1, 1))))    # measured against the direction asked for
        off_down = math.degrees(math.acos(float(np.clip(pose.rotation[:, TOOL_AXIS] @ DOWN, -1, 1))))
        cost = miss + 1e-4 * tilt
        if miss <= POSITION_TOL_M and tilt <= MAX_TILT_DEG and (axis is not None or off_down <= MAX_TILT_DEG) and cost < best_cost:
            best, best_cost = np.degrees(q), cost
            if seed is not None:
                break
    if best is None:
        raise PlanRefused('UNREACHABLE', f'Điểm ({target[0] * 100:.0f}, {target[1] * 100:.0f}, {target[2] * 100:.0f}) cm ngoài tầm với của tay máy khi gắp từ trên xuống.')
    return best


class _Builder:
    def __init__(self, start_joints, start_gripper, floor):
        """`floor(x, y)`: the lowest z the gripper frame may reach at that place (the table plus a margin)."""
        self.q, self.gripper, self.floor = np.asarray(start_joints, dtype=float), float(start_gripper), floor
        self.roll = None        # the calibration's wrist roll once the jaws have been turned to it (see pick_place); None while the arm is still leaving where it started
        self.start_z = float(fk(self.q).position[2])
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

    def line(self, start_xyz, end_xyz, phase, steps=8, axes=None, vertical=False):
        """Straight Cartesian segment (descend, lift): IK every centimetre or so, each seeded by the previous solution. `axes` = (from, to): the jaw direction changes
        smoothly along the segment (leaving a folded start pose); by default the jaws point down throughout."""
        for k in range(1, steps + 1):
            point = np.asarray(start_xyz) + (np.asarray(end_xyz) - np.asarray(start_xyz)) * k / steps
            axis = None
            if axes is not None:
                axis = (1 - k / steps) * np.asarray(axes[0], dtype=float) + (k / steps) * np.asarray(axes[1], dtype=float)
                axis = axis / np.linalg.norm(axis)
            self.move(solve_topdown(point, seed=self.q, axis=axis, roll=self.roll, vertical=vertical), None, phase, speed=20.0)

    def done(self):
        # The first waypoint is where the arm already is (measured, not planned): the plan can only move away from it. The station re-checks every waypoint,
        # that one included, against the table before any motion.
        for point in self.points[1:]:
            position = fk(point['joints']).position
            limit = self.floor(position[0], position[1])
            if point['phase'] in ('open', 'lift0', 'return0'):
                limit = min(limit, self.start_z - 0.001)    # leaving / reaching the start pose: never lower than where the arm already is, even if that is under the fitted plane
            if position[2] < limit:
                raise PlanRefused('TABLE_COLLISION', f"Đường đi hạ đầu gắp thấp hơn mặt bàn ở pha {point['phase']}: z = {position[2] * 1000:.0f} mm, mặt bàn + 5 mm tại đó = {limit * 1000:.0f} mm "
                                  f"(x = {position[0] * 1000:.0f}, y = {position[1] * 1000:.0f}).")
        return self.points


def tcp_xy_for(point_xy, height, table, grip_tool, roll=None):
    """The TCP (gripper_frame_link origin, on the fixed jaw's inner face) is NOT where the object ends up: the jaws close on a point `grip_tool` (metres, in the tool frame;
    -x is towards the moving jaw). Return the TCP xy that puts that grasp point on `point_xy`, by a few fixed-point steps on the arm's own orientation there."""
    g = np.asarray(grip_tool, dtype=float)
    xy = np.asarray(point_xy, dtype=float)
    if not np.any(g):
        return xy
    tcp = xy.copy()
    for _ in range(4):
        try:
            q = solve_topdown(np.array([tcp[0], tcp[1], table(*tcp) + height]), roll=roll)
        except PlanRefused:
            break
        tcp = xy - (fk(q).rotation @ g)[:2]
    return tcp


def pick_place(object_xy, place_xy, *, start_joints=None, start_gripper=10.0, table_plane=None, fold=None, grip_tool=None, reference_pick=None, **settings) -> list[dict]:
    """home -> above object -> open -> down -> close -> up -> above destination -> down -> open -> up -> home. place_xy None = lift, hold 2 s, set it back."""
    s = {**DEFAULTS, **{k: float(v) for k, v in settings.items() if k in DEFAULTS and v is not None}}
    if s['gripperWide'] is None:
        s['gripperWide'] = s['gripperOpen']
    roll = s['roll']            # the calibration's wrist roll, or None (no calibration joints): the jaws are turned to it once, above the object, and held that way down to the drop
    # The table is a plane in the robot's own frame (fitted from the calibration touches); without one it is the single height `tableZ`.
    table = (lambda x, y: table_plane[0] * x + table_plane[1] * y + table_plane[2]) if table_plane else (lambda x, y: s['tableZ'])
    at = lambda xy, height: np.array([xy[0], xy[1], table(xy[0], xy[1]) + height])
    approach = max(s['approachHeight'], s['graspHeight'] + 0.03)
    grip_tool = np.zeros(3) if grip_tool is None else np.asarray(grip_tool, dtype=float)
    if reference_pick is None:
        object_xy = tcp_xy_for(object_xy, s['graspHeight'], table, grip_tool, roll)       # where the TCP goes so that the jaws close ON the object
    if place_xy is not None:
        place_xy = tcp_xy_for(place_xy, s['placeHeight'], table, grip_tool, roll)     # and the object it carries lands on the destination point
    grasp, over = (None, None) if reference_pick is not None else (at(object_xy, s['graspHeight']), at(object_xy, approach))
    plan = _Builder(HOME if start_joints is None else start_joints, start_gripper, lambda x, y: table(x, y) + 0.005)
    if reference_pick is not None:
        # the halogen pick of the reference station (ref_pick.py): none of the code below up to `else` is used for it
        import ref_pick
        if start_joints is not None and fold and fold.get('path'):
            # a folded rest pose cannot be left in a straight line without the gripper meeting the upper arm: the station's own collision check found the way out (ai_execute.fold_path),
            # joint by joint, to a clear pose with the jaws down; the reference's pick starts from there (its own rest pose is not folded)
            plan.move(plan.q, s['gripperOpen'], 'open')
            for q in fold['path'][1:]:
                plan.move(np.asarray(q, dtype=float), None, 'lift0', speed=20.0)
        grasp, over = ref_pick.run(plan, reference_pick, s, roll)
    else:
        if start_joints is None:
            plan.move(HOME, s['gripperOpen'], 'home')
            plan.move(solve_topdown(over, roll=roll), None, 'approach')
            plan.roll = roll
        else:
            # The arm starts wherever the operator left it, often folded close to the table. A straight joint-space move from there to HOME or to the object can sweep
            # the gripper through the table, so leave it the way it will come back: straight up in Cartesian space, then across at a clear height.
            start_xyz = np.asarray(fk(start_joints).position, dtype=float)
            start_axis = np.asarray(fk(start_joints).rotation, dtype=float)[:, TOOL_AXIS]
            plan.move(plan.q, s['gripperOpen'], 'open')
            if fold and fold.get('path'):
                # the station's own collision check found this way out of the folded pose (ai_execute.fold_path): joints move one after another, and the plan comes home the same way
                for q in fold['path'][1:]:
                    plan.move(np.asarray(q, dtype=float), None, 'lift0', speed=20.0)
                q_up = np.asarray(fold['qUp'], dtype=float)
                lifted = np.asarray(fk(q_up).position, dtype=float)
                start_axis = DOWN        # the clear pose has the jaws straight down
            else:
                lifted, q_up = _clear_pose(start_xyz, start_axis, start_joints, s['approachHeight'] + 0.04)
                plan.move(q_up, None, 'lift0', speed=20.0)
            plan.line(lifted, over, 'approach', steps=max(2, math.ceil(np.linalg.norm(over - lifted) / 0.015)), axes=(start_axis, DOWN))
            if roll is not None:
                # turn the jaws to the calibration's roll in place above the object (the other joints keep the point), with the gripper opening for the grasp
                plan.move(solve_topdown(over, seed=plan.q, roll=roll), s['gripperWide'], 'align')
                plan.roll = roll
        if plan.gripper < s['gripperWide']:
            plan.move(plan.q, s['gripperWide'], 'open')        # the opening for this object, just before the jaws go down around it
        plan.line(over, grasp, 'descend')
        plan.move(plan.q, s['gripperClosed'], 'grasp')
        plan.line(grasp, over, 'lift')
    if place_xy is None:
        # "pick up" only: hold it up, then set it back. A run ends with torque off, so the arm never ends a run holding something in the air.
        plan.move(plan.q, None, 'hold')
        for _ in range(int(2.0 / DT)):
            plan.points.append({**plan.points[-1], 't': round(len(plan.points) * DT, 3), 'phase': 'hold'})
        plan.line(over, grasp, 'lower')
        plan.move(plan.q, s['gripperOpen'], 'release')       # relieve the squeeze first, then open for the way out
        plan.move(plan.q, s['gripperWide'], 'release')
        plan.line(grasp, over, 'retreat')
        _return(plan, over, start_joints, at, s, fold)
    else:
        drop, above = at(place_xy, s['placeHeight']), at(place_xy, max(approach + 0.02, s['placeHeight'] + 0.03))
        mark = (len(plan.points), plan.q.copy(), plan.gripper)
        try:        # the jaws nearest vertical for the whole lowering (the seed alone can settle on a leaned posture); the old posture when no vertical one lets the arm go down
            plan.move(solve_topdown(above, seed=plan.q, roll=roll, vertical=True), None, 'transfer')
            plan.line(above, drop, 'lower', vertical=True)
        except PlanRefused:
            del plan.points[mark[0]:]
            plan.q, plan.gripper = mark[1], mark[2]
            plan.move(solve_topdown(above, seed=plan.q, roll=roll), None, 'transfer')
            plan.line(above, drop, 'lower')
        plan.move(plan.q, s['gripperOpen'], 'release')       # relieve the squeeze, then open wide enough to let go cleanly
        plan.move(plan.q, s['gripperWide'], 'release')
        plan.line(drop, above, 'retreat')
        _return(plan, above, start_joints, at, s, fold)
    return plan.done()


def _return(plan, from_xyz, start_joints, at, s, fold=None):
    """Back to where the arm started (the plan ends there, so the station's own return transit is zero), by a clear path: across at height, then down."""
    plan.roll = None                    # on the way back the jaws turn to wherever the arm started
    if start_joints is None:
        plan.move(HOME, None, 'return')
        return
    start_xyz = np.asarray(fk(start_joints).position, dtype=float)
    start_axis = np.asarray(fk(start_joints).rotation, dtype=float)[:, TOOL_AXIS]
    if fold and fold.get('path'):
        q_up = np.asarray(fold['qUp'], dtype=float)
        top = np.asarray(fk(q_up).position, dtype=float)
        start_axis = DOWN
    else:
        top, q_up = _clear_pose(start_xyz, start_axis, start_joints, s['approachHeight'] + 0.04)
    plan.line(np.asarray(from_xyz, dtype=float), top, 'return', steps=max(2, math.ceil(np.linalg.norm(top - np.asarray(from_xyz)) / 0.015)), axes=(DOWN, start_axis))
    if fold and fold.get('path'):
        plan.move(q_up, None, 'return0', speed=20.0)
        for q in reversed(fold['path'][:-1]):
            plan.move(np.asarray(q, dtype=float), None, 'return0', speed=20.0)
        return
    plan.move(np.asarray(start_joints, dtype=float), None, 'return0', speed=20.0)


def _clear_pose(start_xyz, start_axis, start_joints, wanted_rise):
    """The highest pose straight above the start (up to `wanted_rise`) the arm can take with its jaws kept as they are. The start itself is measured, so it may lie outside the
    planner's joint range (an elbow at 98 deg against 90): the climb then starts from the nearest reachable pose. Returns (xyz, joints)."""
    for rise in (wanted_rise, 0.06, 0.04, 0.02, 0.01, 0.0):
        target = start_xyz + np.array([0.0, 0.0, min(rise, wanted_rise)])
        try:
            return target, solve_topdown(target, seed=start_joints, axis=start_axis)
        except PlanRefused:
            continue
    raise PlanRefused('UNREACHABLE', 'Tư thế bắt đầu của tay máy không có đường nhấc lên khỏi bàn; đặt tay máy ở tư thế cao hơn rồi thử lại.')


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
