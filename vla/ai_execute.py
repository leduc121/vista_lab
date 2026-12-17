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


def check(actions, profile, path_check, table_z=None, table_plane=None):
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
    # Self-collision, waypoint by waypoint (every 50 ms, at most ~1.5 degrees apart). The only contact allowed is the one the arm already has where it starts (a resting arm
    # folded on itself: the model's meshes overlap there), and never deeper than at the start: the baseline is the first waypoint for EVERY pose, so a path cannot creep into
    # a collision a millimetre at a time and no straight chord between far-apart keyframes can cut a corner of the real path.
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
        try:
            engine.check_path(action(start), action(points[0]), samples=1)
            for a_q, b_q in zip(points, points[1:]):
                steps = max(1, math.ceil(float(np.abs(b_q - a_q).max()) / 2.0))
                for k in range(1, steps + 1):
                    engine.check_path(action(start), action(a_q + (b_q - a_q) * k / steps), samples=1)
        except Exception as error:
            state_box['error'] = str(error)[:140]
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
# The follower's servos are position-controlled with P=16 (half the factory value, set by LeRobot against shakiness) and I=0, so a joint carrying the arm's weight rests short
# of its goal by an amount that grows with the load (measured on the real arm: shoulder_lift 6.7 deg short at 60 deg extension, not moving at all while the goal moved 6 deg
# away). The runner closes that loop in software: it adds an integral of the remaining error to that joint's GOAL (never to torque, current or gains), bounded and rate limited.
SAG_GAIN = 0.35               # fraction of the remaining error added to the goal offset per 50 ms step
SAG_STEP_DEG = 1.2            # at most this much goal offset change per step (24 deg/s, inside the 60 deg/s speed limit)
SAG_MAX_DEG = 8.0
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


def run(actions, *, driver, profile, path_check, stop, clock=time.monotonic, sleep=time.sleep, on_sample=None, table_z=None, table_plane=None, gates=()):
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
            path_check(present, actions[0])
            path_check(present, actions[-1])      # the way back is the way out reversed: judged from where the arm stands, which may already touch itself at rest

        driver.connect(verify=verify)      # torque comes on here, after the pose and both transit moves passed
        connected = True
        start = driver.get_observation()
        follower = TrackedFollower(driver, lambda: not stop.is_set(), profile['jointLimitsDeg'], profile['maxSpeedDegS'], profile['maxTrackingErrorDeg'],
                                   span=profile['calibrationSpanDeg'], start=start)
        budget = len(actions) * DT + X.transit_seconds(start, actions[0], speed) + X.transit_seconds(actions[-1], start, speed) + 15.0
        began = clock()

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
                good = good + 1 if errors[worst] <= (goal_tolerance if clock() - began_settling < SETTLE_SECONDS - 1.5 else tolerance) else 0
                if good >= 3 and (clock() - began_settling >= SETTLE_MIN_SECONDS or errors[worst] <= goal_tolerance):
                    return None
            return finish('FAILED', 'NOT_AT_TARGET', f'waypoint {index}: {worst} chưa tới vị trí ({errors[worst]:.1f}° > {tolerance:g}°); kẹp không đóng/mở')

        def follow(sequence, phase, transit):
            for index, action in enumerate(sequence):
                if stop.is_set():
                    return finish('STOPPED', 'STOP_REQUESTED')
                if not clock() - began < budget:
                    return finish('TIMED_OUT', 'RUN_TIMEOUT')
                if phase == 'program' and index in gates and index > 0:
                    ended = settle(sequence[index - 1] | {'gripper.pos': sequence[index - 1]['gripper.pos']}, index)
                    if ended:
                        return ended
                follower.send_action(goal(action, min(1.0, (len(sequence) - index) / SAG_FADE_STEPS)) if phase == 'program' else action, dt=DT, transit=transit)
                result['commands'] += 1
                if on_sample:
                    on_sample({'t': clock() - began, 'source': 'so101-follower', 'phase': phase, 'step': index if phase == 'program' else None, 'measured': follower.measured, 'commanded': follower.expected})
                sleep(DT)
            return None

        back = {key: start[key] for key in actions[-1]}
        for sequence, phase, transit in ((X.transit(start, actions[0], speed), 'approach', True), (actions, 'program', False), (X.transit(actions[-1], back, speed), 'return', True)):
            ended = follow(sequence, phase, transit)
            if ended:
                return ended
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


def main(argv=None):
    ap = argparse.ArgumentParser(prog='vista-ai-execute')
    ap.add_argument('mode', choices=['pose', 'pose-server', 'fold-path', 'check', 'run'])
    ap.add_argument('--agent-dir', required=True)
    ap.add_argument('--commissioning', required=True)
    ap.add_argument('--model-dir')
    ap.add_argument('--trajectory')
    ap.add_argument('--state', help='fold-path: the five arm joints in degrees, as JSON')
    ap.add_argument('--confirm-physical', action='store_true')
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
        trajectory = json.loads(Path(a.trajectory).read_text())
        actions, table_z, table_plane = actions_of(trajectory), trajectory.get('tableZ'), trajectory.get('tablePlane')
        path_check = Engine(a.model_dir).check_path
        if a.mode == 'check':
            check(actions, profile, path_check, table_z, table_plane)
            return emit('result', ok=True, waypoints=len(actions), seconds=round(len(actions) * DT, 1), robotId=profile['robotId'])
        if not a.confirm_physical:
            raise Rejected('NOT_CONFIRMED', 'a physical run needs --confirm-physical')
        stop = threading.Event()
        for name in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(name, lambda *_: stop.set())

        def read():
            for line in sys.stdin:
                if line.strip() == 'STOP':
                    break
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
                trace.append({'t': round(item['t'], 2), 'phase': item.get('phase'), 'step': item.get('step'), 'sag': item.get('sag'), 'measured': {k: round(v, 2) for k, v in (item.get('measured') or {}).items()}, 'commanded': {k: round(v, 2) for k, v in (item.get('commanded') or {}).items()}})

        try:
            outcome = run(actions, driver=from_commissioning(profile), profile=profile, path_check=path_check, stop=stop, on_sample=sample, table_z=table_z, table_plane=table_plane, gates=gates_of(trajectory))
        finally:
            telemetry.close()
            try:
                keep = Path(a.trajectory).with_name('last-run-trace.json')       # next to the plan, in the app's own data folder
                keep.write_text(json.dumps({'phases': [p.get('phase') for p in trajectory['waypoints']], 'trace': trace}))
            except OSError:
                pass
        return emit('result', **outcome)
    except Exception as error:
        emit('error', code=getattr(error, 'code', None) or type(error).__name__, message=str(error)[:300])
        return 1


if __name__ == '__main__':
    sys.exit(main() or 0)
