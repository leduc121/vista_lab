"""torque_state.py against a stand-in bus: it reports the motors that hold torque and never writes, whatever happens. No serial port, no robot."""
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / 'edge' / 'torque_state.py'

FAKE = '''
import json, os
LOG = os.environ['TORQUE_LOG']
def log(x): open(LOG, 'a').write(x + '\\n')
class Bus:
    is_connected = True
    def sync_read(self, name, normalize=True, num_retry=0):
        log('read ' + name)
        if os.environ.get('FAIL'): raise OSError('bus')
        return json.loads(os.environ['VALUES'])
    def disconnect(self, disable_torque=True):
        log('close disable_torque=%s' % disable_torque); self.is_connected = False
    def __getattr__(self, name): raise AssertionError('nothing else is used: ' + name)
class Driver:
    def _open(self): return type('R', (), {'bus': Bus()})()
    def disconnect(self): log('release')
def from_commissioning(profile): return Driver()
'''


class TorqueState(unittest.TestCase):
    def run_script(self, **env):
        with tempfile.TemporaryDirectory() as root:
            package = Path(root) / 'vista_edge'
            package.mkdir()
            (package / '__init__.py').write_text('')
            (package / 'commissioning.py').write_text('def load(path): return {}\n')
            (package / 'so101_adapter.py').write_text(textwrap.dedent(FAKE))
            log = Path(root) / 'log'
            out = subprocess.run([sys.executable, str(SCRIPT), 'c.json'], cwd=root, capture_output=True, text=True, env={**os.environ, 'TORQUE_LOG': str(log), **env}, check=True)
            return json.loads(out.stdout), log.read_text().split('\n')[:-1]

    def test_all_off(self):
        report, log = self.run_script(VALUES=json.dumps({'gripper': 0, 'wrist_roll': 0}))
        self.assertEqual(report, {'ok': True, 'on': []})
        self.assertEqual(log, ['read Torque_Enable', 'close disable_torque=False', 'release'])

    def test_a_motor_holding_torque_is_named_and_left_as_it_is(self):
        report, log = self.run_script(VALUES=json.dumps({'gripper': 1, 'wrist_roll': 0}))
        self.assertEqual(report, {'ok': True, 'on': ['gripper']})
        self.assertIn('close disable_torque=False', log)

    def test_a_failed_read_is_not_reported_as_off(self):
        report, log = self.run_script(VALUES='{}', FAIL='1')
        self.assertEqual(report, {'ok': False, 'code': 'OSError'})
        self.assertEqual(log[-2:], ['close disable_torque=False', 'release'])


if __name__ == '__main__':
    unittest.main()
