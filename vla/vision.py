"""Object detection on one camera frame, and the camera -> table mapping.

Default detector: HSV colour segmentation (no weights, no licence question) for coloured blocks and trays.
Optional YOLO detector: a .pt file named by VISTA_YOLO_WEIGHTS, or the fixed path <VISTA_VLA_HOME>/yolo/halogen.pt (needs the `ultralytics` package).
A .pt is a pickle and loading one can run code, so before ultralytics touches it `check_checkpoint` reads the pickle WITHOUT executing it and refuses any file that
references anything but the layer classes of a YOLO network (fail closed). Weights are never shipped in the installer: their licence is the owner's to grant.
Camera -> robot: a homography from >= 4 points the operator touched with the gripper on the table. It is only valid while camera and table stay where they were.
"""
from __future__ import annotations

import os
import zipfile
from pathlib import Path

import numpy as np

import colors as palette

MIN_AREA, BLOCK_MAX_AREA, BACKDROP_AREA = 0.0004, 0.03, 0.35     # fractions of the image: smaller blobs are noise, bigger than BLOCK_MAX are containers, bigger than BACKDROP are the scene itself
MAX_BLOCK_ASPECT = 3.5
ACHROMATIC_SOLIDITY = 0.8      # black and white are also what mats, walls and shadows are: a container in them must be a compact solid shape


def detect_colors(rgb: np.ndarray) -> list[dict]:
    """Every colour of the shared table (colors.py) is searched the same way. A region is a PICKABLE object (kind 'block') when it is small, solid and not stretched; a CONTAINER
    when it is large; anything that fills the scene, touches the picture's edge while being achromatic, or is a thin ring of a plain colour is neither. Output is the shared
    detector record: class, colour, bbox, polygon, pixel centre, confidence."""
    import cv2
    hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
    height, width = rgb.shape[:2]
    total = height * width
    plain = palette.achromatic()
    found = []
    for color, ranges in palette.hsv_ranges().items():
        mask = sum(cv2.inRange(hsv, np.array(lo), np.array(hi)) for lo, hi in ranges).clip(0, 255).astype(np.uint8)
        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
        for contour in cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]:
            x, y, w, h = cv2.boundingRect(contour)
            fraction = w * h / total
            if fraction < MIN_AREA or fraction > BACKDROP_AREA:
                continue
            solidity = cv2.contourArea(contour) / max(1.0, cv2.contourArea(cv2.convexHull(contour)))
            edge = x <= 1 or y <= 1 or x + w >= width - 1 or y + h >= height - 1
            kind = 'block' if fraction <= BLOCK_MAX_AREA else 'container'
            if kind == 'block' and (solidity < 0.75 or max(w, h) / max(1, min(w, h)) > MAX_BLOCK_ASPECT):
                continue
            if color in plain and (solidity < ACHROMATIC_SOLIDITY or edge):
                continue
            polygon = cv2.approxPolyDP(contour, 0.01 * cv2.arcLength(contour, True), True).reshape(-1, 2).astype(float).tolist()
            found.append({'label': f'{color} {kind}', 'class': kind, 'color': color, 'kind': kind, 'bbox': [x, y, x + w, y + h], 'polygon': polygon,
                          'center': [x + w / 2, y + h / 2], 'pixel': [x + w / 2, y + h / 2], 'confidence': round(float(solidity), 3), 'detector': 'color', 'role': None})
    return sorted(found, key=lambda d: (d['bbox'][1], d['bbox'][0]))


def annotate(detections: list[dict], matrix=None, *, pick: dict | None = None, place: dict | None = None) -> list[dict]:
    """Make every detector's output the same record: `pixel`, `robot` (table x, y in metres, when the camera is calibrated) and `role` ('pick' / 'place' / None)."""
    for d in detections:
        d.setdefault('class', d.get('kind') or d.get('label'))
        d['pixel'] = list(d.get('pixel') or d['center'])
        if matrix is not None:
            d['robot'] = [round(float(v), 4) for v in project(matrix, d['pixel'])[0]]
        d['role'] = 'pick' if d is pick else 'place' if d is place else d.get('role')
    return detections


YOLO_ALLOWED_EXACT = frozenset({
    'collections.OrderedDict', '__builtin__.set', 'builtins.set', 'torch._utils._rebuild_tensor_v2', 'torch._utils._rebuild_parameter', 'torch.Size',
    'torch.FloatStorage', 'torch.HalfStorage', 'torch.LongStorage', 'torch.IntStorage', 'torch.BoolStorage'})
YOLO_ALLOWED_PREFIX = ('torch.nn.modules.', 'ultralytics.nn.modules.', 'ultralytics.nn.tasks.')


class UnsafeCheckpoint(ValueError):
    pass


def check_checkpoint(path: str) -> list[str]:
    """Static check of a PyTorch .pt (a zip holding one pickle). Executes nothing. Returns the globals it references, or raises UnsafeCheckpoint."""
    import pickletools
    try:
        archive = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError) as error:
        raise UnsafeCheckpoint(f'Không đọc được checkpoint YOLO: {error}') from None
    pickles = [n for n in archive.namelist() if n.endswith('.pkl')]
    if len(pickles) != 1 or not pickles[0].endswith('data.pkl'):
        raise UnsafeCheckpoint('Checkpoint YOLO không đúng cấu trúc (cần đúng một data.pkl).')
    seen = []
    try:
        for op, arg, _ in pickletools.genops(archive.read(pickles[0])):
            if op.name == 'GLOBAL':
                name = str(arg).replace(' ', '.')
                seen.append(name)
                if name not in YOLO_ALLOWED_EXACT and not name.startswith(YOLO_ALLOWED_PREFIX):
                    raise UnsafeCheckpoint(f'Checkpoint tham chiếu {name}, không thuộc mạng YOLO; từ chối nạp (có thể chạy mã).')
            elif op.name in ('STACK_GLOBAL', 'INST', 'OBJ', 'EXT1', 'EXT2', 'EXT4'):
                raise UnsafeCheckpoint(f'Checkpoint dùng opcode {op.name}; từ chối nạp.')
    except UnsafeCheckpoint:
        raise
    except Exception as error:
        raise UnsafeCheckpoint(f'Không phân tích được checkpoint YOLO: {type(error).__name__}') from None
    return seen


def yolo_weights_path() -> str:
    explicit = os.environ.get('VISTA_YOLO_WEIGHTS', '')
    if explicit:
        return explicit
    return str(Path(os.environ.get('VISTA_VLA_HOME') or Path.home() / '.local/share/vista-vla') / 'yolo' / 'halogen.pt')


def yolo_available() -> bool:
    return os.path.isfile(yolo_weights_path())


_YOLO: dict = {}   # loaded models by weights file (the bulb model and the empty-hole model): the live view calls them several times a second, so never reload per frame


def load_yolo(weights: str):
    from ultralytics import YOLO
    if weights not in _YOLO:
        check_checkpoint(weights)       # raises before ultralytics ever unpickles it
        _YOLO[weights] = YOLO(weights)
    return _YOLO[weights]


def detect_yolo(rgb: np.ndarray, weights: str) -> list[dict]:
    result = load_yolo(weights)(rgb[..., ::-1], verbose=False, conf=0.5, imgsz=1024)[0]
    found = []
    for box in result.boxes or []:
        x0, y0, x1, y1 = (float(v) for v in box.xyxy[0])
        label = str(result.names[int(box.cls)])
        words = label.lower().replace('_', ' ').replace('-', ' ').split()
        color = next((c for c in palette.hsv_ranges() if c in words), None)
        kind = 'container' if {'tray', 'box', 'bin', 'hole'} & set(words) else 'block'
        found.append({'label': label, 'color': color, 'kind': kind, 'bbox': [x0, y0, x1, y1], 'center': [(x0 + x1) / 2, (y0 + y1) / 2],
                      'confidence': round(float(box.conf), 3), 'detector': 'yolo'})
    return found


def detect(rgb: np.ndarray, detector: str = 'color') -> list[dict]:
    if detector == 'yolo':
        weights = yolo_weights_path()
        if not os.path.isfile(weights):
            raise ValueError(f'Chưa có weights YOLO: cần file {weights} (hoặc đặt VISTA_YOLO_WEIGHTS).')
        try:
            return detect_yolo(rgb, weights)
        except UnsafeCheckpoint as error:
            raise ValueError(str(error)) from None
    return detect_colors(rgb)


RIM_MIN_COVERAGE = 0.6      # share of the ellipse's circumference that real edge pixels must lie on


def fit_rim(rgb: np.ndarray, bbox) -> dict | None:
    """The outline of a round object (the bulb's rim) as an ellipse inside its detection box, or None when the edges do not show one clearly. An ellipse much smaller than
    the box (the reflector, a highlight), off its centre, too flat or seen only along part of its circumference is not taken: no guess is better than a wrong grasp point."""
    import cv2
    x0, y0, x1, y1 = (float(v) for v in bbox)
    w, h = x1 - x0, y1 - y0
    if min(w, h) < 16:
        return None
    pad = 0.1 * max(w, h)
    left, top = max(0, int(x0 - pad)), max(0, int(y0 - pad))
    roi = rgb[top:min(rgb.shape[0], int(y1 + pad) + 1), left:min(rgb.shape[1], int(x1 + pad) + 1)]
    grey = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4, 4)).apply(cv2.cvtColor(roi, cv2.COLOR_RGB2GRAY))
    edges = cv2.Canny(cv2.GaussianBlur(grey, (5, 5), 0), 40, 120)
    pixels = np.argwhere(edges > 0)[:, ::-1].astype(np.float32)          # (x, y) in the region
    best = None
    for contour in cv2.findContours(edges, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)[0]:
        if len(contour) < 20:
            continue
        (cx, cy), (a, b), angle = cv2.fitEllipse(contour)
        major, minor = max(a, b), min(a, b)
        if not np.isfinite([cx, cy, a, b]).all() or minor < 0.65 * min(w, h) or major > 1.15 * max(w, h) or minor / major < 0.6:
            continue
        if np.hypot(cx + left - (x0 + x1) / 2, cy + top - (y0 + y1) / 2) > 0.15 * max(w, h):
            continue
        # how much of this ellipse do the edges of the whole region really trace (a rim is often broken into several arcs)
        t = np.radians(np.arange(0, 360, 5))
        r = np.radians(angle)
        u, v = a / 2 * np.cos(t), b / 2 * np.sin(t)
        ring = np.c_[cx + u * np.cos(r) - v * np.sin(r), cy + u * np.sin(r) + v * np.cos(r)].astype(np.float32)
        near = np.linalg.norm(pixels[None, :, :] - ring[:, None, :], axis=2).min(axis=1)
        coverage = float(np.mean(near <= max(2.0, 0.03 * major)))
        # among the outlines that are really there, the outer one is the rim
        if coverage >= RIM_MIN_COVERAGE and (best is None or major > best['axes'][0]):
            major_angle = angle if a >= b else angle + 90.0
            best = {'center': [round(cx + left, 1), round(cy + top, 1)], 'axes': [round(float(major), 1), round(float(minor), 1)], 'angle': round(float(major_angle % 180.0), 1),
                    'coverage': round(coverage, 2)}
    return best


def select(detections: list[dict], target: dict) -> tuple[dict | None, str | None]:
    """The one object the task names. More than one match is ambiguous: refuse, do not pick at random."""
    if target.get('shape') == 'halogen':    # only the YOLO class "halogen" is a halogen bulb; a colour blob never is
        bulbs = [d for d in detections if d.get('detector') == 'yolo' and str(d['label']).lower() == 'halogen']
        if not bulbs:
            return None, 'Không thấy bóng halogen trong ảnh (detector YOLO halogen).'
        usable = [d for d in bulbs if d.get('valid', True)]          # a box on the robot, inside an empty hole, already in the tray or off the calibrated table is not a bulb to pick
        if not usable:
            return None, 'Không có bóng halogen hợp lệ để gắp: ' + '; '.join(sorted({d.get('reason') or '?' for d in bulbs})) + '.'
        return reading_order(usable)[0], None    # several bulbs: the first in reading order (top to bottom, left to right), never "the most confident"
    matches = [d for d in detections if d['kind'] == 'block' and (target.get('color') is None or d['color'] == target['color'])]
    if not matches:
        return None, f"Không thấy vật {target.get('color') or ''} trong ảnh.".replace('  ', ' ')
    if len(matches) > 1:
        return None, f'Có {len(matches)} vật khớp yêu cầu; hãy nói rõ màu hoặc bỏ bớt vật.'
    return matches[0], None


def fit_homography(points: list[dict]) -> dict:
    """points: [{'pixel': [u, v], 'xy': [x, y] metres in the robot base frame}]"""
    import cv2
    if len(points) < 4:
        raise ValueError('Cần ít nhất 4 điểm.')
    pixel = np.array([p['pixel'] for p in points], dtype=float)
    xy = np.array([p['xy'] for p in points], dtype=float)
    if not (np.isfinite(pixel).all() and np.isfinite(xy).all()):
        raise ValueError('Điểm calibration không hợp lệ.')
    if np.linalg.matrix_rank(np.c_[pixel, np.ones(len(pixel))]) < 3 or np.linalg.matrix_rank(np.c_[xy, np.ones(len(xy))]) < 3:
        raise ValueError('Các điểm đang gần thẳng hàng; chọn 4 góc của vùng làm việc.')
    matrix, _ = cv2.findHomography(pixel, xy)
    if matrix is None:
        raise ValueError('Không tính được phép biến đổi từ các điểm này.')
    error = np.linalg.norm(project(matrix, pixel) - xy, axis=1)
    rms = float(np.sqrt(np.mean(error ** 2)) * 1000)
    if not (np.isfinite(matrix).all() and np.isfinite(rms)) or abs(np.linalg.det(matrix[:2, :2])) < 1e-12:
        raise ValueError('Phép biến đổi không hợp lệ (suy biến). Ghi lại các điểm.')
    # the error is reported, never used as a cut-off: the Operator reads it and decides
    return {'matrix': matrix.tolist(), 'rmsMm': round(rms, 2), 'points': len(points)}


def project(matrix, pixel) -> np.ndarray:
    pixel = np.atleast_2d(np.asarray(pixel, dtype=float))
    out = np.c_[pixel, np.ones(len(pixel))] @ np.asarray(matrix, dtype=float).T
    return out[:, :2] / out[:, 2:3]


def inside_calibrated_area(calibration_points: list[dict], pixel, margin: float = 0.15) -> bool:
    """A homography extrapolates badly: a target far outside the touched points is not trusted."""
    import cv2
    hull = cv2.convexHull(np.array([p['pixel'] for p in calibration_points], dtype=np.float32))
    size = float(np.sqrt(max(cv2.contourArea(hull), 1.0)))
    return cv2.pointPolygonTest(hull, (float(pixel[0]), float(pixel[1])), True) >= -margin * size


def fit_table_plane(points: list[dict]) -> dict | None:
    """The touched points lie on the table. Fit z = a*x + b*y + c (metres, robot base frame, the SAME FK the planner uses). A tool that touches a level table at
    different reaches does not give one constant z when the model's joint zeros differ from the real arm's: it gives a tilted plane. Returns None if the points
    cannot define a plane (fewer than 3, or in a line)."""
    xyz = np.array([[p['xy'][0], p['xy'][1], p['z']] for p in points], dtype=float)
    if len(xyz) < 3 or not np.isfinite(xyz).all():
        return None
    design = np.c_[xyz[:, 0], xyz[:, 1], np.ones(len(xyz))]
    if np.linalg.matrix_rank(design) < 3:
        return None
    coefficients = np.linalg.lstsq(design, xyz[:, 2], rcond=None)[0]
    residual = xyz[:, 2] - design @ coefficients
    return {'plane': [float(c) for c in coefficients], 'maxResidualMm': round(float(np.abs(residual).max() * 1000), 1),
            'tiltDeg': round(float(np.degrees(np.arctan(np.hypot(coefficients[0], coefficients[1])))), 2)}


def reading_order(items: list[dict]) -> list[dict]:
    """Top to bottom in rows, left to right inside a row (rows are as tall as the median box)."""
    if not items:
        return []
    row = max(float(np.median([d['bbox'][3] - d['bbox'][1] for d in items])), 1.0)
    return sorted(items, key=lambda d: (round(d['center'][1] / row), d['center'][0]))
