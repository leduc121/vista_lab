"""Run a previewed AI trajectory on the station's follower, using ONLY the installed station agent's own safety parts (vista_edge): commissioning limits, the
SO-101 driver with its motor lock, TrackedFollower, the MuJoCo path check, STOP, telemetry and torque-off. It adds no motor access of its own.

    python ai_execute.py pose     --agent-dir D --commissioning C                      # read the joints, torque OFF
    python ai_execute.py check    --agent-dir D --commissioning C --trajectory T       # dry run: no port is opened
    python ai_execute.py run      --agent-dir D --commissioning C --trajectory T --confirm-physical     # "STOP" on stdin stops

`--model-dir` points at the SO-101 MuJoCo model for the self-collision check. JSON lines on stdout.
"""
from __future__ import annotations

import argparse
import json
import math
import signal
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import limits  # noqa: E402
DT = 0.05
MAX_WAYPOINTS = 2400        # 120 s, the station's plan limit
TABLE_MARGIN_M = 0.02
ARM = ('shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll')


class Rejected(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def emit(kind, **data):
    print(json.dumps({'type': kind, **data}), flush=True)


def actions_of(trajectory):
    """Waypoints -> the follower's action dicts. Anything malformed rejects the whole run before the first movement."""
    points = trajectory.get('waypoints') if isinstance(trajectory, dict) else None
    if not isinstance(points, list) or not 2 <= len(points) <= MAX_WAYPOINTS:
        raise Rejected('BAD_TRAJECTORY', 'trajectory is empty or too long')
    out = []
    for p in points:
        joints, gripper = (p.get('joints'), p.get('gripper')) if isinstance(p, dict) else (None, None)
        values = [*joints, gripper] if isinstance(joints, list) else []
        if len(values) != 6 or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in values):
            raise Rejected('BAD_TRAJECTORY', 'a waypoint does not have six finite values')
        out.append({**{f'{name}.pos': float(v) for name, v in zip(ARM, values)}, 'gripper.pos': float(gripper)})
    return out


OVERLAP_M = 0.001      # the engine's own penetration tolerance (mujoco_engine.PENETRATION_M): a contact shallower than this is not a collision


def depths_function(path_check):
    """The engine's pose -> {link pair: penetration} behind a `path_check` that is Engine.check_path; None for any other callable (then the per-waypoint check_path is used)."""
    function = getattr(getattr(path_check, '__self__', None), '_depths', None)
    return function if callable(function) else None


JOINT_KEYS = ('shoulder_pan.pos', 'shoulder_lift.pos', 'elbow_flex.pos', 'wrist_flex.pos')


def rest_correction(depths_of, anchor):
    """How far the collision model's joint angles are from the real arm, found from the one pose we KNOW is collision-free: the pose the arm really stands in.
    A resting arm cannot be inside itself, so any overlap the model shows there is the model's error (the follower runs on another calibration file than the meshes assume: at the real
    rest pose the model overlaps by up to 11 mm, which a joint offset of a few degrees removes). The smallest per-joint offsets that make the anchor pose clear are returned
    (coordinate search, 0.5 degree grid, no more than the search window); {} when the anchor is already clear or no offset within the window clears it."""
    def total(offset):
        shifted = {k: v + offset.get(k, 0.0) for k, v in anchor.items()}
        return sum(d for d in depths_of(shifted).values() if d > OVERLAP_M)
    offset, best = {}, total({})
    if best <= 0.0:
        return {}
    for _ in range(3):
        for key in JOINT_KEYS:
            tried = {}
            for k in range(-CORRECTION_WINDOW_DEG * 2, CORRECTION_WINDOW_DEG * 2 + 1):
                value = k * 0.5
                tried[value] = total({**offset, key: value})
            floor = min(tried.values())
            offset[key] = min((v for v, t in tried.items() if t <= floor + 1e-4), key=abs)
        best = total(offset)
        if best <= 0.0:
            break
    return offset if best < total({}) else {}


CORRECTION_WINDOW_DEG = 12      # how far the search for the model's joint error may look; beyond it the model is not trusted to explain the overlap and nothing is corrected


def corrected(depths_of, anchor):
    """`depths_of` with the model's joint error at the anchor pose removed from every pose it is asked about."""
    offset = rest_correction(depths_of, anchor)
    if not offset:
        return depths_of
    return lambda pose: depths_of({k: v + offset.get(k, 0.0) for k, v in pose.items()})


def first_collision(depths_of, poses):
    """(index, link pair) of the first pose in which two links really collide, else None. One mechanism for every plan, whatever method made it.
    The caller passes depths already corrected for the model's error at the pose the arm really stands in (`corrected`), and the FIRST pose is that pose. What is left there is the contact
    the arm really has (a folded arm resting on itself): a pair may stay as deep as it is at the first pose, only in the stretch that runs unbroken from either end of the path, and only
    while it is no deeper than at the first pose; the moment it separates or gets deeper, the allowance is gone for good. Everything else is a collision."""
    hits = [{pair: depth for pair, depth in depths_of(pose).items() if depth > OVERLAP_M} for pose in poses]
    allowed = [set() for _ in hits]
    for order in (list(range(len(hits))), list(reversed(range(len(hits))))):
        base = dict(hits[0]) if hits else {}      # both ends are bounded by the contact of the pose the arm really stands in, never by whatever the plan ends on
        for i in order:
            base = {pair: limit for pair, limit in base.items() if hits[i].get(pair, 0.0) > 0.0 and hits[i][pair] <= limit + OVERLAP_M}
            allowed[i] |= set(base)
    for i, found in enumerate(hits):
        bad = set(found) - allowed[i]
        if bad:
            return i, sorted(bad)[0]
    return None


GRIPPER_BODIES = ('wrist', 'gripper', 'jaw')        # the whole end of the arm: wrist motor, fixed jaw and moving jaw, not only the tool point


class Geometry:
    """The gripper's real shape in the kinematics frame. The collision model (MuJoCo) and the kinematics describe the same arm in two frames; the rigid transform between them
    and the tool point's place in the gripper body are FITTED from poses both can compute (no constant of a particular robot), and refused when they do not agree."""

    def __init__(self, engine, kinematics, joints):
        import mujoco
        import numpy as np
        self.np, self.mujoco, self.engine = np, mujoco, engine
        model = engine.model
        self.bodies = [mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, name) for name in GRIPPER_BODIES]
        self.tool = self.bodies[GRIPPER_BODIES.index('gripper')]
        self.vertices = []
        for g in range(model.ngeom):
            if int(model.geom_bodyid[g]) in self.bodies and model.geom_type[g] == mujoco.mjtGeom.mjGEOM_MESH:
                mesh = model.geom_dataid[g]
                verts = np.array(model.mesh_vert[model.mesh_vertadr[mesh]:model.mesh_vertadr[mesh] + model.mesh_vertnum[mesh]], float)
                self.vertices.append((g, verts[np.unique(np.round(verts, 4), axis=0, return_index=True)[1]]))
        poses = [np.array([-40 + 80 * ((7 * i) % 11) / 10, -80 + 130 * ((5 * i) % 13) / 12, -80 + 130 * ((3 * i) % 7) / 6, -50 + 130 * ((11 * i) % 9) / 8, -80 + 160 * ((2 * i) % 5) / 4]) for i in range(24)]
        poses = [np.clip(q, [a for a, _ in joints], [b for _, b in joints]) for q in poses]
        tips = [np.array(kinematics.forward_kinematics(np.radians(q)).position, float) for q in poses]
        frames = [self.body(q) for q in poses]
        self.c = np.zeros(3)
        for _ in range(12):                                   # Gauss-Newton on the tool point's place in the gripper body; the rigid transform follows from it directly
            base = self.fit(frames, tips)[2]
            jac = np.column_stack([(self.fit(frames, tips, self.c + e * 1e-4)[2] - base) / 1e-4 for e in np.eye(3)])
            step = np.linalg.lstsq(jac, -base, rcond=None)[0]
            self.c = self.c + step
            if np.abs(step).max() < 1e-9:
                break
        self.R, self.t, residual = self.fit(frames, tips)
        self.rms = float(np.sqrt(np.mean(residual ** 2)))
        if self.rms > 0.0005:
            raise Rejected('GEOMETRY_MISMATCH', f'mô hình va chạm và động học không khớp nhau (sai số {self.rms * 1000:.2f} mm): không đối chiếu được hình học ngàm')

    def body(self, q, gripper=0.0):
        pose = {f'{j}.pos': float(v) for j, v in zip(ARM, q)}
        pose['gripper.pos'] = gripper
        data = self.mujoco.MjData(self.engine.model)
        values = [math.radians(pose[f'{j}.pos']) for j in self.engine_joints()] + [self.engine_jaw(pose['gripper.pos'])]
        for adr, value in zip(self.engine.qadr, values):
            data.qpos[adr] = value
        self.mujoco.mj_forward(self.engine.model, data)
        return data

    def engine_joints(self):
        from vista_edge.mujoco_engine import JOINT_OF
        return list(JOINT_OF)

    def engine_jaw(self, percent):
        from vista_edge.mujoco_engine import JAW_OPEN_RAD
        return JAW_OPEN_RAD * percent / 100.0

    def fit(self, frames, tips, c=None):
        np = self.np
        c = self.c if c is None else c
        points = np.array([d.xpos[self.tool] + d.xmat[self.tool].reshape(3, 3) @ c for d in frames])
        a, b = points - points.mean(0), np.array(tips) - np.array(tips).mean(0)
        u, _, vt = np.linalg.svd(a.T @ b)
        R = (u @ np.diag([1, 1, np.sign(np.linalg.det(u @ vt))]) @ vt).T
        t = np.array(tips).mean(0) - R @ points.mean(0)
        return R, t, (points @ R.T + t - np.array(tips)).ravel()

    def lowest(self, data):
        """(lowest vertex of the gripper's meshes, tool point), both in the kinematics frame, metres."""
        np = self.np
        low = None
        for g, verts in self.vertices:
            world = verts @ data.geom_xmat[g].reshape(3, 3).T + data.geom_xpos[g]
            point = world[np.argmin((world @ self.R.T + self.t)[:, 2])]
            point = self.R @ point + self.t
            if low is None or point[2] < low[2]:
                low = point
        tool = self.R @ (data.xpos[self.tool] + data.xmat[self.tool].reshape(3, 3) @ self.c) + self.t
        return low, tool


def clearance(engine, kinematics, actions, phases, table_z, table_plane, joints, every=2):
    """Per phase, how far the whole gripper stays above the table: {phase: {'toolMm', 'lowestMm', 'index'}} (minimum over the phase, signed: negative = below the table) and the
    worst point overall. Judged against the same table the tool-point rule uses."""
    geometry = getattr(engine, '_vista_geometry', None)
    if geometry is None:           # fitted once per engine: a rollout checks a block of actions every few seconds
        geometry = engine._vista_geometry = Geometry(engine, kinematics, joints)
    report, worst = {}, None
    for i in list(range(0, len(actions), every)) + [len(actions) - 1]:
        action = actions[i]
        data = geometry.body([action[f'{j}.pos'] for j in ARM], action['gripper.pos'])
        low, tool = geometry.lowest(data)
        floor = lambda point: (table_plane[0] * point[0] + table_plane[1] * point[1] + table_plane[2]) if table_plane else table_z
        entry = report.setdefault(phases[i] or '-', {'toolMm': 1e9, 'lowestMm': 1e9, 'index': i})
        entry['toolMm'] = min(entry['toolMm'], (tool[2] - floor(tool)) * 1000)
        if (low[2] - floor(low)) * 1000 < entry['lowestMm']:
            entry['lowestMm'], entry['index'] = (low[2] - floor(low)) * 1000, i
        depth = floor(low) - TABLE_MARGIN_M - low[2]
        if depth > 0 and (worst is None or depth > worst[0]):
            worst = (depth, i, low)
    return {k: {m: round(v, 1) if isinstance(v, float) else v for m, v in e.items()} for k, e in report.items()}, worst


def line(start, goal, step_deg=2.0):
    """The straight joint-space path start -> goal as poses at most `step_deg` apart (both ends included): how the arm really travels a transit move."""
    steps = max(1, math.ceil(max(abs(goal[k] - start[k]) for k in goal) / step_deg))
    return [{k: start[k] + (goal[k] - start[k]) * i / steps for k in goal} for i in range(steps + 1)]


def check(actions, profile, path_check, table_z=None, table_plane=None, phases=None, report=None):
    """Every limit a run must meet, applied to every waypoint and every step between them. ALL problems are collected and reported together, never one at a time."""
    limits, speed = profile['jointLimitsDeg'], profile['maxSpeedDegS']
    problems = []
    for joint, (low, high) in limits.items():
        values = [a[f'{joint}.pos'] for a in actions]
        if min(values) < low or max(values) > high:
            first = next(i for i, v in enumerate(values) if not low <= v <= high)
            problems.append(('OUTSIDE_COMMISSIONED_LIMITS', f'{joint}: quỹ đạo đi từ {min(values):.1f}° đến {max(values):.1f}°, phạm vi đã xác minh [{low:.1f}, {high:.1f}]° (vượt đầu tiên ở waypoint {first})'))
        fastest = max((abs(b - a) / DT for a, b in zip(values, values[1:])), default=0.0)
        if fastest > speed + 0.05:
            problems.append(('TOO_FAST', f'{joint}: nhanh nhất {fastest:.0f}°/s, giới hạn {speed:.0f}°/s'))
    grip = [a['gripper.pos'] for a in actions]
    if min(grip) < 0 or max(grip) > 100:
        problems.append(('OUTSIDE_COMMISSIONED_LIMITS', f'gripper: {min(grip):.1f}..{max(grip):.1f}%, phạm vi 0..100%'))
    if table_z is not None or table_plane is not None:
        sys.path.insert(0, str(HERE.parent / 'edge'))
        import numpy as np
        from checkik_kinematics.kinematics import SO101Kinematics
        kinematics = SO101Kinematics(HERE.parent / 'edge/checkik_kinematics/so101_new_calib.urdf')
        worst = None
        for i, action in enumerate(actions[::4]):
            x, y, z = kinematics.forward_kinematics(np.radians([action[f'{j}.pos'] for j in ARM])).position
            floor = table_plane[0] * x + table_plane[1] * y + table_plane[2] if table_plane else table_z    # the table is a plane in the FK frame (see vision.fit_table_plane)
            depth = floor - TABLE_MARGIN_M - z
            if depth > 0 and (worst is None or depth > worst[0]):
                worst = (depth, i * 4, x, y)
        if worst:
            problems.append(('BELOW_TABLE', f'bàn: đầu gắp xuống thấp hơn mặt bàn {1000 * worst[0]:.0f} mm ở waypoint {worst[1]} (x={worst[2] * 1000:.0f}, y={worst[3] * 1000:.0f} mm)'))
        engine = getattr(path_check, '__self__', None)
        if engine is not None and hasattr(engine, 'model'):       # the whole end of the arm against the same table, not only the tool point
            per_phase, worst_body = clearance(engine, kinematics, actions, phases or [None] * len(actions), table_z, table_plane, [tuple(limits[j]) for j in ARM])
            if report is not None:
                report.update(per_phase)
            if worst_body:
                problems.append(('GRIPPER_BELOW_TABLE', f'bàn: thân ngàm xuống thấp hơn mặt bàn {1000 * worst_body[0]:.0f} mm ở waypoint {worst_body[1]} (x={worst_body[2][0] * 1000:.0f}, y={worst_body[2][1] * 1000:.0f} mm)'))
    # Self-collision, waypoint by waypoint (every 50 ms, at most ~1.5 degrees apart). The only contact allowed is the one the arm already has where it starts (a resting arm
    # folded on itself: the model's meshes overlap there), and never deeper than at the start: the baseline is the first waypoint for EVERY pose, so a path cannot creep into
    # a collision a millimetre at a time and no straight chord between far-apart keyframes can cut a corner of the real path.
    depths_of = depths_function(path_check)
    if depths_of:
        hit = first_collision(corrected(depths_of, actions[0]), actions)
        if hit:
            problems.append(('APPROACH_COLLISION', f'va chạm tự thân: {" and ".join(hit[1])} ở waypoint {hit[0]}/{len(actions) - 1}'))
    else:
        for index, action in enumerate(actions):
            try:
                path_check(actions[0], action, samples=1)
            except Exception as error:
                pair = str(error).split(' collide')[0].replace('transit path: ', '')
                problems.append((getattr(error, 'code', None) or 'SELF_COLLISION', f'va chạm tự thân: {pair} ở waypoint {index}/{len(actions) - 1}'))
                break
    problems.sort(key=lambda problem: problem[0] != 'OUTSIDE_COMMISSIONED_LIMITS')      # stable: range problems first, then speed, table, collision
    if problems:
        error = Rejected(problems[0][0], ' | '.join(text for _, text in problems))
        error.problems = problems
        raise error


def fold_path(state, model_dir, commissioning, Engine):
    """A collision-free way out of where the arm stands (often folded, gripper tucked against the shoulder) to a clear working pose above it, found with the station's own
    MuJoCo self-collision check. The plan flies the same path backwards to come home. No port is opened."""
    import itertools
    import numpy as np
    sys.path.insert(0, str(HERE))
    import motion
    motion.set_limits(limits.span_from_commissioning(commissioning))
    start = np.asarray(state[:5], dtype=float)
    xyz = np.asarray(motion.fk(start).position, dtype=float)
    engine = Engine(model_dir)
    names = list(ARM)
    index = {name: i for i, name in enumerate(names)}
    GRIP = 60.0     # the plan opens the jaws before it moves
    state_box = {'error': 'no candidate'}

    def action(q):
        return {**{f'{name}.pos': float(v) for name, v in zip(names, q)}, 'gripper.pos': GRIP}

    def free(points):
        # every sampled pose (at most 2 degrees apart) is judged against the START pose's own contacts, the same rule ai_execute.check applies to the plan
        poses = [action(start)]
        for a_q, b_q in zip([start] + list(points[:-1]), points):
            steps = max(1, math.ceil(float(np.abs(b_q - a_q).max()) / 2.0))
            poses += [action(a_q + (b_q - a_q) * k / steps) for k in range(1, steps + 1)]
        hit = first_collision(corrected(engine._depths, action(start)), poses)
        if hit:
            state_box['error'] = f'{" and ".join(hit[1])} va chạm'
            return False
        if min(float(motion.fk(q).position[2]) for q in points) < float(xyz[2]) - 0.001:      # never lower than where the arm already is
            state_box['error'] = 'đường mở đi thấp hơn tư thế bắt đầu'
            return False
        return True

    def search(q_up):
        big = ['shoulder_lift', 'elbow_flex', 'wrist_flex']
        for order in itertools.permutations(big):      # one joint after another
            for pan_first in (True, False):
                stages = ([[('shoulder_pan', 1.0), ('wrist_roll', 1.0)]] if pan_first else []) + [[(joint, 1.0)] for joint in order] + ([] if pan_first else [[('shoulder_pan', 1.0), ('wrist_roll', 1.0)]])
                q, points = start.copy(), [start.copy()]
                for stage in stages:
                    nxt = q.copy()
                    for joint, _ in stage:
                        nxt[index[joint]] = q_up[index[joint]]
                    if not np.allclose(nxt, q):
                        points.append(nxt)
                    q = nxt
                if free(points):
                    return points
        return rrt(q_up)

    def rrt(q_up, seconds=14.0, step=4.0):
        """RRT-Connect in joint space between the start and the clear pose: the two trees grow towards random poses (and towards each other) through poses and
        short segments the station's collision check accepts. Deterministic (fixed seed). The result is shortcut-smoothed."""
        rng = np.random.default_rng(7)
        low = np.array([motion.LIMITS_DEG[i][0] for i in range(5)]); high = np.array([motion.LIMITS_DEG[i][1] for i in range(5)])
        lo, hi = np.minimum(low, np.minimum(start, q_up)), np.maximum(high, np.maximum(start, q_up))       # the measured start may lie in the margin band
        floor_z = float(xyz[2]) - 0.001

        def valid_pose(q):
            if float(motion.fk(q).position[2]) < floor_z:
                return False
            try:
                engine.check_path(action(start), action(q), samples=1)
            except Exception:
                return False
            return True

        def valid_edge(a_q, b_q):
            return free([a_q, b_q])

        trees = [[(start.copy(), -1)], [(q_up.copy(), -1)]]

        def nearest(tree, q):
            return min(range(len(tree)), key=lambda k: float(np.linalg.norm(tree[k][0] - q)))

        def extend(tree, target):
            k = nearest(tree, target)
            q = tree[k][0]
            delta = target - q
            norm = float(np.linalg.norm(delta))
            nxt = target.copy() if norm <= step else q + delta / norm * step
            if not valid_pose(nxt) or not valid_edge(q, nxt):
                return None
            tree.append((nxt, k))
            return len(tree) - 1

        def chain(tree, k):
            out = []
            while k != -1:
                out.append(tree[k][0]); k = tree[k][1]
            return out

        began = time.monotonic()
        swapped = False
        while time.monotonic() - began < seconds:
            target = rng.uniform(lo, hi) if rng.random() > 0.15 else (trees[1][0][0] if not swapped else trees[0][0][0])
            a_tree, b_tree = trees[0], trees[1]
            k = extend(a_tree, target)
            if k is not None:
                new = a_tree[k][0]
                while True:       # connect: keep extending the other tree towards the new pose
                    m = extend(b_tree, new)
                    if m is None:
                        break
                    if float(np.linalg.norm(b_tree[m][0] - new)) < 1e-6:
                        path_a = list(reversed(chain(a_tree, k)))
                        path_b = chain(b_tree, m)
                        points = (path_a + path_b) if not swapped else list(reversed(path_b + list(reversed(path_a))))
                        points[0], points[-1] = start.copy(), q_up.copy()
                        # shortcut: drop any waypoint the neighbours can reach directly
                        out = [points[0]]
                        n = 0
                        while n < len(points) - 1:
                            far = len(points) - 1
                            while far > n + 1 and not free([points[n], points[far]]):
                                far -= 1
                            out.append(points[far]); n = far
                        return out
            trees.reverse(); swapped = not swapped
        state_box['error'] = 'không tìm được đường nối trong thời gian cho phép'
        return None

    # the clear pose: jaws straight down, above the start (a little further out when the start is close to the base), as high as the arm reaches
    for scale in (1.0, 1.25, 1.5):
        for rise in (0.12, 0.09, 0.06):
            target = np.array([xyz[0] * scale, xyz[1] * scale, xyz[2] + rise])
            try:
                q_up = motion.solve_topdown(target)
            except motion.PlanRefused:
                state_box['error'] = 'không có tư thế làm việc phía trên điểm bắt đầu'
                continue
            if not free([q_up]):
                continue
            points = search(q_up)
            if points:
                return {'path': [[round(float(v), 3) for v in q] for q in points], 'qUp': [round(float(v), 3) for v in q_up], 'target': [round(float(v), 4) for v in target]}
    raise Rejected('NO_UNFOLD_PATH', f'không tìm được đường mở tay máy khỏi tư thế hiện tại mà không va chạm ({state_box["error"]}); đưa tay máy về tư thế thoáng hơn rồi lập lại kế hoạch')


# The gripper only closes (grasp) or opens (release) once the arm has REACHED the pose that phase is planned at; the two descents are gated too, to measure the load sag
# there before the tool gets close to the table.
GATED_PHASES = ('descend', 'grasp', 'lower', 'release')
SETTLE_TOLERANCE_DEG = 2.5               # the most the arm may still be off when the time is up (servo dead band plus the sag of a loaded arm)
SETTLE_GOAL_DEG = 1.0                    # what the load-sag loop works towards: about 5 mm at the tool, so the gripper acts where the plan says
SETTLE_MIN_SECONDS = 1.0                 # the loop gets at least this long to pull in before the looser tolerance may be accepted
SETTLE_SECONDS = 6.0
GRIP_HELD_PCT = 1.0      # measured minus commanded gripper: 1.8 % was read while the bulb's wall was held, 0.0 % with the jaws free (21/12/2026)
RECHECK_WAIT_SECONDS = 40.0
STALL_SECONDS = 1.5          # a joint that has not moved for this long although its command is STALL_COMMAND_DEG away is held by its load (or by something in the way), not lagging
STALL_MOVE_DEG = 0.4
STALL_COMMAND_DEG = 6.0
# The follower's servos are position-controlled with P=16 (half the factory value, set by LeRobot against shakiness) and I=0, so a joint carrying the arm's weight rests short
# of its goal by an amount that grows with the load (measured on the real arm: shoulder_lift 6.7 deg short at 60 deg extension, not moving at all while the goal moved 6 deg
# away). The runner closes that loop in software: it adds an integral of the remaining error to that joint's GOAL (never to torque, current or gains), bounded and rate limited.
SAG_GAIN = 0.35               # fraction of the remaining error added to the goal offset per 50 ms step
SAG_STEP_DEG = 1.2            # at most this much goal offset change per step (24 deg/s, inside the 60 deg/s speed limit)
SAG_MAX_DEG = limits.COMPENSATION_DEG
SAG_FADE_STEPS = 40           # the offset is faded out over the last second of the program so the way home starts from the plain plan


def gates_of(trajectory):
    """Indices of the first waypoint of each gripper phase: the runner waits for the measured arm there instead of trusting its own clock."""
    out, previous = set(), None
    for index, point in enumerate(trajectory.get('waypoints') or []):
        phase = point.get('phase') if isinstance(point, dict) else None
        if phase in GATED_PHASES and phase != previous:
            out.add(index)
        previous = phase
    return out


def run(actions, *, driver, profile, path_check, stop, clock=time.monotonic, sleep=time.sleep, on_sample=None, table_z=None, table_plane=None, gates=(), recheck=None, recheck_at=None, hold_end=None, phases=None):
    """Approach the first waypoint slowly, follow the trajectory, return to where the arm started. STOP or any refusal: torque off where the arm is."""
    from vista_edge import commissioning as C
    from vista_edge import executor as X
    from vista_edge.guard import ActionRefused, TrackedFollower

    result = {'state': 'FAILED', 'code': None, 'commands': 0, 'waypoints': len(actions)}

    def finish(state, code=None, detail=None):
        result.update(state=state, code=code)
        if detail:
            result['detail'] = str(detail)[:600]
        return result

    connected = False
    try:
        check(actions, profile, path_check, table_z, table_plane)
        if stop.is_set():
            return finish('STOPPED', 'STOP_REQUESTED')
        speed = min(profile.get('approachSpeedDegS', X.APPROACH_SPEED_DEG_S), profile['maxSpeedDegS'])

        def verify(present):
            outside = [f'{joint}={present.get(f"{joint}.pos")} ngoài [{low:.1f}, {high:.1f}]°' for joint, (low, high) in profile['calibrationSpanDeg'].items()
                       if not isinstance(present.get(f'{joint}.pos'), (int, float)) or not low - 3.0 <= present[f'{joint}.pos'] <= high + 3.0]
            if outside:      # every joint at once
                raise C.CommissioningError('tư thế đọc được nằm ngoài phạm vi calibration: ' + '; '.join(outside))
            C.check_pose(present, profile)
            depths_of = depths_function(path_check)
            if depths_of:       # the way out and the way back are the straight joint-space moves the runner flies, judged by the same mechanism as the plan
                for where, (a, b) in (('đường tiếp cận', (present, actions[0])), ('đường quay về', ({k: present[k] for k in actions[-1]}, actions[-1]))):
                    hit = first_collision(corrected(depths_of, present), line(a, b))
                    if hit:
                        raise Rejected('APPROACH_COLLISION', f'va chạm tự thân trên {where}: {" and ".join(hit[1])}')
            else:
                path_check(present, actions[0])
                path_check(present, actions[-1])      # the way back is the way out reversed: judged from where the arm stands, which may already touch itself at rest

        driver.connect(verify=verify)      # torque comes on here, after the pose and both transit moves passed
        connected = True
        start = driver.get_observation()
        follower = TrackedFollower(driver, lambda: not stop.is_set(), profile['jointLimitsDeg'], profile['maxSpeedDegS'], profile['maxTrackingErrorDeg'],
                                   span=profile['calibrationSpanDeg'], start=start)
        budget = len(actions) * DT + X.transit_seconds(start, actions[0], speed) + X.transit_seconds(actions[-1], start, speed) + 15.0
        began = clock()

        phase_at = lambda index: (phases[index] if phases and index < len(phases) else '?')
        sag = {joint: 0.0 for joint in ARM}       # goal offset per joint, learned while the arm stands still

        def goal(action, weight=1.0):
            """The planned action with the learned sag offset on the arm joints, kept inside the operating range. The gripper is never touched."""
            out = dict(action)
            for joint in ARM:
                low, high = profile['jointLimitsDeg'][joint]
                out[f'{joint}.pos'] = min(high, max(low, action[f'{joint}.pos'] + weight * sag[joint]))
            return out

        def settle(hold, index):
            """Keep commanding the pose the arm should be at, gripper unchanged, until the encoders agree (three reads in a row). Never closes or opens early."""
            tolerance = min(SETTLE_TOLERANCE_DEG, float(profile.get('maxTrackingErrorDeg', SETTLE_TOLERANCE_DEG)))
            goal_tolerance = min(SETTLE_GOAL_DEG, tolerance)
            good, began_settling, until, worst = 0, clock(), clock() + SETTLE_SECONDS, None
            history = []
            while clock() < until:
                if stop.is_set():
                    return finish('STOPPED', 'STOP_REQUESTED')
                follower.send_action(goal(hold), dt=DT, transit=False)
                result['commands'] += 1
                if on_sample:
                    on_sample({'t': clock() - began, 'source': 'so101-follower', 'phase': 'settle', 'step': index, 'measured': follower.measured, 'commanded': follower.expected, 'sag': dict(sag)})
                sleep(DT)
                measured = follower.measured or {}
                errors = {joint: abs(measured.get(f'{joint}.pos', 1e9) - hold[f'{joint}.pos']) for joint in ARM}
                for joint in ARM:         # the remaining error, signed, goes into the goal (but not while the guard's own tracking limit is near)
                    gap = hold[f'{joint}.pos'] - measured.get(f'{joint}.pos', hold[f'{joint}.pos'])
                    if abs(gap) > 0.3 and abs(measured.get(f'{joint}.pos', 0.0) - (follower.expected or {}).get(f'{joint}.pos', 0.0)) < 0.6 * float(profile.get('maxTrackingErrorDeg', 15.0)):
                        sag[joint] = min(SAG_MAX_DEG, max(-SAG_MAX_DEG, sag[joint] + min(SAG_STEP_DEG, max(-SAG_STEP_DEG, SAG_GAIN * gap))))
                if any(abs(v) > 0 for v in sag.values()):
                    try:       # the commands AFTER the sag offset get the same checks as the plan: range, table, self-collision, in steps small enough to stay inside the speed limit
                        offset = goal(hold)
                        steps = max(1, math.ceil(max(abs(offset[f'{j}.pos'] - hold[f'{j}.pos']) for j in ARM) / SAG_STEP_DEG))
                        ramp = [{k: hold[k] + (offset[k] - hold[k]) * i / steps for k in hold} for i in range(steps + 1)]
                        check(ramp, profile, path_check, table_z, table_plane)
                    except Rejected as error:
                        return finish('FAILED', error.code, f'lệnh sau khi bù sai số servo không đạt: {error}')
                worst = max(errors, key=errors.get)
                now = clock()
                history.append((now, dict(measured)))
                while history and now - history[0][0] > STALL_SECONDS:
                    history.pop(0)
                if history and now - history[0][0] >= STALL_SECONDS - 2 * DT and errors[worst] > tolerance:
                    commanded = follower.expected or {}
                    for joint in ARM:
                        key = f'{joint}.pos'
                        values = [m.get(key) for _, m in history if isinstance(m.get(key), (int, float))]
                        if values and max(values) - min(values) < STALL_MOVE_DEG and abs(commanded.get(key, 0.0) - values[-1]) >= STALL_COMMAND_DEG and errors[joint] > tolerance:
                            return finish('FAILED', 'ARM_STALLED', f'waypoint {index}: {joint} đứng yên ở {values[-1]:.1f}° (kế hoạch {hold[key]:.1f}°) dù lệnh đã lệch {abs(commanded[key] - values[-1]):.1f}° trong {STALL_SECONDS:g} s: servo không đủ lực giữ tư thế này hoặc bị vật cản; robot dừng, không đẩy tiếp. Pha: {phase_at(index)}.')
                good = good + 1 if errors[worst] <= (goal_tolerance if clock() - began_settling < SETTLE_SECONDS - 1.5 else tolerance) else 0
                if good >= 3 and (clock() - began_settling >= SETTLE_MIN_SECONDS or errors[worst] <= goal_tolerance):
                    return None
            return finish('FAILED', 'NOT_AT_TARGET', f'waypoint {index}: {worst} chưa tới vị trí ({errors[worst]:.1f}° > {tolerance:g}°); kẹp không đóng/mở')

        def follow(sequence, phase, transit):
            nonlocal budget
            for index, action in enumerate(sequence):
                if stop.is_set():
                    return finish('STOPPED', 'STOP_REQUESTED')
                if not clock() - began < budget:
                    return finish('TIMED_OUT', 'RUN_TIMEOUT')
                if phase == 'program' and index in gates and index > 0:
                    ended = settle(sequence[index - 1] | {'gripper.pos': sequence[index - 1]['gripper.pos']}, index)
                    if ended:
                        return ended
                if phase == 'program' and recheck and index == recheck_at and index > 0:
                    waited = clock()
                    confirmed = recheck()
                    budget += clock() - waited
                    if stop.is_set():
                        return finish('STOPPED', 'STOP_REQUESTED')
                    if not confirmed:
                        return abort(sequence[:index], 'TARGET_NOT_CONFIRMED', 'Không xác nhận lại được bóng ở pre-grasp: không hạ xuống, tay máy đã quay về theo đường cũ.')
                if phase == 'program' and hold_end is not None and index == hold_end and follower.measured:
                    residual = follower.measured.get('gripper.pos', 0.0) - action['gripper.pos']      # jaws kept apart by something between them; empty jaws reach the command
                    result.update(gripResidualPct=round(residual, 2), gripHeld=residual >= GRIP_HELD_PCT)
                follower.send_action(goal(action, min(1.0, (len(sequence) - index) / SAG_FADE_STEPS)) if phase == 'program' else action, dt=DT, transit=transit)
                result['commands'] += 1
                if on_sample:
                    on_sample({'t': clock() - began, 'source': 'so101-follower', 'phase': phase, 'step': index if phase == 'program' else None, 'measured': follower.measured, 'commanded': follower.expected})
                sleep(DT)
            return None

        back = {key: start[key] for key in actions[-1]}

        def abort(flown, code, detail):
            """Nothing has been grasped yet: go back along the part of the checked plan already flown, then home."""
            for index, action in enumerate(reversed(flown)):
                if stop.is_set():
                    return finish('STOPPED', 'STOP_REQUESTED')
                follower.send_action(goal(action, max(0.0, 1.0 - index / SAG_FADE_STEPS)), dt=DT, transit=False)
                result['commands'] += 1
                sleep(DT)
            return follow(X.transit(flown[0], back, speed), 'return', True) or finish('FAILED', code, detail)
        for sequence, phase, transit in ((X.transit(start, actions[0], speed), 'approach', True), (actions, 'program', False), (X.transit(actions[-1], back, speed), 'return', True)):
            ended = follow(sequence, phase, transit)
            if ended:
                return ended
        if result.get('gripHeld') is False:
            return finish('COMPLETED', 'GRASP_NOT_CONFIRMED', f'Ngàm khép hết sau khi nâng (dư {result["gripResidualPct"]}%): có vẻ không giữ được bóng.')
        return finish('COMPLETED')
    except Rejected as error:
        return finish('FAILED', error.code, error)
    except C.CommissioningError as error:
        return finish('FAILED', 'OUTSIDE_COMMISSIONED_LIMITS', error)
    except ActionRefused as error:
        return finish('STOPPED' if stop.is_set() else 'FAILED', error.code)
    except Exception as error:   # a driver fault ends the run; it is reported, never hidden
        return finish('FAILED', getattr(error, 'code', None) or f'DRIVER_ERROR:{type(error).__name__}')
    finally:
        if connected:
            driver.disconnect()   # torque off


def bridge(start, goal, speed):
    """The short move from where the arm stands to the first action of a block. Unlike X.transit it has no minimum duration (that one is for leaving or reaching the rest pose):
    a block asked for from the measured pose starts within a degree or two of it, and two seconds of crawling between blocks would be a stop in the middle of the task."""
    from vista_edge import executor as X
    joints = max(abs(goal[f'{j}.pos'] - start[f'{j}.pos']) for j in ARM)
    gripper = abs(goal['gripper.pos'] - start['gripper.pos'])
    seconds = max(joints / speed, gripper / X.GRIPPER_SPEED_PCT_S)
    if joints < 0.15 and gripper < 0.5:
        return []
    ticks = max(1, math.ceil(seconds / DT))
    return [{key: start[key] + (goal[key] - start[key]) * k / ticks for key in goal} for k in range(1, ticks + 1)]


ROLLOUT_MAX_SECONDS = 120.0       # the station's own plan limit (MAX_WAYPOINTS * DT)


def rollout(*, driver, profile, path_check, stop, inbox, send, clock=time.monotonic, sleep=time.sleep, on_sample=None, table_z=None, table_plane=None,
            duration_s, inference_timeout_s, return_to_start=True, initial_pose=None):
    """Closed-loop rollout of a learned policy, the way LeRobot's own rollout runs one: observe, let the policy answer with a block of actions, send them, and when the block is
    used up observe again and ask for the next one, until the time budget ends or STOP. Every block goes through the SAME checks as a plan (joint range, speed, table, self-collision)
    before any of it is sent, starting from where the arm stands; the follower's tracking guard, STOP and the driver's torque-off are the run()'s own. The arm is never sent home
    between blocks: only once, at the end, if `return_to_start`. Running out of time is the end of the BUDGET, not proof that the task was done.
    `inbox` yields the Desktop's messages: {'op': 'actions', 'seq', 'trajectory'} (a block already resampled to DT from the measured pose it was asked for), {'op': 'error', 'code',
    'message'}; `send` writes the arm's pose to ask for the next block."""
    from vista_edge import commissioning as C
    from vista_edge import executor as X
    from vista_edge.guard import ActionRefused, TrackedFollower
    import queue

    result = {'state': 'FAILED', 'code': None, 'commands': 0, 'chunks': 0, 'steps': 0, 'waitSeconds': 0.0, 'endReason': None, 'joins': []}
    current = {'seq': 0}

    def finish(state, code=None, detail=None, reason=None):
        result.update(state=state, code=code, endReason=reason or code or state)
        if detail:
            result['detail'] = str(detail)[:600]
        return result

    connected = False
    try:
        if not 0 < duration_s <= ROLLOUT_MAX_SECONDS:
            raise Rejected('BAD_DURATION', f'thời gian chạy phải trong (0, {ROLLOUT_MAX_SECONDS:g}] giây')
        if stop.is_set():
            return finish('STOPPED', 'STOP_REQUESTED')
        speed = min(profile.get('approachSpeedDegS', X.APPROACH_SPEED_DEG_S), profile['maxSpeedDegS'])

        def verify(present):
            outside = [f'{joint}={present.get(f"{joint}.pos")} ngoài [{low:.1f}, {high:.1f}]°' for joint, (low, high) in profile['calibrationSpanDeg'].items()
                       if not isinstance(present.get(f'{joint}.pos'), (int, float)) or not low - 3.0 <= present[f'{joint}.pos'] <= high + 3.0]
            if outside:
                raise C.CommissioningError('tư thế đọc được nằm ngoài phạm vi calibration: ' + '; '.join(outside))
            C.check_pose(present, profile)

        driver.connect(verify=verify)
        connected = True
        start = driver.get_observation()
        follower = TrackedFollower(driver, lambda: not stop.is_set(), profile['jointLimitsDeg'], profile['maxSpeedDegS'], profile['maxTrackingErrorDeg'],
                                   span=profile['calibrationSpanDeg'], start=start)
        began = clock()
        held = {key: float(start[key]) for key in [*(f'{j}.pos' for j in ARM), 'gripper.pos']}

        def step(action, phase, transit):
            nonlocal held
            follower.send_action(action, dt=DT, transit=transit)
            held = {key: float(action[key]) for key in held}
            result['commands'] += 1
            if on_sample:
                on_sample({'t': clock() - began, 'source': 'so101-follower', 'phase': phase, 'chunk': current['seq'], 'step': result['steps'] if phase == 'policy' else None, 'measured': follower.measured, 'commanded': follower.expected})
            sleep(DT)

        if initial_pose:
            # A model's own start pose (a checkpoint is only trusted near the states it was trained on). Rest -> pose goes through the same transit and the same checks as every other move
            # (joint limits, speed, table, self-collision) and is judged BEFORE any of it is sent. It changes no calibration: the numbers are joint degrees in this robot's own convention.
            goal = {f'{j}.pos': float(initial_pose[i]) for i, j in enumerate(ARM)}
            goal['gripper.pos'] = float(initial_pose[5])
            lead = list(X.transit(held, goal, speed))
            check(lead, profile, path_check, table_z, table_plane)
            for action in lead:
                if stop.is_set():
                    return finish('STOPPED', 'STOP_REQUESTED')
                step(action, 'initial', True)
            result['initialPose'] = 'REACHED'
        seq = 0
        while clock() - began < duration_s:
            if stop.is_set():
                return finish('STOPPED', 'STOP_REQUESTED')
            seq += 1
            current['seq'] = seq
            waited = clock()
            send({'seq': seq, 'pose': {k: round(float(v), 3) for k, v in (follower.measured or held).items()}, 'elapsed': round(clock() - began, 2)})
            block = None
            while block is None:                      # the arm holds where it is while the policy thinks; a stale answer (another seq) is dropped, never run
                if stop.is_set():
                    return finish('STOPPED', 'STOP_REQUESTED')
                if clock() - began >= duration_s:
                    return finish('COMPLETED', 'DURATION_REACHED', reason='DURATION')
                if clock() - waited > inference_timeout_s:
                    return finish('FAILED', 'POLICY_TIMEOUT', f'không nhận được action mới sau {inference_timeout_s:g} s')
                try:
                    message = inbox.get(timeout=DT)
                except queue.Empty:
                    step(held, 'wait', False)
                    continue
                if message.get('op') == 'error':
                    return finish('FAILED', message.get('code') or 'POLICY_FAILED', message.get('message'))
                if message.get('op') == 'actions' and message.get('seq') == seq:
                    block = message
            result['waitSeconds'] = round(result['waitSeconds'] + clock() - waited, 2)
            rows = actions_of({'waypoints': block['trajectory']})
            join = {'seq': seq, 'jumpDeg': round(max(abs(rows[0][f'{j}.pos'] - held[f'{j}.pos']) for j in ARM), 2), 'gripperJump': round(abs(rows[0]['gripper.pos'] - held['gripper.pos']), 2),
                    'gripperTarget': {'first': round(rows[0]['gripper.pos'], 1), 'min': round(min(r['gripper.pos'] for r in rows), 1), 'max': round(max(r['gripper.pos'] for r in rows), 1)},
                    'measuredGripper': round(float((follower.measured or held).get('gripper.pos', 0.0)), 1)}
            if len(result['joins']) < 200:
                result['joins'].append(join)
            sequence = [*bridge(held, rows[0], speed), *rows]
            check(sequence, profile, path_check, table_z, table_plane)
            result['chunks'] += 1
            for index, action in enumerate(sequence):
                if stop.is_set():
                    return finish('STOPPED', 'STOP_REQUESTED')
                if clock() - began >= duration_s:
                    break
                step(action, 'policy' if index >= len(sequence) - len(rows) else 'approach', index < len(sequence) - len(rows))
                result['steps'] += 1 if index >= len(sequence) - len(rows) else 0
        if return_to_start:
            back = {key: start[key] for key in held}
            ramp = list(X.transit(held, back, speed))
            check(ramp, profile, path_check, table_z, table_plane)
            for action in ramp:
                if stop.is_set():
                    return finish('STOPPED', 'STOP_REQUESTED')
                step(action, 'return', True)
        return finish('COMPLETED', 'DURATION_REACHED', reason='DURATION')
    except Rejected as error:
        return finish('FAILED', error.code, error)
    except C.CommissioningError as error:
        return finish('FAILED', 'OUTSIDE_COMMISSIONED_LIMITS', error)
    except ActionRefused as error:
        return finish('STOPPED' if stop.is_set() else 'FAILED', error.code)
    except Exception as error:
        return finish('FAILED', getattr(error, 'code', None) or f'DRIVER_ERROR:{type(error).__name__}')
    finally:
        if connected:
            driver.disconnect()


def rollout_main(a, profile, Engine, from_commissioning, TelemetryEmitter):
    import queue
    if not a.confirm_physical:
        raise Rejected('NOT_CONFIRMED', 'a physical run needs --confirm-physical')
    stop, inbox = threading.Event(), queue.Queue()
    for name in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(name, lambda *_: stop.set())

    def read():
        for line in sys.stdin:
            text = line.strip()
            if text == 'STOP':
                break
            try:
                message = json.loads(text)
            except ValueError:
                continue
            if isinstance(message, dict) and message.get('op') == 'stop':
                break
            if isinstance(message, dict):
                inbox.put(message)
        stop.set()      # STOP, or a closed pipe: the Desktop is gone

    threading.Thread(target=read, daemon=True).start()
    lock = threading.Lock()

    def write(message):
        with lock:
            print(json.dumps(message), flush=True)

    telemetry = TelemetryEmitter(write)
    plane = json.loads(a.table_plane) if a.table_plane else None
    trace = []

    def sample(item):
        telemetry.offer(item)
        if len(trace) < 4000 and (not trace or item['t'] - trace[-1]['t'] >= 0.1):
            trace.append({'t': round(item['t'], 2), 'phase': item.get('phase'), 'step': item.get('step'), 'measured': {k: round(v, 2) for k, v in (item.get('measured') or {}).items()},
                          'commanded': {k: round(v, 2) for k, v in (item.get('commanded') or {}).items()}})

    try:
        outcome = rollout(driver=from_commissioning(profile), profile=profile, path_check=Engine(a.model_dir).check_path, stop=stop, inbox=inbox,
                          send=lambda need: write({'type': 'need', **need}), on_sample=sample, table_z=a.table_z, table_plane=plane, duration_s=a.duration or 0.0,
                          inference_timeout_s=a.inference_timeout, return_to_start=not a.no_return,
                          initial_pose=json.loads(a.initial_pose) if a.initial_pose else None)
    finally:
        telemetry.close()
    if a.trace_file:
        try:
            Path(a.trace_file).write_text(json.dumps({'outcome': outcome, 'trace': trace}))
        except OSError:
            pass
    return emit('result', **{k: v for k, v in outcome.items() if k != 'joins'}, joinCount=len(outcome.get('joins') or []), maxJoinJumpDeg=max([j['jumpDeg'] for j in outcome.get('joins') or []] or [0.0]))


def main(argv=None):
    ap = argparse.ArgumentParser(prog='vista-ai-execute')
    ap.add_argument('mode', choices=['pose', 'pose-server', 'fold-path', 'check', 'run', 'rollout'])
    ap.add_argument('--agent-dir', required=True)
    ap.add_argument('--commissioning', required=True)
    ap.add_argument('--model-dir')
    ap.add_argument('--trajectory')
    ap.add_argument('--state', help='fold-path: the five arm joints in degrees, as JSON')
    ap.add_argument('--confirm-physical', action='store_true')
    ap.add_argument('--duration', type=float, help='rollout: the time budget in seconds')
    ap.add_argument('--inference-timeout', type=float, default=30.0, help='rollout: how long to wait for the next block of actions')
    ap.add_argument('--no-return', action='store_true', help='rollout: leave the arm where the budget ended')
    ap.add_argument('--initial-pose', help='rollout: six joint degrees (pan, lift, elbow, wrist flex, wrist roll, gripper) the arm moves to from rest before the policy starts')
    ap.add_argument('--trace-file', help='rollout: where to write the measured/commanded trace of the run')
    ap.add_argument('--table-z', type=float)
    ap.add_argument('--table-plane', help='JSON [a, b, c]')
    a = ap.parse_args(argv)
    sys.path.insert(0, a.agent_dir)
    try:
        from vista_edge import commissioning as C
        from vista_edge.mujoco_engine import Engine
        from vista_edge.so101_adapter import from_commissioning
        from vista_edge.telemetry import TelemetryEmitter
        profile = C.load(a.commissioning)
        profile = {**profile, 'jointLimitsDeg': limits.operating_limits(profile, a.commissioning)}     # the verified range of THIS arm, not the agent's fixed student-program +-90
        if a.mode == 'pose-server':
            # Calibration: the slow part of a pose read is importing LeRobot. Import once, then answer READ lines; each read still opens and closes the bus (torque off)
            # exactly like the one-shot `pose`, so nothing holds the port between reads. Never writes a goal, never enables torque.
            adapter = from_commissioning(profile)
            emit('ready')
            for line in sys.stdin:
                command = line.strip()
                if command == 'QUIT':
                    break
                if command == 'READ':
                    try:
                        pose = adapter.read_pose()
                        emit('result', pose={name: round(float(value), 2) for name, value in pose.items()})
                    except Exception as error:   # reported to the caller, the server stays up
                        emit('error', code='POSE_FAILED', message=str(error)[:200])
            return 0
        if a.mode == 'pose':
            pose = from_commissioning(profile).read_pose()
            return emit('result', pose={name: round(float(value), 2) for name, value in pose.items()})
        if a.mode == 'fold-path':
            return emit('result', **fold_path(json.loads(a.state), a.model_dir, a.commissioning, Engine))
        if a.mode == 'rollout':
            return rollout_main(a, profile, Engine, from_commissioning, TelemetryEmitter)
        trajectory = json.loads(Path(a.trajectory).read_text())
        actions, table_z, table_plane = actions_of(trajectory), trajectory.get('tableZ'), trajectory.get('tablePlane')
        path_check = Engine(a.model_dir).check_path
        if a.mode == 'check':
            report = {}
            check(actions, profile, path_check, table_z, table_plane, phases=[p.get('phase') for p in trajectory['waypoints']], report=report)
            return emit('result', ok=True, waypoints=len(actions), seconds=round(len(actions) * DT, 1), robotId=profile['robotId'], clearance=report)
        if not a.confirm_physical:
            raise Rejected('NOT_CONFIRMED', 'a physical run needs --confirm-physical')
        stop = threading.Event()
        answered, answer = threading.Event(), []
        for name in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(name, lambda *_: stop.set())

        def read():
            for line in sys.stdin:
                if line.strip() == 'STOP':
                    break
                if line.strip() in ('GO', 'ABORT'):
                    answer.append(line.strip())
                    answered.set()
            stop.set()      # a closed pipe means the Desktop is gone

        threading.Thread(target=read, daemon=True).start()
        lock = threading.Lock()

        def write(message):
            with lock:
                print(json.dumps(message), flush=True)

        telemetry = TelemetryEmitter(write)
        trace = []

        def sample(item):
            telemetry.offer(item)
            if len(trace) < 4000 and (not trace or item['t'] - trace[-1]['t'] >= 0.1):     # commanded against encoder feedback, 10 per second, for checking FK afterwards
                trace.append({'t': round(item['t'], 2), 'phase': item.get('phase'), 'chunk': item.get('chunk'), 'step': item.get('step'), 'sag': item.get('sag'), 'measured': {k: round(v, 2) for k, v in (item.get('measured') or {}).items()}, 'commanded': {k: round(v, 2) for k, v in (item.get('commanded') or {}).items()}})

        phases = [p.get('phase') for p in trajectory['waypoints']]

        def confirm():
            answered.clear(); answer.clear()
            write({'type': 'recheck'})
            answered.wait(RECHECK_WAIT_SECONDS)      # no answer is a no
            return answer[-1:] == ['GO']

        outcome = {'state': 'FAILED', 'code': 'RUN_ABORTED'}
        try:
            outcome = run(actions, driver=from_commissioning(profile), profile=profile, path_check=path_check, stop=stop, on_sample=sample, table_z=table_z, table_plane=table_plane, gates=gates_of(trajectory), phases=phases,
                          recheck=confirm if trajectory.get('recheck') is True and 'descend' in phases else None, recheck_at=phases.index('descend') if 'descend' in phases else None,
                          hold_end=phases.index('transfer') if 'transfer' in phases else None)
        finally:
            telemetry.close()
            try:
                keep = Path(a.trajectory).with_name('last-run-trace.json')       # next to the plan, in the app's own data folder
                keep.write_text(json.dumps({'phases': phases, 'trace': trace}))
                if outcome.get('state') != 'COMPLETED' or outcome.get('code'):     # the next run must not erase the evidence of this one
                    Path(a.trajectory).with_name('failed-run.json').write_text(json.dumps({'outcome': outcome, 'waypoints': trajectory['waypoints'], 'trace': trace}))
            except OSError:
                pass
        return emit('result', **outcome)
    except Exception as error:
        emit('error', code=getattr(error, 'code', None) or type(error).__name__, message=str(error)[:300])
        return 1


if __name__ == '__main__':
    sys.exit(main() or 0)
