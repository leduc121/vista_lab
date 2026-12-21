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
import ref_pick   # noqa: E402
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


def pick_report(target, object_xy, points, matrix):
    """What the pick is made of, for the Preview and the log: the box and its centre (the object), the point the jaw tip is sent to (after the jaw offset), and every number between."""
    grasp = next(p for p in points if p['phase'] == 'grasp')
    frame = motion.fk(grasp['joints'])
    tcp = np.asarray(frame.position, dtype=float)
    back = np.linalg.inv(np.asarray(matrix, dtype=float)) @ np.array([tcp[0], tcp[1], 1.0])
    x_axis = np.asarray(frame.rotation, dtype=float)[:2, 0]
    return {'bbox': [round(float(v), 1) for v in target['bbox']], 'centerPixel': [round(float(v), 1) for v in target['center']], 'gripPixel': [round(float(back[0] / back[2]), 1), round(float(back[1] / back[2]), 1)],
            'objectMm': [round(float(v) * 1000, 1) for v in object_xy], 'tcpMm': [round(float(v) * 1000, 1) for v in tcp], 'shiftMm': round(float(np.linalg.norm(tcp[:2] - object_xy)) * 1000, 1),
            'jawAxisXY': [round(float(v), 3) for v in x_axis / max(np.linalg.norm(x_axis), 1e-9)], 'method': 'legacy', 'imageSize': [640, 480]}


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


MAX_DROP_MM = 20.0      # release height above the grasp height (same kind of tray): more than this and the bulb falls onto the cup


def undo_height(calibration, xy, asked, point_height, width, height):
    """The table homography places a point standing `point_height` above the table too far from the point under the camera. With the camera's height given (and the camera looking
    straight down, so that the image centre is the point under it) it is pulled back; without it nothing is changed."""
    camera = float(asked.get('cameraHeight') or 0)
    if not camera or point_height >= camera:
        return np.asarray(xy, float)
    nadir = vision.project(calibration['matrix'], [width / 2, height / 2])[0]
    return nadir + (np.asarray(xy, float) - nadir) * (camera - point_height) / camera


def hole_width_mm(matrix, hole):
    """Width of the free part of an empty cup on the table: the largest circle inside its mask (scene.inner_point)."""
    if not hole.get('slotRadiusPx'):
        return None
    (u, v), r = hole['slot'], hole['slotRadiusPx']
    left, right = vision.project(matrix, [[u - r, v], [u + r, v]])
    return round(float(np.linalg.norm(right - left)) * 1000, 1)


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
    # a hole the bulb does not fit (when its size was given), or one no whole trajectory was found for, is passed over for the next free one
    hole_min = float((request.get('settings') or {}).get('holeMin') or 0) * 1000
    for d in detections:
        if d.get('kind') != 'hole' or not d.get('valid', True):
            continue
        if d.get('slot') in request.get('skipHoles', []):
            d.update(valid=False, reason='không có quỹ đạo an toàn tới ô')
        elif hole_min and task['object']['shape'] == 'halogen' and hole_width_mm(calibration['matrix'], d) is not None and hole_width_mm(calibration['matrix'], d) < hole_min:
            d.update(valid=False, reason='ô nhỏ hơn kích thước chứa bóng đã đo')
    place_xy, place = place_target(task, target, on_table, calibration)
    profile = grasp_profile(task)
    halogen = task['object'].get('shape') == 'halogen'
    reference = None
    if halogen:       # the pick of the reference station (ref_pick.py); the old bbox-width grip_tool and image offsets are not used for it
        try:
            cal_tip = ref_pick.calibration_of(calibration['points'])
            stored = ref_pick.read_offsets(HOME / 'grasp-offsets.json')
            offsets = ref_pick.choose_offsets(stored, ref_pick.direction_of(target['center'], (place or {}).get('pixel'), width))
            asked = request.get('settings') or {}
            rim_mode = None
            if asked.get('rimGrasp'):
                rim, diameter = target.get('rim'), float(asked.get('rimDiameter') or 0) * 1000
                top = float(asked.get('objectTop') or 0)
                if not diameter or not top:
                    raise motion.PlanRefused('RIM_INPUT_MISSING', 'Gắp theo vành cần đường kính vành và chiều cao đỉnh bóng so với bàn (đo bằng thước).')
                if not rim:
                    raise motion.PlanRefused('RIM_NOT_FOUND', 'Không phân biệt được vành bóng trong ảnh nên không tạo điểm gắp. Chỉnh exposure/ánh sáng hoặc chuyển về gắp theo tâm box.')
                seen = ref_pick.rim_diameter_mm(cal_tip['matrix'], rim)
                if abs(seen - diameter) > ref_pick.RIM_DIAMETER_TOL * diameter:
                    raise motion.PlanRefused('RIM_UNCERTAIN', f'Đường viền tìm được rộng {seen:.0f} mm, không khớp đường kính vành đã đo {diameter:.0f} mm: không tạo điểm gắp.')
                rim_mode = {'rim': rim, 'diameterMm': diameter, 'seenMm': seen, 'top': top}
            aim = ref_pick.target(cal_tip, rim_mode['rim']['center'] if rim_mode else target['center'], offsets)
            if rim_mode:
                centre = undo_height(calibration, aim['xy'], asked, top, width, height)      # the rim stands above the table the homography maps
                grasp_height = asked.get('graspHeight') if offsets['cao_tcp_so_voi_ban_mm'] is None else offsets['cao_tcp_so_voi_ban_mm'] / 1000.0
                if not grasp_height:
                    raise motion.PlanRefused('RIM_INPUT_MISSING', 'Gắp theo vành cần chiều cao điểm kẹp so với bàn.')
                fixed_side = ref_pick.jaw_direction(centre, cal_tip['tableZ'] + float(grasp_height), motion.calibration_roll(calibration.get('points')))
                # the fixed jaw goes down INSIDE the rim, JAW_CLEARANCE from the wall on the moving jaw's side; the moving jaw comes down outside and pinches the wall
                reach = (rim_mode['diameterMm'] / 2 - motion.JAW_CLEARANCE_MM) / 1000.0
                tip_xy = centre - fixed_side * reach
                aim = {**aim, 'xy': tip_xy, 'pixel': ref_pick.unproject(cal_tip['matrix'], tip_xy)}
                if not ref_pick.inside(cal_tip['polygon'], aim['pixel']):
                    raise motion.PlanRefused('OUTSIDE_CALIBRATION', 'Ngàm cố định sẽ nằm ngoài vùng đã calibration.')
                opening = (motion.GRIPPER_FACE_MM + motion.GRIPPER_MM_PER_COUNT * motion.WIDE_COUNTS) / 1000.0
                rim_mode.update(centreXY=centre, jawPixels=[aim['pixel'], ref_pick.unproject(cal_tip['matrix'], tip_xy - fixed_side * opening)])
        except motion.PlanRefused as error:
            return {**result, 'target': target, 'refusal': {'code': error.code, 'reason': str(error)}}
        reference = {'xy': aim['xy'], 'selected': aim['selected'], 'tableZ': cal_tip['tableZ']}
        saved = {ref_pick.HEIGHT_SETTING[k]: offsets[k] / 1000.0 for k in ref_pick.HEIGHT_KEYS if offsets[k] is not None}      # the saved heights win over the panel's for the halogen pick; unset ones keep the reference's formulas
        if offsets.get(ref_pick.TILT_KEY) is not None:
            saved['jawTilt'] = offsets[ref_pick.TILT_KEY]
        if rim_mode:     # pre-grasp and travel stand clear above the bulb: its top plus the clearance, unless the file says otherwise
            clear = rim_mode['top'] + float(asked.get('topClearance') or 0.03)
            saved.setdefault('hoverHeight', clear)
            saved.setdefault('travelHeight', saved['hoverHeight'])
            saved['approachHeight'] = max(clear, float(asked.get('approachHeight') or 0))      # the carried bulb crosses to the hole above its own clearance height
            if saved['hoverHeight'] < clear - 1e-6:
                raise_height = f'Độ cao tiếp cận đã lưu ({saved["hoverHeight"] * 1000:.0f} mm) thấp hơn đỉnh bóng + khoảng hở ({clear * 1000:.0f} mm).'
                return {**result, 'target': target, 'refusal': {'code': 'BAD_HEIGHTS', 'reason': raise_height}}
        if saved:
            request = {**request, 'settings': {**(request.get('settings') or {}), **saved}}
    grip = [0.0, 0.0, 0.0] if halogen else grip_tool_mm(target, calibration['matrix'], profile)
    asked = request.get('settings') or {}
    bulb_mm = rim_mode['diameterMm'] if halogen and rim_mode else (float(asked.get('rimDiameter') or 0) * 1000 if halogen and asked.get('wallOffset') else 0)
    if bulb_mm:     # pinched by the wall on the moving jaw's side, the bulb hangs with its centre one radius from the fixed jaw: that point, not the jaw, goes over the hole
        grip = [float(v) * 1000 for v in ref_pick.FIXED_JAW_TIP_IN_TOOL_M + np.array([bulb_mm / 2000.0, 0.0, 0.0])]
    if halogen and place_xy is not None and place and place.get('kind') == 'hole' and asked.get('holeHeight'):
        place_xy = undo_height(calibration, place_xy, asked, float(asked['holeHeight']), width, height)
    place_det = next((d for d in detections if place and place.get('pixel') is not None and (d.get('slot') == place['pixel'] or d.get('center') == place['pixel'])), None)
    vision.annotate(detections, calibration['matrix'], pick=target, place=place_det)       # every detector's output as one record: class, colour, bbox, polygon, pixel, robot x/y, role
    if profile.get('pickImageMm') and not halogen:
        object_xy = image_offset(calibration['matrix'], target['center'], profile['pickImageMm'])
    if profile.get('dropImageMm') and not bulb_mm and place_xy is not None and place and place.get('pixel'):
        place_xy = image_offset(calibration['matrix'], place['pixel'], profile['dropImageMm'])
    start, gripper = (state[:5], state[5]) if state else (None, 10.0)
    try:
        settings = dict(request.get('settings') or {})
        settings.setdefault('tableZ', calibration.get('tableZ', 0.0))
        for key in ('graspHeight', 'placeHeight', 'gripperOpen', 'gripperWide', 'gripperClosed', 'approachHeight'):
            if key in profile and settings.get(key) is None:
                settings[key] = profile[key]
        # The jaws open as far as THIS follower's calibration and THIS object need, not as wide as possible; the wrist roll is the one the camera calibration was taken with.
        for key, value in motion.gripper_settings(None).items():
            if settings.get(key) is None:
                settings[key] = value
        if settings.get('roll') is None:
            settings['roll'] = motion.calibration_roll(calibration.get('points'))
        points = motion.pick_place(object_xy, place_xy, start_joints=start, start_gripper=gripper, table_plane=calibration.get('tablePlane'), grip_tool=[v / 1000.0 for v in grip], reference_pick=reference, fold=request.get('fold') if isinstance(request.get('fold'), dict) else None, **settings)
    except motion.PlanRefused as error:
        if halogen and place and place.get('kind') == 'hole':
            skip = [*request.get('skipHoles', []), place['pixel']]
            if any(d.get('kind') == 'hole' and d.get('valid', True) and d.get('slot') not in skip for d in detections):
                return plan_hybrid({**request, 'skipHoles': skip}, task, images, state, source, sample)
        return {**result, 'target': target, 'refusal': {'code': error.code, 'reason': str(error)}}
    pick = pick_report(target, object_xy, points, calibration['matrix'])
    if halogen:
        pick = {'bbox': [round(float(v), 1) for v in target['bbox']], 'centerPixel': [round(float(v), 1) for v in target['center']], 'gripPixel': [round(float(v), 1) for v in aim['pixel']],
                'method': 'reference', 'offsetSet': offsets['set'], 'fileHeights': {'grasp': offsets['cao_tcp_so_voi_ban_mm'] is not None, 'place': offsets['cao_tcp_khi_tha_so_voi_ban_mm'] is not None}, 'heightsMm': reference.get('heightsMm'), 'heightSource': reference.get('heightSource'), 'posture': reference.get('posture'), 'dropHeightMm': round(float(settings.get('placeHeight', 0)) * 1000, 1), 'referenceOffsets': ref_pick.REFERENCE_VALUES.get(offsets['set'], ref_pick.REFERENCE_VALUES['gap']), 'selectedMm': [round(float(v) * 1000, 1) for v in aim['selected']], 'tipTargetMm': [round(float(v) * 1000, 1) for v in aim['xy']],
                'shiftMm': round(float(np.linalg.norm(aim['xy'] - aim['selected'])) * 1000, 1), 'offsets': offsets, 'tableZmm': round(cal_tip['tableZ'] * 1000, 1),
                'validationMm': None if cal_tip['validationMm'] is None else round(cal_tip['validationMm'], 1), 'imageSize': [width, height]}
    if halogen:
        drop_mm = round((float(settings.get('placeHeight', 0)) - float(settings.get('graspHeight', 0))) * 1000, 1)
        pick.update(confidence=round(float(target.get('confidence', 0)), 2), holeConfidence=None if not place_det else round(float(place_det.get('confidence', 0)), 2),
                    dropMm=drop_mm, bulbOffsetMm=round(bulb_mm / 2, 1))
        if place_xy is not None:
            wrist = motion.tcp_xy_for(place_xy, settings.get('placeHeight', motion.DEFAULTS['placeHeight']), lambda x, y: settings.get('tableZ', 0.0), [v / 1000.0 for v in grip], settings.get('roll'))
            pick.update(placeTargetMm=[round(float(v) * 1000, 1) for v in place_xy], placeOffsetMm=[round(float(v) * 1000, 1) for v in (wrist - np.asarray(place_xy))])
    if halogen and rim_mode:
        hole_mm = None
        if place_det and place_det.get('slotRadiusPx'):
            hole_mm = hole_width_mm(calibration['matrix'], place_det)
        pick.update(method='rim', rim=rim_mode['rim'], rimMm=round(rim_mode['seenMm'], 1), rimMeasuredMm=round(rim_mode['diameterMm'], 1), holeMm=hole_mm,
                    jawPixels=[[round(float(v), 1) for v in p] for p in rim_mode['jawPixels']],
                    centreMm=[round(float(v) * 1000, 1) for v in rim_mode['centreXY']])
        # the jaws have JAW_CLEARANCE_MM of room on each side: a calibration less accurate than that can put a jaw on the glass, so it is shown on the Twin only
        check = calibration.get('checkMm')
        if check is None or check > motion.JAW_CLEARANCE_MM:
            result['rimBlockers'] = [f'Gắp theo vành chỉ chạy thật khi điểm kiểm tra calibration lệch không quá {motion.JAW_CLEARANCE_MM:g} mm (hiện {"chưa có" if check is None else f"{check:g} mm"}).']
    if halogen and rim_mode and place_xy is not None and pick['dropMm'] > MAX_DROP_MM:
        result.setdefault('rimBlockers', []).append(f'Độ cao thả cao hơn độ cao kẹp {pick["dropMm"]:g} mm: bóng sẽ rơi và nảy khỏi ô. Đặt độ cao thả cao hơn độ cao kẹp không quá {MAX_DROP_MM:g} mm (cộng chênh lệch độ cao hai khay).')
    return {**result, 'target': target, 'pick': pick, 'place': place, 'objectXY': [round(float(v), 4) for v in object_xy],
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


def load_policy(record, device):
    """The pinned checkpoint on `device`, with its own pre/post processors (normalisation statistics included). Returns (policy, preprocessor, postprocessor, device, load_seconds)."""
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
    return policy, preprocessor, postprocessor, device, time.monotonic() - started


def infer_policy(record, images, state, prompt, device, repeats=1):
    """One real forward pass of the pinned checkpoint. Returns (actions, measurements)."""
    import torch

    policy, preprocessor, postprocessor, device, load_seconds = load_policy(record, device)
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


JOINT_LABELS = [*motion.JOINT_NAMES, 'gripper']


def training_state_range(record):
    """What the checkpoint was trained on, from the normalisation statistics it carries (observation.state min / max / mean / std per joint), or None when it carries none.
    A policy only knows the proprioception it was trained on: a robot whose joint zeros differ (another calibration) reads values the network never saw."""
    folder = Path(record['path'])
    for file in sorted(folder.glob('*normalizer_processor.safetensors')):
        from safetensors.numpy import load_file
        tensors = load_file(str(file))
        if all(f'observation.state.{k}' in tensors for k in ('min', 'max', 'mean', 'std')):
            return {k: tensors[f'observation.state.{k}'].astype(float).tolist() for k in ('min', 'max', 'mean', 'std')}
    return None


def state_compatibility(record, state):
    """Is the measured state inside what the checkpoint was trained on? A joint counts as outside when it is beyond the training minimum or maximum by more than that joint's own
    training standard deviation. Nothing here changes the state or the action: it tells the operator, and stops the run, instead of letting the network guess."""
    stats = training_state_range(record)
    if stats is None or state is None:
        return {'checked': False, 'outside': [], 'joints': []}
    joints, outside = [], []
    for i, name in enumerate(JOINT_LABELS):
        low, high, mean, std = stats['min'][i], stats['max'][i], stats['mean'][i], max(stats['std'][i], 1e-6)
        value = float(state[i])
        out = value < low - std or value > high + std
        joints.append({'joint': name, 'value': round(value, 1), 'trainMin': round(low, 1), 'trainMax': round(high, 1), 'trainMean': round(mean, 1), 'z': round((value - mean) / std, 1), 'outside': out})
        if out:
            outside.append(name)
    return {'checked': True, 'outside': outside, 'joints': joints}


def incompatible_text(report):
    bad = [j for j in report['joints'] if j['outside']]
    return 'Tư thế robot nằm ngoài dải dữ liệu mà checkpoint đã học (calibration/tư thế khác robot đã thu dữ liệu): ' + '; '.join(
        f"{j['joint']} = {j['value']} (đã học {j['trainMin']} … {j['trainMax']})" for j in bad)


def policy_meta(record, policy):
    """What the rollout must agree on with the checkpoint: the control rate it was trained at (from the dataset's own info.json when this machine has it, else LeRobot's default of
    30), the joint order of the state/action vectors when the dataset names them, and how many actions one observation buys (n_action_steps; 1 with temporal ensembling)."""
    fps, source, names = 30.0, 'default', None
    if isinstance(record.get('fps'), (int, float)) and record['fps'] > 0:
        fps, source = float(record['fps']), 'registry'
    for dataset in record.get('datasets') or []:
        try:
            from huggingface_hub import hf_hub_download
            info = json.loads(Path(hf_hub_download(dataset, 'meta/info.json', repo_type='dataset', local_files_only=True)).read_text())
        except Exception:
            continue
        if isinstance(info.get('fps'), (int, float)) and info['fps'] > 0:
            fps, source = float(info['fps']), 'dataset'
        names = (info.get('features', {}).get('observation.state') or {}).get('names')
        break
    expected = [f'{j}.pos' for j in motion.JOINT_NAMES] + ['gripper.pos']
    if names and list(names) != expected:
        raise Refused('JOINT_ORDER_MISMATCH', f'Thứ tự khớp của dataset ({", ".join(map(str, names))}) khác thứ tự của robot ({", ".join(expected)}).')
    config = policy.config
    ensemble = getattr(config, 'temporal_ensemble_coeff', None) is not None
    block = 1 if ensemble else max(1, int(getattr(config, 'n_action_steps', 1) or 1))
    return {'fps': fps, 'fpsSource': source, 'jointOrder': 'dataset' if names else 'assumed', 'block': block, 'temporalEnsemble': ensemble, 'chunkSize': int(getattr(config, 'chunk_size', 0) or 0)}


def rollout_server():
    """The checkpoint loaded ONCE, then one request per block: {'op': 'step', 'seq', 'images', 'state'} -> the next block of actions, resampled for the runner. LeRobot's own rollout
    calls policy.select_action every control tick and lets the policy's action queue (n_action_steps) decide when to run the network; here the same select_action is called
    n_action_steps times on ONE observation, so the network runs once per block and never on an old frame. The runner asks again only when the block is used up."""
    import hashlib
    import torch
    first = json.loads(sys.stdin.readline() or '{}')
    repo = first.get('model')
    record = registry().get(repo)
    if first.get('op') != 'open' or not record or record['architecture'] not in ('act', 'smolvla'):
        raise Refused('MODEL_NOT_IMPORTED', 'Chọn model đã import (ACT hoặc SmolVLA).')
    motion.set_limits(limits.span_from_commissioning(first['commissioning']) if isinstance(first.get('commissioning'), str) else None)
    motion.set_gripper_range(limits.gripper_range_from_commissioning(first['commissioning']) if isinstance(first.get('commissioning'), str) else None)
    slots = [f.removeprefix('observation.images.') for f in record['cameras'] if 'empty_camera' not in f]
    emit('progress', stage=f"Nạp {record['architecture'].upper()} một lần…")
    policy, preprocessor, postprocessor, device, load_seconds = load_policy(record, first.get('device') or 'auto')
    meta = policy_meta(record, policy)
    prompt = ' '.join(str(first.get('prompt', '')).split()) if record['architecture'] == 'smolvla' else ''
    policy.reset(); preprocessor.reset(); postprocessor.reset()
    emit('ready', cameras=slots, device=device, loadSeconds=round(load_seconds, 2), **meta)
    seen = {}
    for line in sys.stdin:
        try:
            request = json.loads(line)
        except ValueError:
            continue
        if request.get('op') == 'close':
            break
        if request.get('op') != 'step':
            continue
        seq = request.get('seq')
        try:
            state = request.get('state')
            if not isinstance(state, list) or len(state) != 6 or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in state):
                raise Refused('BAD_STATE', 'Tư thế robot phải có 6 số hữu hạn.')
            compatibility = state_compatibility(record, state)
            if compatibility['outside']:
                raise Refused('STATE_OUT_OF_DISTRIBUTION', incompatible_text(compatibility))
            images = {str(slot): decode(url) for slot, url in (request.get('images') or {}).items()}
            missing = [s for s in slots if s not in images]
            if missing:
                raise Refused('MISSING_CAMERA', f"Model cần camera: {', '.join(slots)}. Thiếu: {', '.join(missing)}.")
            prints = {s: hashlib.sha256(np.ascontiguousarray(images[s]).tobytes()).hexdigest()[:10] for s in slots}
            frames = request.get('frames') if isinstance(request.get('frames'), dict) else {}
            stale = [s for s in slots if isinstance(frames.get(s), dict) and isinstance(frames[s].get('seq'), int) and seen.get(s) == frames[s]['seq']]
            if stale:        # the camera's own frame counter did not move since the last observation: that frame was already used (identical-looking pictures are NOT taken as stale)
                raise Refused('STALE_OBSERVATION', f"Camera {', '.join(stale)} chưa có khung hình mới kể từ lần suy luận trước (bộ đếm khung của camera không tăng).")
            seen.update({s: frames[s]['seq'] for s in slots if isinstance(frames.get(s), dict) and isinstance(frames[s].get('seq'), int)})
            began = time.monotonic()
            batch = {f'observation.images.{s}': torch.from_numpy(resized(images[s]).copy()).permute(2, 0, 1).float() / 255 for s in slots}
            batch['observation.state'] = torch.tensor(state, dtype=torch.float32)
            if record['architecture'] == 'smolvla':
                batch['task'] = prompt
            with torch.inference_mode():
                observation = preprocessor(batch)
                block = [postprocessor(policy.select_action(observation)).squeeze(0).cpu().float().numpy() for _ in range(meta['block'])]
            points, info = motion.from_actions(np.stack(block), state, fps=meta['fps'])
            emit('chunk', seq=seq, trajectory=points, info=info, inferenceSeconds=round(time.monotonic() - began, 3), fingerprints=prints, frames=frames, stateZ=[j['z'] for j in compatibility['joints']], actions=len(block),
                 raw=[[round(float(v), 3) for v in row] for row in np.stack(block)])
        except Refused as error:
            emit('error', seq=seq, code=error.code, message=str(error))
        except motion.PlanRefused as error:
            emit('error', seq=seq, code=error.code, message=str(error))
        except Exception as error:
            emit('error', seq=seq, code='WORKER_FAILED', message=f'{type(error).__name__}: {str(error)[:200]}')
    return 0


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
    # what the checkpoint actually received, so the Preview can show it: per observation.images.<slot> the frame's source, size and a short fingerprint (a sample is never mixed in)
    import hashlib
    fed = {s: {'role': 'wrist' if s in ('wrist', 'handeye') else 'head', 'source': source['image'], 'size': [int(images[s].shape[1]), int(images[s].shape[0])],
               'fingerprint': hashlib.sha256(np.ascontiguousarray(images[s]).tobytes()).hexdigest()[:10]} for s in slots}
    compatibility = state_compatibility(record, state)
    result = {'stateCompatibility': compatibility, 'model': {k: record[k] for k in ('repo', 'revision', 'architecture', 'license', 'sha256')}, 'trainedTask': known['task'], 'cameras': slots, 'observation': fed,
              'measurements': measured, 'actions': [[round(float(v), 3) for v in row] for row in actions]}
    try:
        points, info = motion.from_actions(actions, state)
    except motion.PlanRefused as error:
        return {**result, 'refusal': {'code': error.code, 'reason': str(error)}}
    return {**result, 'chunk': info, 'trajectory': points}


def plan(request):
    started = time.monotonic()
    motion.set_limits(limits.span_from_commissioning(request['commissioning']) if isinstance(request.get('commissioning'), str) else None)   # this arm's verified range
    motion.set_gripper_range(limits.gripper_range_from_commissioning(request['commissioning']) if isinstance(request.get('commissioning'), str) else None)   # and its gripper's
    method = request.get('method')
    if method not in ('hybrid', 'act', 'smolvla'):
        raise Refused('BAD_REQUEST', 'Chọn phương án: hybrid, act hoặc smolvla.')
    task = parse_task(request.get('prompt', ''))
    images, state, source, sample = observation(request)
    if state is not None and (len(state) != 6 or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in state)):
        raise Refused('BAD_STATE', 'Tư thế robot phải có 6 số hữu hạn.')
    emit('progress', stage='Đang lập kế hoạch…')
    result = (plan_hybrid if method == 'hybrid' else plan_policy)(request, task, images, state, source, sample)
    blockers = list(result.pop('rimBlockers', []))
    if source['image'] != 'camera':
        blockers.append('Ảnh không lấy từ camera đang chạy (ảnh mẫu hoặc file).')
    if source['state'] != 'robot':
        blockers.append('Chưa đọc tư thế thật của robot.')
    if (result.get('stateCompatibility') or {}).get('outside'):
        blockers.append(incompatible_text(result['stateCompatibility']))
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


RECHECK_LIMIT_MM = 7.5      # motion.JAW_CLEARANCE_MM: the room the jaws have around the wall


def recheck(request):
    """At the pre-grasp: is the bulb still seen where the plan was made for it? Hidden, unsure or moved means no: nothing is guessed."""
    calibration = load_calibration()
    expected, box = request.get('expected'), request.get('bbox')
    if not calibration or not expected or not box:
        return {'ok': False, 'reason': 'Thiếu calibration hoặc mục tiêu đã lập kế hoạch.'}
    rgb = decode(request.get('image'))
    bulbs = [d for d in scene.analyse(rgb, calibration) if d.get('kind') != 'hole']
    if not bulbs:
        return {'ok': False, 'reason': 'Không thấy bóng ở pre-grasp (bị tay máy che hoặc đã mất).'}
    seen = min(bulbs, key=lambda d: math.dist(d['center'], expected))
    before, after = vision.project(calibration['matrix'], [expected, seen['center']])
    delta = [round(float(v) * 1000, 1) for v in (after - before)]
    sizes = [(seen['bbox'][i + 2] - seen['bbox'][i]) / max(1.0, box[i + 2] - box[i]) for i in (0, 1)]
    reason = None
    if min(sizes) < 0.8 or max(sizes) > 1.25:
        reason = 'Khung bóng đổi kích thước nhiều (có thể bị che một phần).'
    elif math.hypot(*delta) > RECHECK_LIMIT_MM:
        reason = f'Bóng lệch X {delta[0]} mm, Y {delta[1]} mm so với lúc lập kế hoạch.'
    return {'ok': reason is None, 'reason': reason, 'deltaMm': delta, 'confidence': round(float(seen.get('confidence', 0)), 2)}


def main(argv=None):
    command = (argv or sys.argv[1:] or [''])[0]
    os.environ.setdefault('HF_HUB_DISABLE_TELEMETRY', '1')
    os.environ['HF_HUB_OFFLINE'] = os.environ['TRANSFORMERS_OFFLINE'] = '1'     # planning and inference never go to the network
    try:
        if command == 'status':
            return status()
        if command == 'detect-stream':
            return detect_stream()
        if command == 'rollout-server':
            return rollout_server()
        request = json.loads(sys.stdin.read() or '{}')
        if command == 'plan':
            return plan(request)
        if command == 'calibrate':
            return calibrate(request)
        if command == 'offsets':
            return emit('result', offsets=ref_pick.read_offsets(HOME / 'grasp-offsets.json'), reference=ref_pick.REFERENCE_VALUES)
        if command == 'offsets-save':
            return emit('result', offsets=ref_pick.write_offsets(HOME / 'grasp-offsets.json', request.get('offsets') or {}), reference=ref_pick.REFERENCE_VALUES)
        if command == 'recheck':
            return emit('result', **recheck(request))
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
