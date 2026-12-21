"""Two-model scene: halogen bulbs (YOLO detect) and the empty holes of the egg tray (YOLO segment), put together into "what to pick" and "where to place".

Nothing here moves a robot. Every detection carries `valid` and, when it is not, the `reason`; the planner and the live view use the same answer."""
from __future__ import annotations

import os
from pathlib import Path

import numpy as np

import vision

HOLE_CONF = 0.5
# Shipped with a station build when the owner puts it there before packaging (never committed to git: the licence is the owner's to grant).
BUNDLED_HOLES = Path(__file__).with_name('weights') / 'emptyholes.pt'
ROBOT_BASE_RADIUS_M = 0.10   # inside this radius of the robot's base lies the robot itself (base and shoulder), not the table


def hole_weights_path() -> str:
    explicit = os.environ.get('VISTA_YOLO_HOLE_WEIGHTS', '')
    if explicit:
        return explicit
    if BUNDLED_HOLES.is_file():     # the model of this build; the older file under VLA home stays untouched, so installing the previous package restores it
        return str(BUNDLED_HOLES)
    return str(Path(os.environ.get('VISTA_VLA_HOME') or Path.home() / '.local/share/vista-vla') / 'yolo' / 'emptyholes.pt')


def holes_available() -> bool:
    return os.path.isfile(hole_weights_path())


def inner_point(polygon, size) -> tuple[list[float], float]:
    """The point of the mask farthest from its edge: where a bulb is dropped so that it cannot touch the rim. Returns (pixel, radius in pixels)."""
    import cv2
    pad = 2    # a border of zeros: a mask that touches the image edge must still measure its distance to that edge
    mask = np.zeros((size[0] + 2 * pad, size[1] + 2 * pad), np.uint8)
    cv2.fillPoly(mask, [np.round(np.asarray(polygon, dtype=float) + pad).astype(np.int32)], 255)
    distance = cv2.distanceTransform(mask, cv2.DIST_L2, 5)
    y, x = np.unravel_index(int(distance.argmax()), distance.shape)
    x, y = x - pad, y - pad
    return [float(x), float(y)], float(distance.max())


def detect_holes(rgb: np.ndarray) -> list[dict]:
    model = vision.load_yolo(hole_weights_path())
    if model.task != 'segment':
        raise ValueError(f'Model ô trống phải là segmentation, file này là "{model.task}".')
    result = model(rgb[..., ::-1], verbose=False, conf=HOLE_CONF, imgsz=1024)[0]
    height, width = rgb.shape[:2]
    masks = result.masks.xy if result.masks is not None else None
    found = []
    for index, box in enumerate(result.boxes or []):
        x0, y0, x1, y1 = (float(v) for v in box.xyxy[0])
        polygon = [[float(x), float(y)] for x, y in masks[index]] if masks is not None and index < len(masks) and len(masks[index]) >= 3 else [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
        slot, radius = inner_point(polygon, (height, width))
        found.append({'label': str(result.names[int(box.cls)]), 'color': None, 'kind': 'hole', 'bbox': [x0, y0, x1, y1], 'center': [(x0 + x1) / 2, (y0 + y1) / 2],
                      'confidence': round(float(box.conf), 3), 'detector': 'yolo-seg', 'polygon': polygon, 'slot': slot, 'slotRadiusPx': round(radius, 1)})
    return found


def _inside(polygon, pixel, margin=0.0) -> bool:
    import cv2
    return cv2.pointPolygonTest(np.asarray(polygon, dtype=np.float32), (float(pixel[0]), float(pixel[1])), True) >= -margin


def validate(items: list[dict], shape, calibration: dict | None = None) -> list[dict]:
    """Mark each detection valid or not, with the reason: it must lie on the calibrated table and not on the robot's own base."""
    height, width = shape[:2]
    usable = bool(calibration and calibration.get('matrix') is not None and calibration.get('imageSize') == [width, height])
    for d in items:
        d['valid'], d['reason'] = True, None
        if usable:
            if not vision.inside_calibrated_area(calibration['points'], d['center']):
                d['valid'], d['reason'] = False, 'ngoài vùng đã calibration'
            else:
                x, y = vision.project(calibration['matrix'], d['center'])[0]
                if float(np.hypot(x, y)) < ROBOT_BASE_RADIUS_M:
                    d['valid'], d['reason'] = False, 'nằm trên thân robot'
    return items


def analyse(rgb: np.ndarray, calibration: dict | None = None) -> list[dict]:
    """Bulbs and holes, each marked valid or not (with the reason), and the one to PICK and the one to PLACE marked with `role`."""
    bulbs = [d for d in vision.detect(rgb, 'yolo') if str(d['label']).lower() == 'halogen']
    holes = detect_holes(rgb) if holes_available() else []
    validate(bulbs + holes, rgb.shape, calibration)
    for bulb in bulbs:
        bulb['rim'] = vision.fit_rim(rgb, bulb['bbox'])
    # one thing cannot be both: a bulb inside an "empty" hole means one of the two detections is wrong; the more certain one stands
    for bulb in bulbs:
        for hole in holes:
            if _inside(hole['polygon'], bulb['center']):
                loser = hole if bulb['confidence'] >= hole['confidence'] else bulb
                if loser['valid']:
                    loser['valid'], loser['reason'] = False, 'lỗ đã có vật' if loser is hole else 'nằm trong lỗ đang báo trống'
    if holes:
        # a bulb among the cups of the tray has already been placed
        import cv2
        cloud = np.concatenate([np.asarray(h['polygon'], dtype=np.float32) for h in holes])
        hull = cv2.convexHull(cloud)
        reach = float(np.mean([h['slotRadiusPx'] for h in holes])) * 2
        for bulb in bulbs:
            if bulb['valid'] and cv2.pointPolygonTest(hull, tuple(float(v) for v in bulb['center']), True) >= -reach:
                bulb['valid'], bulb['reason'] = False, 'đã nằm trong khay'
    picks = vision.reading_order([b for b in bulbs if b['valid']])
    places = vision.reading_order([h for h in holes if h['valid']])
    if picks:
        picks[0]['role'] = 'pick'
    if places:
        places[0]['role'] = 'place'
    return bulbs + holes


def verify(rgb: np.ndarray, place: dict, calibration: dict | None = None) -> dict:
    """Did the bulb end up in the hole it was meant for? Evidence from a fresh frame, never from the end of the motion alone."""
    seen = analyse(rgb, calibration)
    bulbs = [d for d in seen if d['kind'] == 'block']
    polygon = place.get('polygon')
    remaining = [b for b in bulbs if b.get('valid')]
    if not polygon:
        return {'placed': None, 'evidence': 'Điểm đặt là điểm T thủ công: không có mặt nạ ô để đối chiếu.', 'remaining': len(remaining)}
    inside = [b for b in bulbs if _inside(polygon, b['center'], margin=6.0)]
    still_empty = [h for h in seen if h['kind'] == 'hole' and _inside(polygon, h['center'], margin=0.0) and h['confidence'] >= HOLE_CONF]
    if inside:
        return {'placed': True, 'evidence': f'Thấy bóng halogen trong ô đã chọn ({round(inside[0]["confidence"] * 100)}%).', 'remaining': len(remaining)}
    if still_empty:
        return {'placed': False, 'evidence': 'Ô đã chọn vẫn báo trống.', 'remaining': len(remaining)}
    return {'placed': None, 'evidence': 'Không thấy bóng trong ô đã chọn, nhưng ô cũng không còn báo trống: chưa xác nhận được.', 'remaining': len(remaining)}
