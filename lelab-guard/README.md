# VISTA LeLab action guard (VISTA-SAFETY-P0-001)

LeLab/LeRobot forward any joint target to the Feetech bus: a 500° command reaches the packet, and NaN is stopped only by an accidental `int()` error. LeLab is run unmodified, so
the Desktop starts it with this directory on `PYTHONPATH`; `sitecustomize.py` installs `vista_action_guard.py`, which wraps `SerialMotorsBus.sync_write` / `write` for the
`Goal_Position` register - the one choke point of the teleoperation loop (`robot.send_action`) and of record / replay / rollout.

Refused (never clamped, never rewritten): NaN/Infinity, non-numbers, unknown joints, targets outside the calibrated range of THIS robot (derived from the loaded calibration), a first
command more than 60 units from the present position, steps above 25 units per write, velocity above 900 units/s (20 ms floor), missing calibration, unreadable state, any guard error.
A refusal raises inside LeLab's teleoperation loop, whose `finally` disconnects both arms (torque off). Stop/Disconnect and every non-`Goal_Position` register are untouched.
Thresholds: `VISTA_GUARD_MAX_STEP`, `VISTA_GUARD_FIRST_STEP`, `VISTA_GUARD_MAX_VELOCITY` (invalid values stop the guard from installing).

Fail closed at the Desktop: `lelab-service.js` refuses to start LeLab without these files and never reports RUNNING unless the guard wrote `installed: true` to its status file.

**Not physically validated.** All tests use the real LeRobot bus class with a fake packet writer (no serial port). The default thresholds are conservative guesses; teleoperation with the
guard must be re-accepted on the real SO-101 by the owner before release (arms must start roughly aligned: the first-command rule will refuse a large jump).

Tests: `~/.local/share/uv/tools/lelab/bin/python -m unittest discover -s lelab-guard/tests` (real-bus tests need the LeLab venv; the rest run anywhere).
