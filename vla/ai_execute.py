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
    """The same limits an approved program must meet, applied to every waypoint and every step between them."""
    limits, speed = profile['jointLimitsDeg'], profile['maxSpeedDegS']
    for i, action in enumerate(actions):
        for joint, (low, high) in limits.items():
            if not low <= action[f'{joint}.pos'] <= high:
                raise Rejected('OUTSIDE_COMMISSIONED_LIMITS', f'waypoint {i}: {joint}={action[f"{joint}.pos"]} outside [{low:.0f}, {high:.0f}]')
            if i and abs(action[f'{joint}.pos'] - actions[i - 1][f'{joint}.pos']) / DT > speed + 0.05:
                raise Rejected('TOO_FAST', f'waypoint {i}: {joint} faster than {speed:.0f} deg/s')
        if not 0 <= action['gripper.pos'] <= 100:
            raise Rejected('OUTSIDE_COMMISSIONED_LIMITS', f'waypoint {i}: gripper outside 0..100')
    if table_z is not None or table_plane is not None:
        sys.path.insert(0, str(HERE.parent / 'edge'))
        import numpy as np
        from checkik_kinematics.kinematics import SO101Kinematics
        kinematics = SO101Kinematics(HERE.parent / 'edge/checkik_kinematics/so101_new_calib.urdf')
        for i, action in enumerate(actions[::4]):
            x, y, z = kinematics.forward_kinematics(np.radians([action[f'{j}.pos'] for j in ARM])).position
            floor = table_plane[0] * x + table_plane[1] * y + table_plane[2] if table_plane else table_z    # the table is a plane in the FK frame (see vision.fit_table_plane)
            if z < floor - TABLE_MARGIN_M:
                raise Rejected('BELOW_TABLE', f'waypoint {i * 4}: the gripper would be {1000 * (floor - z):.0f} mm under the table at x={x * 1000:.0f}, y={y * 1000:.0f} mm')
    # self-collision along the whole path (the check samples straight segments between successive poses)
    step = max(1, len(actions) // 60)
    keys = actions[::step] + [actions[-1]]
    for a, b in zip(keys, keys[1:]):
        path_check(a, b, samples=8)


def run(actions, *, driver, profile, path_check, stop, clock=time.monotonic, sleep=time.sleep, on_sample=None, table_z=None, table_plane=None):
    """Approach the first waypoint slowly, follow the trajectory, return to where the arm started. STOP or any refusal: torque off where the arm is."""
    from vista_edge import commissioning as C
    from vista_edge import executor as X
    from vista_edge.guard import ActionRefused, TrackedFollower

    result = {'state': 'FAILED', 'code': None, 'commands': 0, 'waypoints': len(actions)}

    def finish(state, code=None):
        result.update(state=state, code=code)
        return result

    connected = False
    try:
        check(actions, profile, path_check, table_z, table_plane)
        if stop.is_set():
            return finish('STOPPED', 'STOP_REQUESTED')
        speed = min(profile.get('approachSpeedDegS', X.APPROACH_SPEED_DEG_S), profile['maxSpeedDegS'])

        def verify(present):
            C.check_pose(present, profile)
            path_check(present, actions[0])
            path_check(actions[-1], present)

        driver.connect(verify=verify)      # torque comes on here, after the pose and both transit moves passed
        connected = True
        start = driver.get_observation()
        follower = TrackedFollower(driver, lambda: not stop.is_set(), profile['jointLimitsDeg'], profile['maxSpeedDegS'], profile['maxTrackingErrorDeg'],
                                   span=profile['calibrationSpanDeg'], start=start)
        budget = len(actions) * DT + X.transit_seconds(start, actions[0], speed) + X.transit_seconds(actions[-1], start, speed) + 15.0
        began = clock()

        def follow(sequence, phase, transit):
            for action in sequence:
                if stop.is_set():
                    return finish('STOPPED', 'STOP_REQUESTED')
                if not clock() - began < budget:
                    return finish('TIMED_OUT', 'RUN_TIMEOUT')
                follower.send_action(action, dt=DT, transit=transit)
                result['commands'] += 1
                if on_sample:
                    on_sample({'t': clock() - began, 'source': 'so101-follower', 'phase': phase, 'step': None, 'measured': follower.measured, 'commanded': follower.expected})
                sleep(DT)
            return None

        back = {key: start[key] for key in actions[-1]}
        for sequence, phase, transit in ((X.transit(start, actions[0], speed), 'approach', True), (actions, 'program', False), (X.transit(actions[-1], back, speed), 'return', True)):
            ended = follow(sequence, phase, transit)
            if ended:
                return ended
        return finish('COMPLETED')
    except Rejected as error:
        return finish('FAILED', error.code)
    except C.CommissioningError:
        return finish('FAILED', 'OUTSIDE_COMMISSIONED_LIMITS')
    except ActionRefused as error:
        return finish('STOPPED' if stop.is_set() else 'FAILED', error.code)
    except Exception as error:   # a driver fault ends the run; it is reported, never hidden
        return finish('FAILED', getattr(error, 'code', None) or f'DRIVER_ERROR:{type(error).__name__}')
    finally:
        if connected:
            driver.disconnect()   # torque off


def main(argv=None):
    ap = argparse.ArgumentParser(prog='vista-ai-execute')
    ap.add_argument('mode', choices=['pose', 'pose-server', 'check', 'run'])
    ap.add_argument('--agent-dir', required=True)
    ap.add_argument('--commissioning', required=True)
    ap.add_argument('--model-dir')
    ap.add_argument('--trajectory')
    ap.add_argument('--confirm-physical', action='store_true')
    a = ap.parse_args(argv)
    sys.path.insert(0, a.agent_dir)
    try:
        from vista_edge import commissioning as C
        from vista_edge.mujoco_engine import Engine
        from vista_edge.so101_adapter import from_commissioning
        from vista_edge.telemetry import TelemetryEmitter
        profile = C.load(a.commissioning)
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
        try:
            outcome = run(actions, driver=from_commissioning(profile), profile=profile, path_check=path_check, stop=stop, on_sample=telemetry.offer, table_z=table_z, table_plane=table_plane)
        finally:
            telemetry.close()
        return emit('result', **outcome)
    except Exception as error:
        emit('error', code=getattr(error, 'code', None) or type(error).__name__, message=str(error)[:300])
        return 1


if __name__ == '__main__':
    sys.exit(main() or 0)
