"""AI task worker: prompt + one observation -> a proposed trajectory (hybrid vision + IK, ACT or SmolVLA). One process per request, so one model at a time.

It has no serial, Edge, API or motor code. It reads one JSON request on stdin and prints JSON lines (same protocol as vla_demo.py).

    python ai_worker.py status | detect | plan | calibrate        < request.json
    python ai_worker.py detect-stream                             one JSON frame per stdin line -> one detections line (live view, read only)
"""
from __future__ import annotations

import base64
import io
import json
import math
import os
import resource
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import language   # noqa: E402
import limits     # noqa: E402
import motion     # noqa: E402
import scene      # noqa: E402
import vision     # noqa: E402
from vla_demo import HOME, Refused, emit, registry, runtime, visual_features   # noqa: E402

CALIBRATION = HOME / 'camera-calibration.json'
SAMPLES = HERE / 'samples_ai'
MAX_IMAGE_BYTES = 6 * 1024 * 1024
# What each verified checkpoint was trained to do. A policy is not language conditioned (ACT) or was trained on one task: any other request is refused.
TASKS = {
    'lichtphyz/act_v3_aug_desktop': {'task': 'Gắp khối gỗ và thả vào thùng', 'objects': (None,), 'destinations': ('bin', 'box', 'tray'), 'note': '125 episode, tác giả báo 9/10 trên robot của họ.'},
    'jenyao/so101_act_policy': {'task': 'Gắp và đặt (bản huấn luyện ngắn)', 'objects': (None,), 'destinations': ('bin', 'box', 'tray'), 'note': '30 episode, 800 bước huấn luyện: chỉ để thử kỹ thuật.'},
    'Elbarbary/so101_smolvla': {'task': 'Pick up the cube and place it in the box.', 'objects': (None,), 'destinations': ('box', 'tray', 'bin'), 'note': 'Huấn luyện trên lerobot/svla_so100_pickplace.'},
}


def samples():
    return json.loads((SAMPLES / 'samples.json').read_text())


def load_calibration():
    try:
        data = json.loads(CALIBRATION.read_text())
    except (OSError, ValueError):
        return None
    if data.get('tablePlane') is None and isinstance(data.get('points'), list):      # a calibration saved before the plane was fitted: derive it from its own points
        fit = vision.fit_table_plane(data['points'])
        if fit:
            data['tablePlane'], data['tablePlaneMaxResidualMm'], data['tableTiltDeg'] = fit['plane'], fit['maxResidualMm'], fit['tiltDeg']
    return data


def decode(data_url) -> np.ndarray:
    from PIL import Image
    if not isinstance(data_url, str) or not data_url.startswith('data:image/') or len(data_url) > MAX_IMAGE_BYTES * 4 // 3 + 64:
        raise Refused('BAD_IMAGE', 'Ảnh không hợp lệ hoặc quá lớn.')
    try:
        return np.asarray(Image.open(io.BytesIO(base64.b64decode(data_url.split(',', 1)[1], validate=True))).convert('RGB'))
    except Exception:
        raise Refused('BAD_IMAGE', 'Không đọc được ảnh.') from None


def sample_images(sample) -> dict[str, np.ndarray]:
    from PIL import Image
    return {slot: np.asarray(Image.open(SAMPLES / Path(name).name).convert('RGB')) for slot, name in sample['images'].items()}


def observation(request) -> tuple[dict, list, dict, dict | None]:
    """(images by camera slot, state, source, sample). A sample is never mixed with live data."""
    if request.get('sample'):
        sample = next((s for s in samples()['samples'] if s['id'] == request['sample']), None)
        if not sample:
            raise Refused('UNKNOWN_SAMPLE', 'Không có observation mẫu này.')
        return sample_images(sample), sample.get('state'), {'image': 'sample', 'state': 'sample'}, sample
    images = {str(slot): decode(url) for slot, url in (request.get('images') or {}).items()}
    if not images:
        raise Refused('NO_IMAGE', 'Chưa có ảnh: bật camera hoặc chọn ảnh mẫu.')
    source = request.get('imageSource') if request.get('imageSource') in ('camera', 'file') else 'file'
    state = request.get('state')
    state_source = 'robot' if request.get('stateSource') == 'robot' and state else 'none'
    return images, state, {'image': source, 'state': state_source}, None


def parse_task(prompt):
    task = language.parse(prompt)
    if not task['ok']:
        raise Refused(task['code'], task['reason'])
    return task


# ---- grasp profiles: offsets verified on THIS robot, per kind of object ----------------------------------------------------------------------
def grasp_profile(task):
    """Verified offsets for the object the prompt names, from grasp-profiles.json next to the camera calibration. Looked up by 'colour shape', then 'shape', then
    'default'. Nothing is built in: another robot's offsets would be wrong here. Fields: pickImageMm / dropImageMm = [right, up] in the Head camera image (mm on the table),
    graspHeight / placeHeight in metres above the table."""
    try:
        data = json.loads((HOME / 'grasp-profiles.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    obj, found = task['object'], {}
    # Looked up by the most specific key first: 'red block' (this colour), 'block' (every block of this geometry, whatever the colour), 'default'. A key that is not there is
    # simply absent: the measurements of one object are never lent to another whose geometry was not verified.
    for key in (f"{obj.get('color')} {obj.get('shape')}", str(obj.get('shape')), 'default'):
        if isinstance(data.get(key), dict):
            found = dict(data[key])
            break
    dest = (task.get('destination') or {}).get('type')
    if isinstance(data.get(f'place:{dest}'), dict):       # the destination's own height and offset ('place:box', 'place:tray'): a deep box is not a flat tray
        found.update({k: v for k, v in data[f'place:{dest}'].items() if k in ('placeHeight', 'dropImageMm')})
    return found


GRIP_CLEARANCE_MM = 3.0


def grip_tool_mm(target, matrix, profile):
    """Where the jaws close, in the tool frame (mm). The URDF's tool frame sits on the fixed jaw's inner face (the jaw body is at +x, the moving jaw opens towards -x), so an
    object of width w ends up w/2 on the -x side of the TCP: the TCP must stand w/2 + clearance short of its centre. w is measured from the detection box on the calibrated
    table; the profile can override the whole vector (verified on this robot)."""
    if profile.get('gripToolMm'):
        return [float(v) for v in profile['gripToolMm']][:3] + [0.0] * (3 - len(profile['gripToolMm']))
    x0, y0, x1, y1 = target['bbox']
    corners = vision.project(matrix, [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) * 1000.0
    width = float(np.clip(min(np.ptp(corners[:, 0]), np.ptp(corners[:, 1])), 8.0, 30.0))
    return [-(width / 2.0 + float(profile.get('clearanceMm', GRIP_CLEARANCE_MM))), 0.0, 0.0]


def image_offset(matrix, pixel, right_up_mm):
    """Move a table point by [right, up] millimetres as seen in the Head camera image around `pixel`."""
    u, v = pixel
    here, east, north = vision.project(matrix, [[u, v], [u + 20, v], [u, v - 20]])
    e, n = east - here, north - here
    e, n = e / np.linalg.norm(e), n / np.linalg.norm(n)
    return here + (e * float(right_up_mm[0]) + n * float(right_up_mm[1])) / 1000.0


# ---- hybrid: detection -> camera calibration -> IK ----------------------------------------------------------------------------------------
def place_target(task, target, detections, calibration):
    """Table XY (m) of the destination, plus what it was taken from."""
    destination = task['destination']
    matrix = calibration['matrix']
    if destination is None:
        return None, None
    if destination['type'] == 'side':
        # "left/right/front/back" are directions in the camera image, the way the operator says them looking at the preview
        u, v = target['center']
        du, dv = {'left': (-1, 0), 'right': (1, 0), 'front': (0, 1), 'back': (0, -1)}[destination['side']]
        here, probe = vision.project(matrix, [[u, v], [u + du * 20, v + dv * 20]])
        direction = probe - here
        xy = here + direction / np.linalg.norm(direction) * motion.DEFAULTS['sideOffset']
        return xy, {'kind': 'side', 'side': destination['side'], 'pixel': None}
    holes = [d for d in detections if d['kind'] == 'hole']
    if holes and destination['color'] is None:
        free = vision.reading_order([h for h in holes if h.get('valid', True)])
        if free:     # the first free cup in reading order, at the point farthest from its rim
            hole = next((h for h in free if h.get('role') == 'place'), free[0])
            return vision.project(matrix, hole['slot'])[0], {'kind': 'hole', 'pixel': hole['slot'], 'polygon': hole['polygon'], 'confidence': hole['confidence']}
        # No free cup: the point T saved at calibration time is NOT used. It is where the tray was then, and the tray (or the bulbs in it) may have moved since.
        raise Refused('NO_FREE_HOLE', 'Không còn ô trống hợp lệ trong khay: ' + '; '.join(sorted({h.get('reason') or '?' for h in holes})) + '. (Điểm T đã lưu không được dùng thay thế vì khay có thể đã dịch chuyển.)')
    containers = [d for d in detections if d['kind'] == 'container' and (destination['color'] is None or d['color'] == destination['color'])]
    if len(containers) > 1:
        raise Refused('AMBIGUOUS_DESTINATION', f'Có {len(containers)} khay/hộp; hãy nói rõ màu.')
    if containers:
        pixel = containers[0]['center']
    else:
        what = {'tray': 'khay', 'box': 'hộp', 'bin': 'thùng'}.get(destination['type'], 'nơi đặt') + (' ' + language.COLOR_NAMES.get(destination['color'], destination['color']) if destination['color'] else '')
        raise Refused('NO_DESTINATION', f'Không thấy {what} trong ảnh hiện tại nên không biết đặt ở đâu (điểm T cũ không được dùng thay thế, vì khay/hộp có thể đã dịch chuyển).')
    return vision.project(matrix, pixel)[0], {'kind': destination['type'], 'pixel': pixel}


def plan_hybrid(request, task, images, state, source, sample):
    rgb = images.get('top') if 'top' in images else next(iter(images.values()))
    calibration = sample.get('calibration') if sample else load_calibration()
    started = time.monotonic()
    try:
        detector = 'yolo' if task['object']['shape'] == 'halogen' else request.get('detector') or 'color'    # a halogen bulb is never searched with colours
        detections = scene.analyse(rgb, calibration) if detector == 'yolo' and task['object']['shape'] == 'halogen' else vision.detect(rgb, detector)
    except (ValueError, ImportError) as error:
        raise Refused('DETECTOR_UNAVAILABLE', str(error)) from None
    destination = task.get('destination') or {}
    if task['object']['shape'] != 'halogen' and destination.get('type') == 'tray' and not destination.get('color') and scene.holes_available():
        try:    # a tray of cups: the segmentation model finds the EMPTY ones whatever the object is (no hole model per colour)
            detections = detections + scene.validate(scene.detect_holes(rgb), rgb.shape, calibration)
        except (ValueError, ImportError):
            pass
    detect_seconds = time.monotonic() - started
    height, width = rgb.shape[:2]
    result = {'detections': detections, 'imageSize': [width, height], 'detectSeconds': round(detect_seconds, 3)}
    # only what lies on the calibrated table can be picked: background colours outside it are not candidates
    on_table = detections
    if calibration and calibration.get('imageSize') == [width, height]:
        on_table = [d for d in detections if vision.inside_calibrated_area(calibration['points'], d['center'])]
    target, problem = vision.select(on_table, task['object'])
    if not target:
        if vision.select(detections, task['object'])[0]:
            return {**result, 'refusal': {'code': 'OUTSIDE_CALIBRATION', 'reason': 'Vật nằm ngoài vùng đã calibration.'}}
        return {**result, 'refusal': {'code': 'OBJECT_NOT_FOUND', 'reason': problem}}
    if not calibration:
        return {**result, 'target': target, 'refusal': {'code': 'NOT_CALIBRATED', 'reason': 'Chưa calibration camera với bàn: mở mục Calibration camera và chạm 4 điểm.'}}
    if calibration['imageSize'] != [width, height]:
        return {**result, 'target': target, 'refusal': {'code': 'CALIBRATION_MISMATCH', 'reason': 'Độ phân giải ảnh khác lúc calibration; calibration lại.'}}
    object_xy = vision.project(calibration['matrix'], target['center'])[0]
    place_xy, place = place_target(task, target, on_table, calibration)
    profile = grasp_profile(task)
    grip = grip_tool_mm(target, calibration['matrix'], profile)
    place_det = next((d for d in detections if place and place.get('pixel') is not None and (d.get('slot') == place['pixel'] or d.get('center') == place['pixel'])), None)
    vision.annotate(detections, calibration['matrix'], pick=target, place=place_det)       # every detector's output as one record: class, colour, bbox, polygon, pixel, robot x/y, role
    if profile.get('pickImageMm'):
        object_xy = image_offset(calibration['matrix'], target['center'], profile['pickImageMm'])
    if profile.get('dropImageMm') and place_xy is not None and place and place.get('pixel'):
        place_xy = image_offset(calibration['matrix'], place['pixel'], profile['dropImageMm'])
    start, gripper = (state[:5], state[5]) if state else (None, 10.0)
    try:
        settings = dict(request.get('settings') or {})
        settings.setdefault('tableZ', calibration.get('tableZ', 0.0))
        for key in ('graspHeight', 'placeHeight', 'gripperOpen', 'approachHeight'):
            if key in profile and settings.get(key) is None:
                settings[key] = profile[key]
        points = motion.pick_place(object_xy, place_xy, start_joints=start, start_gripper=gripper, table_plane=calibration.get('tablePlane'), grip_tool=[v / 1000.0 for v in grip], fold=request.get('fold') if isinstance(request.get('fold'), dict) else None, **settings)
    except motion.PlanRefused as error:
        return {**result, 'target': target, 'refusal': {'code': error.code, 'reason': str(error)}}
    return {**result, 'target': target, 'place': place, 'objectXY': [round(float(v), 4) for v in object_xy],
            'placeXY': None if place_xy is None else [round(float(v), 4) for v in place_xy], 'gripToolMm': [round(v, 1) for v in grip], 'calibrationRmsMm': calibration.get('rmsMm'), 'tableZ': calibration.get('tableZ', 0.0), 'tablePlane': calibration.get('tablePlane'), 'trajectory': points}


# ---- learned policies: ACT and SmolVLA ----------------------------------------------------------------------------------------------------
def _declared(path):
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def known_tasks():
    """What each checkpoint is KNOWN to have been trained for. The built-in entries, plus the declarations the School Administrator made in the web registry (synced to <VISTA_VLA_HOME>/registry-tasks.json) and, only for a checkpoint the registry does not declare, <VISTA_VLA_HOME>/model-tasks.json where the operator declares its tasks
    after reading its dataset and model card: {repo: {task, objects: [colours] or [null] for "any, colour not distinguished", destinations: [tray|box|bin]}}.
    Importing a checkpoint declares nothing: without an entry it is refused, because nothing says what it can do."""
    known = dict(TASKS)
    registry = _declared(HOME / 'registry-tasks.json')
    for repo, entry in list(registry.items()) + [(r, e) for r, e in _declared(HOME / 'model-tasks.json').items() if r not in registry]:
        try:
            objects = tuple(entry['objects'])
            destinations = tuple(entry['destinations'])
            if (isinstance(repo, str) and isinstance(entry['task'], str) and objects and destinations and all(o is None or o in language.COLORS for o in objects)
                    and all(d in language.CONTAINERS for d in destinations)):
                known[repo] = {'task': entry['task'][:200], 'objects': objects, 'destinations': destinations, 'note': str(entry.get('note', ''))[:300], 'declared': True}
        except (KeyError, TypeError):
            continue
    return known


def check_task(repo, task):
    """Does the checkpoint's declared task cover THIS prompt? A policy trained on one task is not asked for another, and the prompt's colour/destination are never turned into
    coordinates for it: an ACT/SmolVLA policy takes cameras (and for SmolVLA the prompt) and answers with joint actions, it does not take detector output."""
    known = known_tasks().get(repo)
    if not known:
        raise Refused('UNVERIFIED_MODEL', 'Checkpoint này chưa được khai báo tác vụ; không chạy theo prompt.')
    destination = task['destination']
    colours = [c for c in known['objects'] if c]
    if task['object']['color'] not in known['objects'] or not destination or destination['type'] not in known['destinations']:
        trained = f"khối {', '.join(language.COLOR_NAMES.get(c, c) for c in colours)}" if colours else 'một loại khối (không phân biệt màu)'
        raise Refused('TASK_NOT_TRAINED', f"Model chỉ học tác vụ \"{known['task']}\" ({trained}, đặt vào {', '.join(known['destinations'])}).")
    return known


def rss_mb():
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024)


def infer_policy(record, images, state, prompt, device, repeats=1):
    """One real forward pass of the pinned checkpoint. Returns (actions, measurements)."""
    import torch
    from lerobot.configs.policies import PreTrainedConfig
    from lerobot.policies.factory import make_pre_post_processors

    if device == 'auto':
        device = 'cuda' if torch.cuda.is_available() else 'cpu'
    folder = Path(record['path'])
    if not (folder / 'model.safetensors').is_file():
        raise Refused('MODEL_FILES_MISSING', 'File checkpoint không còn trên máy; hãy import lại.')
    started = time.monotonic()
    overrides = {'device_processor': {'device': device}}
    if record['architecture'] == 'smolvla':
        from lerobot.policies.smolvla.modeling_smolvla import SmolVLAPolicy as Policy
        config = PreTrainedConfig.from_pretrained(folder)
        config.vlm_model_name, config.load_vlm_weights = record['backbonePath'], False
        overrides['tokenizer_processor'] = {'tokenizer_name': record['backbonePath']}
    else:
        from lerobot.policies.act.modeling_act import ACTPolicy as Policy
        config = PreTrainedConfig.from_pretrained(folder)
        config.pretrained_backbone_weights = None       # the ResNet weights are inside the checkpoint: nothing else is downloaded
    config.device = device
    policy = Policy.from_pretrained(folder, config=config, strict=True)
    policy.eval()
    preprocessor, postprocessor = make_pre_post_processors(policy.config, pretrained_path=str(folder), preprocessor_overrides=overrides)
    load_seconds = time.monotonic() - started
    batch = {f'observation.images.{slot}': torch.from_numpy(image.copy()).permute(2, 0, 1).float() / 255 for slot, image in images.items()}
    batch['observation.state'] = torch.tensor(state, dtype=torch.float32)
    if record['architecture'] == 'smolvla':
        batch['task'] = prompt
    times = []
    for _ in range(repeats):
        torch.manual_seed(0)
        policy.reset()
        began = time.monotonic()
        with torch.inference_mode():
            actions = postprocessor(policy.predict_action_chunk(preprocessor(dict(batch)))).squeeze(0).cpu().float().numpy()
        times.append(time.monotonic() - began)
    measured = {'device': device, 'gpu': torch.cuda.get_device_name(0) if device == 'cuda' else None, 'loadSeconds': round(load_seconds, 2),
                'inferenceSeconds': round(times[0], 3), 'warmInferenceSeconds': round(float(np.median(times[1:])), 3) if len(times) > 1 else None,
                'peakVramMb': round(torch.cuda.max_memory_allocated() / 1e6) if device == 'cuda' else 0, 'peakRamMb': rss_mb()}
    return actions, measured


def resized(image):
    from PIL import Image
    return np.asarray(Image.fromarray(image).resize((640, 480)))


def plan_policy(request, task, images, state, source, sample):
    repo = request.get('model')
    record = registry().get(repo)
    if not record or record['architecture'] != request['method']:
        raise Refused('MODEL_NOT_IMPORTED', 'Chọn model đã import đúng kiến trúc.')
    known = check_task(repo, task)
    slots = [f.removeprefix('observation.images.') for f in record['cameras'] if 'empty_camera' not in f]
    missing = [s for s in slots if s not in images]
    if missing:
        raise Refused('MISSING_CAMERA', f"Model cần camera: {', '.join(slots)}. Thiếu: {', '.join(missing)}.")
    if not state:
        raise Refused('NO_ROBOT_STATE', 'Model cần tư thế robot (6 giá trị): đọc tư thế robot hoặc dùng observation mẫu.')
    prompt = ' '.join(str(request.get('prompt', '')).split())
    emit('progress', stage=f"Nạp {record['architecture'].upper()} và suy luận…")
    actions, measured = infer_policy(record, {s: resized(images[s]) for s in slots}, state, prompt if request['method'] == 'smolvla' else '', request.get('device') or 'auto',
                                     repeats=max(1, min(10, int(request.get('repeats') or 1))))
    result = {'model': {k: record[k] for k in ('repo', 'revision', 'architecture', 'license', 'sha256')}, 'trainedTask': known['task'], 'cameras': slots,
              'measurements': measured, 'actions': [[round(float(v), 3) for v in row] for row in actions]}
    try:
        points, info = motion.from_actions(actions, state)
    except motion.PlanRefused as error:
        return {**result, 'refusal': {'code': error.code, 'reason': str(error)}}
    return {**result, 'chunk': info, 'trajectory': points}


def plan(request):
    started = time.monotonic()
    motion.set_limits(limits.span_from_commissioning(request['commissioning']) if isinstance(request.get('commissioning'), str) else None)   # this arm's verified range
    method = request.get('method')
    if method not in ('hybrid', 'act', 'smolvla'):
        raise Refused('BAD_REQUEST', 'Chọn phương án: hybrid, act hoặc smolvla.')
    task = parse_task(request.get('prompt', ''))
    images, state, source, sample = observation(request)
    if state is not None and (len(state) != 6 or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in state)):
        raise Refused('BAD_STATE', 'Tư thế robot phải có 6 số hữu hạn.')
    emit('progress', stage='Đang lập kế hoạch…')
    result = (plan_hybrid if method == 'hybrid' else plan_policy)(request, task, images, state, source, sample)
    blockers = []
    if source['image'] != 'camera':
        blockers.append('Ảnh không lấy từ camera đang chạy (ảnh mẫu hoặc file).')
    if source['state'] != 'robot':
        blockers.append('Chưa đọc tư thế thật của robot.')
    if method == 'hybrid' and (cal := load_calibration()) and cal.get('checkMm') is None:
        blockers.append('Calibration chưa có điểm kiểm tra độc lập (K): ghi lại điểm kiểm tra trước khi chạy robot thật.')
    if result.get('trajectory'):
        result['summary'] = motion.summary(result['trajectory'])
        # a learned policy knows nothing about this table: once the station's camera calibration exists, its measured height bounds every method
        if 'tableZ' not in result and (calibration := load_calibration()):
            result['tableZ'] = calibration.get('tableZ')
            result['tablePlane'] = calibration.get('tablePlane')
    emit('result', method=method, prompt=request.get('prompt'), task=task, taskText=language.describe(task), source=source,
         physicalBlockers=blockers, totalSeconds=round(time.monotonic() - started, 2), execution='NOT_EXECUTED', **result)


def touch_point(p):
    try:
        pixel = [float(v) for v in p['pixel']]
        joints = [float(v) for v in p['joints']]
        pose = motion.fk(joints[:5])
        tip = pose.position
        axis = np.asarray(pose.rotation)[:, motion.TOOL_AXIS]
    except (KeyError, TypeError, ValueError):
        raise Refused('BAD_POINT', 'Mỗi điểm cần pixel trên ảnh và tư thế robot.') from None
    tilt = math.degrees(math.acos(float(np.clip(np.dot(axis, motion.DOWN), -1.0, 1.0))))
    return {'pixel': pixel, 'xy': [float(tip[0]), float(tip[1])], 'z': float(tip[2]), 'joints': joints[:5], 'tiltDeg': round(tilt, 1)}


def leave_one_out(points):
    """For each point: where the other points' transform says it should be, against where the arm really was (mm). Shows which point is wrong; never a cut-off."""
    import cv2
    out = []
    for i, p in enumerate(points):
        others = [q for j, q in enumerate(points) if j != i]
        if len(others) < 4:
            out.append(None)
            continue
        matrix, _ = cv2.findHomography(np.array([q['pixel'] for q in others]), np.array([q['xy'] for q in others]))
        if matrix is None or not np.isfinite(matrix).all():
            out.append(None)
            continue
        out.append(round(float(np.linalg.norm(vision.project(matrix, p['pixel'])[0] - np.array(p['xy'])) * 1000), 1))
    return out


def calibrate(request):
    points = [touch_point(p) for p in request.get('points') or []]
    size = request.get('imageSize')
    if not (isinstance(size, list) and len(size) == 2):
        raise Refused('BAD_REQUEST', 'Thiếu kích thước ảnh.')
    try:
        fit = vision.fit_homography(points)
    except ValueError as error:
        raise Refused('CALIBRATION_REFUSED', str(error)) from None
    check_mm = None
    everything = list(points)
    if request.get('check') is not None:
        check = touch_point(request['check'])
        predicted = vision.project(fit['matrix'], check['pixel'])[0]
        check_mm = round(float(np.linalg.norm(predicted - np.array(check['xy'])) * 1000), 2)
        everything.append({**check, 'check': True})
    heights = [p['z'] for p in everything]
    loo = leave_one_out(everything)
    labels = [str(i + 1) for i in range(len(points))] + (['K'] if len(everything) > len(points) else [])
    report = [{'label': label, 'pixel': [round(v, 1) for v in p['pixel']], 'xyzMm': [round(p['xy'][0] * 1000, 1), round(p['xy'][1] * 1000, 1), round(p['z'] * 1000, 1)],
               'tiltDeg': p['tiltDeg'], 'errMm': e} for label, p, e in zip(labels, everything, loo)]
    spread = round((max(heights) - min(heights)) * 1000, 1)
    plane = vision.fit_table_plane(everything)
    data = {**fit, 'imageSize': size, 'points': everything, 'checkMm': check_mm, 'zSpreadMm': spread, 'report': report, 'tableZ': round(float(np.median(heights)) - 0.003, 4),
            'tablePlane': plane and plane['plane'], 'tablePlaneMaxResidualMm': plane and plane['maxResidualMm'], 'tableTiltDeg': plane and plane['tiltDeg'],
            'trayPixel': request.get('trayPixel'), 'createdAt': time.strftime('%Y-%m-%dT%H:%M:%S%z')}
    HOME.mkdir(parents=True, exist_ok=True)
    CALIBRATION.write_text(json.dumps(data, indent=1))
    emit('result', calibration={k: data[k] for k in ('rmsMm', 'checkMm', 'zSpreadMm', 'report', 'tableZ', 'tableTiltDeg', 'tablePlaneMaxResidualMm', 'points', 'createdAt', 'imageSize')} | {'hasTray': bool(data['trayPixel'])})


def status():
    calibration = load_calibration()
    source = samples()
    for sample in source['samples']:
        sample['previews'] = {slot: f"data:image/jpeg;base64,{base64.b64encode((SAMPLES / name).read_bytes()).decode()}" for slot, name in sample['images'].items()}
    emit('result', runtime=runtime(), models=list(registry().values()), tasks=known_tasks(), samples=source['samples'],
         calibration=calibration and {k: calibration.get(k) for k in ('rmsMm', 'checkMm', 'zSpreadMm', 'report', 'tableTiltDeg', 'tablePlaneMaxResidualMm', 'createdAt', 'imageSize')} | {'points': len(calibration['points']), 'hasTray': bool(calibration.get('trayPixel'))},
         yolo=vision.yolo_available(), holes=scene.holes_available())


def detect_stream():
    """Live view: stays alive and answers one frame per stdin line, until stdin closes. Detection only: no plan, no model, no robot, nothing is written to disk.

    in:  {"id": "...", "image": "data:image/jpeg;base64,...", "detector": "color" | "yolo"}
    out: {"type": "detections", "id", "detections", "imageSize", "seconds"} or {"type": "error", "id", "code", "message"}; one frame failing does not end the stream.
    """
    emit('ready')
    for line in sys.stdin:
        if not line.strip():
            continue
        frame_id = None
        try:
            request = json.loads(line)
            frame_id = str(request.get('id', ''))[:40]
            rgb = decode(request.get('image'))
            started = time.monotonic()
            if request.get('detector') == 'yolo' and scene.holes_available():
                detections = scene.analyse(rgb, load_calibration())
            else:
                detections = vision.detect(rgb, 'yolo' if request.get('detector') == 'yolo' else 'color')
            emit('detections', id=frame_id, detections=detections, imageSize=[int(rgb.shape[1]), int(rgb.shape[0])], seconds=round(time.monotonic() - started, 3))
        except Refused as error:
            emit('error', id=frame_id, code=error.code, message=str(error))
        except Exception as error:
            emit('error', id=frame_id, code='WORKER_FAILED', message=f'{type(error).__name__}: {str(error)[:200]}')
    return 0


def main(argv=None):
    command = (argv or sys.argv[1:] or [''])[0]
    os.environ.setdefault('HF_HUB_DISABLE_TELEMETRY', '1')
    os.environ['HF_HUB_OFFLINE'] = os.environ['TRANSFORMERS_OFFLINE'] = '1'     # planning and inference never go to the network
    try:
        if command == 'status':
            return status()
        if command == 'detect-stream':
            return detect_stream()
        request = json.loads(sys.stdin.read() or '{}')
        if command == 'plan':
            return plan(request)
        if command == 'calibrate':
            return calibrate(request)
        if command == 'verify':
            rgb = decode(request.get('image'))
            return emit('result', **scene.verify(rgb, request.get('place') or {}, load_calibration()))
        if command == 'detect':
            images, _, source, _ = observation(request)
            rgb = images.get('top') if 'top' in images else next(iter(images.values()))
            return emit('result', detections=vision.detect(rgb, request.get('detector') or 'color'), imageSize=[rgb.shape[1], rgb.shape[0]], source=source)
        raise Refused('BAD_REQUEST', 'Lệnh không hỗ trợ.')
    except Refused as error:
        emit('error', code=error.code, message=str(error))
    except ImportError as error:
        emit('error', code='RUNTIME_MISSING', message=f'Môi trường VLA thiếu gói {error.name}. Chạy vla/setup-vla.sh.')
    except Exception as error:
        text = str(error)
        if 'out of memory' in text.lower():
            emit('error', code='OUT_OF_MEMORY', message='GPU không đủ bộ nhớ. Đóng ứng dụng đang dùng GPU rồi chạy lại.')
        else:
            emit('error', code='WORKER_FAILED', message=f'{type(error).__name__}: {text[:300]}')
    return 1


if __name__ == '__main__':
    sys.exit(main() or 0)
