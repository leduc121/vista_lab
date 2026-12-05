"""Teleoperation is native LeLab: Leader.get_action() -> Follower.send_action(). Runs the REAL installed lelab.teleoperate with the real lerobot
SO101 classes on a fake Feetech bus (no serial port, no motor), with the VISTA guard loaded exactly as the Desktop loads it (sitecustomize)."""
import contextlib, json, os, subprocess, sys, tempfile, textwrap, time, types, unittest
from pathlib import Path

GUARD_DIR = Path(__file__).resolve().parents[1]
try:
    import lerobot, lelab  # noqa: F401
    HAVE_LELAB = True
except ImportError:
    HAVE_LELAB = False

# Executed in a fresh interpreter so sitecustomize runs before anything imports lerobot, as in the Desktop service.
HARNESS = textwrap.dedent('''
    import contextlib, inspect, json, sys, time, types
    import vista_action_guard as G
    from lerobot.robots.so_follower import so_follower as F
    from lerobot.teleoperators.so_leader import so_leader as L

    CAL = {'shoulder_pan': (645, 3436), 'shoulder_lift': (829, 3266), 'elbow_flex': (901, 3162), 'wrist_flex': (747, 3140), 'wrist_roll': (118, 3994), 'gripper': (1287, 2795)}
    LOG = []
    SCENARIO = json.loads(sys.argv[1])

    class Bus:
        def __init__(self, port, motors, calibration=None):
            self.role = 'leader' if port.endswith('LEADER') else 'follower'
            norm = lambda n: types.SimpleNamespace(value='range_0_100' if n == 'gripper' else 'degrees')
            self.motors = {n: types.SimpleNamespace(model='sts3215', norm_mode=norm(n)) for n in CAL}
            self.calibration = {n: types.SimpleNamespace(range_min=a, range_max=b) for n, (a, b) in CAL.items()}
            self.model_resolution_table = {'sts3215': 4096}
            self.present = dict(SCENARIO[self.role]); self.goal = dict(SCENARIO.get('stale_goal') or self.present)
            self.is_connected = False; self.is_calibrated = True
        def connect(self, *a, **k): self.is_connected = True
        def disconnect(self, disable_torque=True): LOG.append((self.role, 'disconnect', disable_torque)); self.is_connected = False
        def write_calibration(self, *a, **k): pass
        def configure_motors(self, *a, **k): pass
        def disable_torque(self, *a, **k): LOG.append((self.role, 'torque_off'))
        def enable_torque(self, *a, **k): LOG.append((self.role, 'torque_on', dict(self.goal)))
        @contextlib.contextmanager
        def torque_disabled(self, *a):
            self.disable_torque()
            try: yield
            finally: self.enable_torque()
        def sync_read(self, name, *a, **k): return dict(self.present)
        def sync_write(self, name, values, *a, **k):
            if name == 'Goal_Position': LOG.append((self.role, 'goal', dict(values))); self.goal.update(values); self.present.update(values)
        def write(self, name, motor, value, *a, **k):
            if name == 'Goal_Position': self.sync_write(name, {motor: value})

    guard = G.Guard(); G.install(guard, Bus)
    F.FeetechMotorsBus = Bus; L.FeetechMotorsBus = Bus
    import lelab.teleoperate as T
    T.setup_calibration_files = lambda a, b: ('test_leader', 'test_follower')
    request = T.TeleoperateRequest(leader_port='FAKE-LEADER', follower_port='FAKE-FOLLOWER', leader_config='a.json', follower_config='b.json')
    started = T.handle_start_teleoperation(request)
    time.sleep(0.15)
    stopped = T.handle_stop_teleoperation()
    time.sleep(0.05)
    from lerobot.robots.so_follower.so_follower import SOFollower
    print("RESULT " + json.dumps({
        'started': started.get('success'), 'stopped': stopped.get('success'), 'log': LOG, 'refusals': guard.refusals,
        'last': guard.last_refusal and guard.last_refusal['code'],
        'send_action_file': inspect.unwrap(SOFollower.send_action).__code__.co_filename,
        'get_action_file': inspect.unwrap(L.SOLeader.get_action).__code__.co_filename,
        'align_module_loaded': 'vista_auto_align' in sys.modules,
        'send_action_hooked': any(k.startswith('_vista') for k in SOFollower.__dict__ if k == '_vista_align_installed'),
    }))
''')

REST = {'shoulder_pan': 3.0, 'shoulder_lift': -102.0, 'elbow_flex': 97.0, 'wrist_flex': 74.0, 'wrist_roll': -19.0, 'gripper': 3.0}


@unittest.skipUnless(HAVE_LELAB, 'run with the LeLab venv python')
class NativeTeleoperation(unittest.TestCase):
    def run_teleop(self, leader, follower=REST, stale_goal=None):
        with tempfile.TemporaryDirectory() as home:
            env = {**os.environ, 'PYTHONPATH': str(GUARD_DIR), 'PYTHONDONTWRITEBYTECODE': '1', 'HF_LEROBOT_CALIBRATION': home, 'HF_HUB_OFFLINE': '1'}
            env.pop('VISTA_GUARD_STATUS', None)
            out = subprocess.run([sys.executable, '-c', HARNESS, json.dumps({'leader': leader, 'follower': follower, 'stale_goal': stale_goal})], env=env, capture_output=True, text=True, timeout=120)
        line = [l for l in out.stdout.splitlines() if l.startswith('RESULT ')]
        self.assertTrue(line, out.stderr[-2000:])
        return json.loads(line[0][7:])

    def goals(self, result): return [e[2] for e in result['log'] if e[0] == 'follower' and e[1] == 'goal']

    def test_leader_values_reach_the_follower_verbatim_from_the_first_command_with_no_alignment_phase(self):
        leader = {**REST, 'wrist_roll': -4.0, 'shoulder_pan': -2.0}     # 15 deg and 5 deg away
        r = self.run_teleop(leader)
        self.assertTrue(r['started'] and r['stopped']); self.assertEqual(r['refusals'], 0)
        self.assertFalse(r['align_module_loaded']); self.assertFalse(r['send_action_hooked'])
        self.assertTrue(r['send_action_file'].endswith('lerobot/robots/so_follower/so_follower.py'), r['send_action_file'])
        self.assertTrue(r['get_action_file'].endswith('so_leader.py'))
        goals = self.goals(r)
        self.assertGreater(len(goals), 20)
        self.assertEqual(goals[1], leader, 'first send_action is the Leader pose itself: no ramp, no speed limit')
        self.assertTrue(all(g == leader for g in goals[1:]))

    def test_stored_goal_is_replaced_by_the_present_pose_before_torque_comes_on(self):
        r = self.run_teleop(leader=REST, stale_goal={**REST, 'wrist_roll': -61.0})   # what the Follower really holds tonight
        torque_on = [e for e in r['log'] if e[0] == 'follower' and e[1] == 'torque_on'][0]
        self.assertEqual(torque_on[2], REST)

    def test_no_vista_step_limit_in_teleoperation_any_leader_pose_is_sent_verbatim(self):
        for roll in (21.0, 51.0, 140.0):                                    # 40, 70, 159 deg from the Follower: LeRobot sends them, so does VISTA
            leader = {**REST, 'wrist_roll': roll}
            r = self.run_teleop(leader)
            self.assertEqual(r['refusals'], 0, roll)
            self.assertEqual(self.goals(r)[1], leader, roll)

    def test_tonights_tiny_overshoots_no_longer_end_the_session_and_never_exceed_the_follower_range(self):
        half_elbow, half_lift = (3162 - 901) / 2 * 360 / 4095, (3266 - 829) / 2 * 360 / 4095
        leader = {**REST, 'elbow_flex': 99.5604, 'shoulder_lift': -107.165, 'wrist_roll': -4.0}      # the three logged refusals
        r = self.run_teleop(leader)
        self.assertEqual(r['refusals'], 0)
        goals = self.goals(r)[1:]
        self.assertGreater(len(goals), 20, 'the session keeps tracking')
        for g in goals:
            self.assertAlmostEqual(g['elbow_flex'], half_elbow, places=6); self.assertAlmostEqual(g['shoulder_lift'], -half_lift, places=6)
            self.assertEqual({k: v for k, v in g.items() if k not in ('elbow_flex', 'shoulder_lift')}, {k: v for k, v in leader.items() if k not in ('elbow_flex', 'shoulder_lift')})

    def test_values_outside_the_calibrated_range_are_still_refused_and_end_with_torque_off(self):
        r = self.run_teleop(leader={**REST, 'wrist_roll': 200.0})
        self.assertEqual(r['last'], 'OUT_OF_RANGE')
        self.assertEqual(len(self.goals(r)), 1, 'only the goal sync was written')
        self.assertIn(['follower', 'disconnect', True], r['log'])

    def test_stop_disconnects_both_arms_and_releases_follower_torque(self):
        r = self.run_teleop(leader=REST)
        self.assertIn(['follower', 'disconnect', True], r['log'])
        self.assertTrue(any(e[0] == 'leader' and e[1] == 'disconnect' for e in r['log']))


class StepLimitScope(unittest.TestCase):
    def test_step_limits_stay_for_every_bus_that_is_not_a_teleoperation_follower(self):
        sys.path.insert(0, str(GUARD_DIR))
        import vista_action_guard as G
        norm = types.SimpleNamespace(value='degrees')
        def bus(**flag):
            return types.SimpleNamespace(motors={'wrist_roll': types.SimpleNamespace(model='sts3215', norm_mode=norm)}, model_resolution_table={'sts3215': 4096},
                                         calibration={'wrist_roll': types.SimpleNamespace(range_min=118, range_max=3994)}, **flag)
        record = bus()                                                      # Record / Replay / Rollout follower
        with self.assertRaises(G.ActionRefused) as c: G.Guard().check(record, {'wrist_roll': 90.0}, True, lambda: {'wrist_roll': 0.0})
        self.assertEqual(c.exception.code, 'FIRST_STEP_TOO_LARGE')
        guard, record = G.Guard(), bus()
        guard.check(record, {'wrist_roll': 1.0}, True, lambda: {'wrist_roll': 0.0})
        with self.assertRaises(G.ActionRefused) as c: guard.check(record, {'wrist_roll': 80.0}, True, lambda: {})
        self.assertEqual(c.exception.code, 'STEP_TOO_LARGE')
        teleop = bus(_vista_native_teleop=True)
        G.Guard().check(teleop, {'wrist_roll': 160.0}, True, lambda: self.fail('no present-position read on the native path'))
        self.assertIsNone(G.Guard().check(bus(_vista_native_teleop=True), {'wrist_roll': 10.0}, True, dict), 'in range: the original values are forwarded')
        with self.assertRaises(G.ActionRefused): G.Guard().check(bus(), {'wrist_roll': 170.5}, True, lambda: {'wrist_roll': 170.0})   # others: no bounding
        for bad in (float('nan'), float('inf'), 500.0, 176.0, True, 'x'):
            with self.assertRaises(G.ActionRefused): G.Guard().check(teleop, {'wrist_roll': bad}, True, dict)


class GoalSyncScope(unittest.TestCase):
    def test_goal_sync_only_for_teleoperation_never_for_record_replay_rollout(self):
        sys.path.insert(0, str(GUARD_DIR))
        import vista_action_guard as G
        writes = []

        class Follower:
            def __init__(self): self.bus = types.SimpleNamespace(sync_read=lambda n: {'wrist_roll': 1.0}, sync_write=lambda n, v: writes.append(v))
            def configure(self): return 'configured'
            def send_action(self, a): return a

        original_send = Follower.send_action
        G.install_teleop_goal_sync(Follower, caller_module='lelab.teleoperate')
        self.assertIs(Follower.send_action, original_send, 'send_action is never touched')
        for module, expected in (('lelab.record', 0), ('lelab.replay', 0), ('lelab.rollout', 0), ('lelab.teleoperate', 1)):
            writes.clear(); scope = {'__name__': module}; exec('def call(r): return r.configure()', scope)
            self.assertEqual(scope['call'](Follower()), 'configured'); self.assertEqual(len(writes), expected, module)


if __name__ == '__main__':
    unittest.main()
