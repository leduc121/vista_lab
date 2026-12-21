"""Which source line issued each command of an approved program.

Runs the approved source again in the SAME bubblewrap sandbox the Edge uses (no network, no devices, no motor), with a recorder around `robot`
that notes the caller's line. The mapping is trusted only when the commands produced are exactly the approved plan; anything else (random
choices, a changed source, a tampered recorder) reports "no mapping". Display only: nothing here can start, change or stop a run.

stdin: {"source": str, "steps": [...approved plan steps]}   stdout: {"ok": true, "lines": [..]} | {"ok": false, "reason": str}
"""
import json, os, sys

MARK = '\x1eVISTA_LINES'
WRAPPER = '''import sys as _sys, json as _json
def _run(robot, source):
    lines = []
    def recorder(call):
        def recorded(*args, **kwargs):
            before = len(robot._steps)
            call(*args, **kwargs)
            if len(robot._steps) > before: lines.append(_sys._getframe(1).f_lineno)
        return recorded
    for name in ('home', 'move_joint', 'open_gripper', 'close_gripper', 'wait'):
        setattr(robot, name, recorder(getattr(robot, name)))
    class Quiet:
        def write(self, text): return len(text)
        def flush(self): pass
    out, _sys.stdout = _sys.stdout, Quiet()      # the program's own prints would use up the capped output
    try: exec(compile(source, '<approved>', 'exec'), {'__name__': '__main__', 'robot': robot})
    finally: _sys.stdout = out
    print(%r + _json.dumps(lines))
_run(robot, %r)
'''


def map_source(source, steps, run_python, plan_mod):
    if not isinstance(source, str) or not isinstance(steps, list):
        return {'ok': False, 'reason': 'no_source'}
    approved = plan_mod.validate_plan({'schema': plan_mod.SCHEMA, 'schemaVersion': plan_mod.SCHEMA_VERSION, 'steps': steps})['steps']
    result = run_python(WRAPPER % (MARK, source))
    if result.get('status') != 'ok':
        return {'ok': False, 'reason': result.get('status') or 'sandbox_error'}
    if result['plan']['steps'] != approved:
        return {'ok': False, 'reason': 'steps_differ'}
    try:
        lines = json.loads(result.get('stdout', '').split(MARK)[1].split('\n')[0])
    except (IndexError, ValueError):
        return {'ok': False, 'reason': 'no_lines'}
    total = len(source.split('\n'))
    if len(lines) != len(approved) or not all(type(n) is int and 1 <= n <= total for n in lines):
        return {'ok': False, 'reason': 'no_lines'}
    return {'ok': True, 'lines': lines}


def main():
    sys.path.insert(0, os.getcwd())                 # the installed Edge agent directory
    from vista_edge import plan, sandbox
    request = json.load(sys.stdin)
    print(json.dumps(map_source(request.get('source'), request.get('steps'), sandbox.run_python, plan)))


if __name__ == '__main__':
    try: main()
    except Exception as error: print(json.dumps({'ok': False, 'reason': type(error).__name__}))
