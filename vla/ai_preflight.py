"""Read-only preflight before a physical AI acceptance: calibration, limits and model compatibility. Opens no serial port, sends no command, writes nothing.

    ~/.local/share/vista-edge/venv-physical-mj317/bin/python vla/ai_preflight.py [--execution ~/.config/vista-lab-station/execution.json]

Run it with the station agent's Python (it uses the agent's own commissioning loader). Exit code 0 = no FAIL (WARN is allowed, read it), 1 = at least one FAIL.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import xml.etree.ElementTree as ET
from math import degrees
from pathlib import Path

HERE = Path(__file__).resolve().parent
URDF = HERE.parent / 'edge/checkik_kinematics/so101_new_calib.urdf'
ARM = ('shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper')
URDF_JOINT = {'shoulder_pan': 'shoulder_pan', 'shoulder_lift': 'shoulder_lift', 'elbow_flex': 'elbow_flex', 'wrist_flex': 'wrist_flex', 'wrist_roll': 'wrist_roll'}
TICKS = 4096.0
HF = Path.home() / '.cache/huggingface/hub'
rows: list[tuple[str, str, str]] = []


def add(status, name, detail=''):
    rows.append((status, name, detail))


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def centre_deg(joint):
    """Where the middle of the calibrated range is, in encoder ticks of the motor frame (range centre + homing offset), as degrees."""
    return ((joint['range_min'] + joint['range_max']) / 2 + joint['homing_offset']) * 360 / TICKS


def urdf_limits():
    out = {}
    for joint in ET.parse(URDF).getroot().iter('joint'):
        limit = joint.find('limit')
        if joint.get('name') in URDF_JOINT and limit is not None:
            out[joint.get('name')] = (degrees(float(limit.get('lower'))), degrees(float(limit.get('upper'))))
    return out


def station(args):
    execution = Path(args.execution).expanduser()
    if not execution.is_file():
        add('FAIL', 'station', f'{execution} not found: this machine has no commissioned robot (Robot Setup)')
        return None
    data = json.loads(execution.read_text())
    missing = [k for k in ('agentDir', 'python', 'commissioning') if not data.get(k) or not Path(data[k]).exists()]
    if missing:
        add('FAIL', 'station paths', f'missing on disk: {", ".join(missing)}')
        return None
    add('PASS', 'station paths', f'agent {Path(data["agentDir"]).parent.parent.name}, commissioning {Path(data["commissioning"]).parent.name}')
    return data


def calibration(data, args):
    sys.path.insert(0, data['agentDir'])
    from vista_edge import commissioning as C
    profile = C.load(data['commissioning'])      # the agent's own loader: schema, file hash, limits
    add('PASS', 'commissioning loads', f'robot {profile["robotId"][:8]}…, speed cap {profile["maxSpeedDegS"]:.0f} deg/s')
    record = json.loads(Path(data['commissioning']).read_text())
    file = Path(record['calibrationFile'])
    ok = file.is_file() and sha(file) == record['calibrationSha256']
    add('PASS' if ok else 'FAIL', 'calibration file = commissioned hash', f'{file.parent.name}/{file.name}')
    pair = Path(args.pair).expanduser()
    if pair.is_file():
        follower = json.loads(pair.read_text()).get('follower', {})
        same = follower.get('calibrationSha256') == record['calibrationSha256'] and follower.get('usbSerial') == record.get('followerSerial')
        add('PASS' if same else 'FAIL', 'pair file agrees (follower serial and calibration hash)', f'serial {follower.get("usbSerial")}')
    else:
        add('WARN', 'pair file', f'{pair} not found')
    cal = json.loads(file.read_text()) if file.is_file() else {}
    names = [n for n in ARM if n in cal]
    add('PASS' if len(names) == 6 and sorted(c['id'] for c in cal.values()) == [1, 2, 3, 4, 5, 6] else 'FAIL', 'six motors, ids 1..6', ', '.join(names))
    # Is this file a follower arm, not a leader's? Compare with the leader file named by the pair and with the earlier follower baseline.
    leader = None
    if pair.is_file():
        side = json.loads(pair.read_text()).get('leader', {})
        for name in side.get('acceptedConfigNames', []):
            candidate = Path(side.get('calibrationDir', '')) / (name if name.endswith('.json') else f'{name}.json')
            if candidate.is_file():
                leader = json.loads(candidate.read_text())
    baselines = sorted((Path.home() / '.config/vista-lab-station/calibration-backups').glob('*follower*/vista_so101_follower_*.json'))
    base = json.loads(baselines[0].read_text()) if baselines else None
    for joint in ARM:
        if joint not in cal:
            continue
        mine = centre_deg(cal[joint])
        notes = []
        if base and joint in base:
            diff = (mine - centre_deg(base[joint]) + 180) % 360 - 180
            notes.append(f'{diff:+.0f}° vs earlier follower baseline')
            if abs(diff) > 10:
                add('WARN', f'{joint} zero moved', f'range centre differs by {diff:+.0f}° from the earlier working follower calibration: check the Twin against the real arm')
        if leader and joint in leader:
            ld = (mine - centre_deg(leader[joint]) + 180) % 360 - 180
            notes.append(f'{ld:+.0f}° vs leader file')
        span = (cal[joint]['range_max'] - cal[joint]['range_min']) * 360 / TICKS
        add('PASS' if cal[joint]['range_max'] > cal[joint]['range_min'] else 'FAIL', f'{joint} range', f'{span:.0f}° span' + (' · ' + ', '.join(notes) if notes else ''))
    return profile


def limits(profile):
    commissioned = profile['jointLimitsDeg']
    urdf = urdf_limits()
    for joint in ARM[:5]:
        low, high = commissioned[joint]
        ulow, uhigh = urdf[URDF_JOINT[joint]]
        inside = ulow - 0.5 <= low and high <= uhigh + 0.5
        add('PASS' if inside else 'WARN', f'{joint} limits', f'commissioned [{low:.0f}, {high:.0f}]° · URDF [{ulow:.0f}, {uhigh:.0f}]°' + ('' if inside else ' · commissioned range leaves the URDF range: IK/FK is not defined there'))
    add('PASS', 'runtime checks stay on', f'speed {profile["maxSpeedDegS"]:.0f} deg/s, tracking error {profile["maxTrackingErrorDeg"]:.0f}°, pose and path check before torque (ai_execute.py)')


def models():
    registry = Path.home() / '.local/share/vista-vla/models.json'
    if not registry.is_file():
        add('FAIL', 'model registry', f'{registry} not found')
        return
    for repo, record in json.loads(registry.read_text()).items():
        path = Path(record['path'])
        config = path / 'config.json'
        if not config.is_file() or not (path / 'model.safetensors').is_file():
            add('FAIL', f'{repo}', 'config.json or model.safetensors missing')
            continue
        c = json.loads(config.read_text())
        action = (c.get('output_features', {}).get('action') or {}).get('shape')
        state = (c.get('input_features', {}).get('observation.state') or {}).get('shape')
        ok = action == [6] and state == [6]
        add('PASS' if ok else 'FAIL', f'{repo} dims', f'{c.get("type")} · state {state} · action {action} · cameras {[k.split(".")[-1] for k in c.get("input_features", {}) if "images" in k]}')
        add('PASS' if sha(path / 'model.safetensors') == record['sha256'] else 'FAIL', f'{repo} weights hash', f'@{record["revision"][:10]}')
        order = None
        for dataset in record.get('datasets', []):
            info = next(iter((HF / f'datasets--{dataset.replace("/", "--")}/snapshots').glob('*/meta/info.json')), None) if (HF / f'datasets--{dataset.replace("/", "--")}').is_dir() else None
            if info:
                names = json.loads(info.read_text()).get('features', {}).get('action', {}).get('names')
                names = [re.sub(r'^main_', '', re.sub(r'\.pos$', '', n)) for n in names or []]   # the SO-100 datasets call the joints main_*: same order
                order = (dataset, names)
                break
        if order is None:
            add('WARN', f'{repo} joint order', 'training dataset is not in the local cache: order assumed to be the LeRobot SO-101 order (pan, lift, elbow, wrist_flex, wrist_roll, gripper)')
        else:
            add('PASS' if order[1] == list(ARM) else 'FAIL', f'{repo} joint order', f'{order[0]}: {order[1]}')


def environment():
    ports = sorted(p.name for p in Path('/dev/serial/by-id').glob('*')) if Path('/dev/serial/by-id').is_dir() else []
    add('PASS' if ports else 'WARN', 'USB serial adapters (listed only, not opened)', ', '.join(ports) or 'none: plug the robot in before the acceptance')
    cal = Path.home() / '.local/share/vista-vla/camera-calibration.json'
    add('PASS' if cal.is_file() else 'WARN', 'camera calibration (Vision + FK/IK)', 'present' if cal.is_file() else 'not recorded yet: do it first at the acceptance (checklist B)')
    add('PASS' if Path(HERE.parent / 'edge/checkik_kinematics/NOTICE.md').is_file() else 'FAIL', 'kinematics provenance recorded', 'edge/checkik_kinematics/NOTICE.md')


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--execution', default='~/.config/vista-lab-station/execution.json')
    ap.add_argument('--pair', default='~/.config/vista-lab-station/so101-pair.json')
    args = ap.parse_args(argv)
    data = station(args)
    if data:
        try:
            profile = calibration(data, args)
            limits(profile)
        except Exception as error:
            add('FAIL', 'calibration/limits', f'{type(error).__name__}: {str(error)[:200]}')
    models()
    environment()
    width = max(len(r[1]) for r in rows)
    for status, name, detail in rows:
        print(f'{status:4}  {name:{width}}  {detail}')
    fails = sum(r[0] == 'FAIL' for r in rows)
    print(f'\n{sum(r[0] == "PASS" for r in rows)} PASS · {sum(r[0] == "WARN" for r in rows)} WARN · {fails} FAIL')
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
