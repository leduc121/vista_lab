import json, math, os, sys, tempfile, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import vista_action_guard as G

try:
    from lerobot.motors import Motor, MotorCalibration, MotorNormMode
    from lerobot.motors.feetech import FeetechMotorsBus
    from lerobot.motors.motors_bus import SerialMotorsBus
    HAVE_LEROBOT = True
except ImportError:
    HAVE_LEROBOT = False

# Calibration of the real follower (baseline 2026-12-02) - used only as test data, never read from disk at runtime by the tests
CAL = {'shoulder_pan': (645, 3436), 'shoulder_lift': (829, 3266), 'elbow_flex': (901, 3162), 'wrist_flex': (747, 3140), 'wrist_roll': (118, 3994), 'gripper': (1287, 2795)}
IDS = {n: i + 1 for i, n in enumerate(CAL)}

@unittest.skipUnless(HAVE_LEROBOT, 'run with the LeLab venv python (lerobot installed)')
class GuardWithRealBusClass(unittest.TestCase):
    """The REAL LeRobot FeetechMotorsBus class, never connected: the packet writer and the reader are replaced by recorders (fake bus)."""
    @classmethod
    def setUpClass(cls):
        cls.guard = G.Guard(status_path=None)
        G.install(cls.guard, SerialMotorsBus)
    def make_bus(self, calibrated=True, present=0.0):
        motors = {n: Motor(IDS[n], 'sts3215', MotorNormMode.RANGE_0_100 if n == 'gripper' else MotorNormMode.DEGREES) for n in CAL}
        cal = {n: MotorCalibration(id=IDS[n], drive_mode=0, homing_offset=0, range_min=lo, range_max=hi) for n, (lo, hi) in CAL.items()} if calibrated else {}
        bus = FeetechMotorsBus(port='/nonexistent/ttyFAKE', motors=motors, calibration=cal)
        bus.port_handler.is_open = True  # fake: pass the 'connected' check without any port
        bus.sent = []
        bus._sync_write = lambda addr, length, ids_values, **kw: bus.sent.append(dict(ids_values))
        bus.sync_read = lambda name, motors=None: {n: (50.0 if n == 'gripper' else present) for n in CAL}
        return bus
    def action(self, **over):
        a = {n: (50.0 if n == 'gripper' else 0.0) for n in CAL}; a.update(over); return a
    def test_guard_is_installed_once(self):
        G.install(self.guard, SerialMotorsBus); self.assertTrue(SerialMotorsBus._vista_guarded)
    def test_valid_action_is_forwarded_unchanged(self):
        bus = self.make_bus(); bus.sync_write('Goal_Position', self.action(shoulder_pan=10.0))
        self.assertEqual(len(bus.sent), 1)
    def test_500_degrees_never_reaches_the_packet_writer(self):
        bus = self.make_bus()
        for bad, code in ((500, 'OUT_OF_RANGE'), (-500, 'OUT_OF_RANGE'), (150, 'OUT_OF_RANGE')):
            with self.assertRaises(G.ActionRefused) as c: bus.sync_write('Goal_Position', self.action(elbow_flex=bad))
            self.assertEqual(c.exception.code, code)
        self.assertEqual(bus.sent, [])
    def test_nan_inf_and_bad_types_are_refused_by_the_guard_not_by_accident(self):
        bus = self.make_bus()
        for bad, code in ((float('nan'), 'NOT_FINITE'), (float('inf'), 'NOT_FINITE'), (-math.inf, 'NOT_FINITE'), ('5', 'NOT_A_NUMBER'), (None, 'NOT_A_NUMBER'), (True, 'NOT_A_NUMBER')):
            with self.assertRaises(G.ActionRefused) as c: bus.sync_write('Goal_Position', self.action(wrist_flex=bad))
            self.assertEqual(c.exception.code, code)
        self.assertEqual(bus.sent, [])
    def test_gripper_range_and_unknown_joint(self):
        bus = self.make_bus()
        with self.assertRaises(G.ActionRefused) as c: bus.sync_write('Goal_Position', self.action(gripper=500))
        self.assertEqual(c.exception.code, 'OUT_OF_RANGE')
        with self.assertRaises(G.ActionRefused) as c: bus.sync_write('Goal_Position', {**self.action(), 'nose': 1.0})
        self.assertEqual(c.exception.code, 'UNKNOWN_MOTOR')
        self.assertEqual(bus.sent, [])
    def test_limits_follow_the_calibration_of_this_robot(self):
        bus = self.make_bus(); half = (3436 - 645) / 2 * 360 / 4095
        self.assertAlmostEqual(G.Guard.limits(bus, 'shoulder_pan', True)[1], half, places=6)
        self.assertEqual(G.Guard.limits(bus, 'gripper', True), (0.0, 100.0))
        self.assertEqual(G.Guard.limits(bus, 'elbow_flex', False), (901.0, 3162.0))
        with self.assertRaises(G.ActionRefused) as c: bus.sync_write('Goal_Position', self.action(shoulder_pan=half + 0.5))
        self.assertEqual(c.exception.code, 'OUT_OF_RANGE')
    def test_first_command_far_from_the_present_position_is_refused(self):
        bus = self.make_bus(present=0.0)
        with self.assertRaises(G.ActionRefused) as c: bus.sync_write('Goal_Position', self.action(shoulder_pan=80.0))
        self.assertEqual(c.exception.code, 'FIRST_STEP_TOO_LARGE'); self.assertEqual(bus.sent, [])
    def test_excessive_step_between_writes_is_refused_not_clamped(self):
        bus = self.make_bus(); bus.sync_write('Goal_Position', self.action())
        with self.assertRaises(G.ActionRefused) as c: bus.sync_write('Goal_Position', self.action(elbow_flex=60.0))
        self.assertEqual(c.exception.code, 'STEP_TOO_LARGE'); self.assertEqual(len(bus.sent), 1)
        bus.sync_write('Goal_Position', self.action(elbow_flex=10.0)); self.assertEqual(len(bus.sent), 2)  # a small step still works
    def test_velocity_uses_time_between_writes(self):
        t = [0.0]; g = G.Guard(clock=lambda: t[0]); bus = self.make_bus(); bus._vista_guard_last = None
        g.check(bus, self.action(), True, lambda: bus.sync_read('Present_Position'))
        t[0] = 0.001  # 1 ms later: allowed = min(25, 900*0.02) = 18
        with self.assertRaises(G.ActionRefused): g.check(bus, self.action(elbow_flex=19.0), True, lambda: bus.sync_read('Present_Position'))
        t[0] = 1.0   # a second later the cap is the per-write cap (25)
        g.check(bus, self.action(elbow_flex=20.0), True, lambda: bus.sync_read('Present_Position'))
    def test_missing_calibration_fails_closed(self):
        bus = self.make_bus(calibrated=False)
        with self.assertRaises(G.ActionRefused) as c: bus.sync_write('Goal_Position', self.action())
        self.assertEqual(c.exception.code, 'NO_LIMITS'); self.assertEqual(bus.sent, [])
    def test_unreadable_present_state_fails_closed(self):
        bus = self.make_bus(); bus.sync_read = lambda name, motors=None: {n: float('nan') for n in CAL}
        with self.assertRaises(G.ActionRefused) as c: bus.sync_write('Goal_Position', self.action())
        self.assertEqual(c.exception.code, 'BAD_STATE')
    def test_raw_writes_are_checked_against_the_calibrated_raw_range(self):
        bus = self.make_bus()
        with self.assertRaises(G.ActionRefused): bus.sync_write('Goal_Position', {'elbow_flex': 7687}, normalize=False)
        self.assertEqual(bus.sent, [])
    def test_single_motor_write_is_guarded_too(self):
        bus = self.make_bus()
        with self.assertRaises(G.ActionRefused): bus.write('Goal_Position', 'elbow_flex', 500.0)
        self.assertEqual(bus.sent, [])
    def test_other_registers_are_not_touched_stop_and_torque_paths_are_preserved(self):
        bus = self.make_bus(); calls = []
        orig = SerialMotorsBus.sync_write
        # a Torque_Enable / other register write goes straight through the wrapper to the original implementation
        bus._sync_write = lambda *a, **k: calls.append(a)
        bus.sync_write('Torque_Enable', {'elbow_flex': 0}, normalize=False)
        self.assertEqual(len(calls), 1)
    def test_refusal_is_recorded_in_the_status_file(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, 'status.json'); g = G.Guard(status_path=p); g.installed = True; bus = self.make_bus()
            with self.assertRaises(G.ActionRefused): g.check(bus, self.action(elbow_flex=500), True, lambda: {})
            data = json.load(open(p)); self.assertEqual((data['installed'], data['refusals'], data['lastRefusal']['code']), (True, 1, 'OUT_OF_RANGE'))

class GuardConfig(unittest.TestCase):
    def test_invalid_thresholds_refuse_to_start(self):
        for bad in (0, -1, float('nan'), float('inf'), True):
            with self.assertRaises(ValueError): G.Guard(max_step=bad)
        os.environ['VISTA_GUARD_MAX_STEP'] = 'abc'
        try:
            with self.assertRaises(ValueError): G.Guard()
        finally: del os.environ['VISTA_GUARD_MAX_STEP']


@unittest.skipUnless(HAVE_LEROBOT, 'needs the LeLab venv')
class SitecustomizeInstall(unittest.TestCase):
    def test_fresh_interpreter_gets_the_guard_via_pythonpath_and_reports_it(self):
        import subprocess
        with tempfile.TemporaryDirectory() as d:
            status = os.path.join(d, 'status.json')
            env = {'PATH': os.environ['PATH'], 'PYTHONPATH': str(Path(__file__).resolve().parents[1]), 'VISTA_GUARD_STATUS': status, 'HOME': os.environ.get('HOME', d)}
            out = subprocess.run([sys.executable, '-c', 'from lerobot.motors.motors_bus import SerialMotorsBus as B; print(getattr(B, "_vista_guarded", False))'], env=env, capture_output=True, text=True, timeout=120)
            self.assertEqual(out.stdout.strip().splitlines()[-1], 'True', out.stderr[-300:])
            self.assertTrue(json.load(open(status))['installed'])
    def test_guard_failure_is_reported_not_hidden(self):
        import subprocess
        with tempfile.TemporaryDirectory() as d:
            status = os.path.join(d, 'status.json')
            env = {'PATH': os.environ['PATH'], 'PYTHONPATH': str(Path(__file__).resolve().parents[1]), 'VISTA_GUARD_STATUS': status, 'VISTA_GUARD_MAX_STEP': 'not-a-number', 'HOME': os.environ.get('HOME', d)}
            subprocess.run([sys.executable, '-c', 'pass'], env=env, capture_output=True, text=True, timeout=120)
            data = json.load(open(status)); self.assertFalse(data['installed']); self.assertEqual(data['error'], 'ValueError')

if __name__ == '__main__': unittest.main()
