"""Loaded automatically by the LeLab interpreter (PYTHONPATH). Installs the VISTA action guard before LeLab can drive a motor.
If the guard cannot be installed, the status file says so and the Desktop refuses to run the service (fail closed)."""
import json, os
try:
    import vista_action_guard
    vista_action_guard.install_from_environment()
except BaseException as error:  # noqa: BLE001 - report, never crash the interpreter, never pretend success
    path = os.environ.get("VISTA_GUARD_STATUS")
    if path:
        try:
            with open(path, "w") as f: json.dump({"guard": "vista_action_guard", "installed": False, "error": type(error).__name__}, f)
        except OSError:
            pass
