"""Is any follower motor holding torque right now? Run by the Desktop with the station's Edge agent (cwd) before a physical program run.

Read only: it opens the bus the way the preflight does (pinned calibration, motor lock), reads Torque_Enable and closes the port WITHOUT writing.
Between runs every motor must be off (a run, STOP and a fault all end with torque off); a motor found on means something else touched the arm.

usage: python torque_state.py <commissioning file>   ->  one JSON line {"ok": true, "on": [...]} or {"ok": false, "code": "..."}
"""
import json
import os
import sys

sys.path.insert(0, os.getcwd())


def read(commissioning_file):
    from vista_edge import commissioning
    from vista_edge.so101_adapter import from_commissioning
    driver = from_commissioning(commissioning.load(commissioning_file))
    robot = None
    try:
        robot = driver._open()
        values = robot.bus.sync_read('Torque_Enable', normalize=False, num_retry=2)
        return {'ok': True, 'on': sorted(name for name, value in values.items() if int(value) != 0)}
    finally:
        if robot is not None and robot.bus.is_connected:
            robot.bus.disconnect(False)   # close the port; the motors are left exactly as they were found
        driver.disconnect()               # releases the motor lock


if __name__ == '__main__':
    try:
        report = read(sys.argv[1])
    except Exception as error:
        report = {'ok': False, 'code': getattr(error, 'code', None) or type(error).__name__}
    print(json.dumps(report), flush=True)
