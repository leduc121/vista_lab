"""The PICK of the reference station (MinhDuc123234/web-UI-lerobot, station/camera_target_preview.py), for the halogen bulb. Written from that method, not copied: the repository
carries no licence. Nothing of the old VISTA pick (bbox width -> grip_tool, solve_topdown, fold path) is used here, and nothing here is used by the place that follows it.

  target     the centre of the YOLO box -> table xy by the homography of the calibration touches. The homography here is fitted to the TIP OF THE FIXED JAW (the reference's TCP:
             FIXED_JAW_TIP_IN_TOOL_M in gripper_frame_link), from the joints stored with each touch; the table height is the median tip height of the touches.
  offsets    grasp-offsets.json (see read_offsets): the reference's own structure; image-space right/up millimetres and a base-frame x/y correction measured on THIS robot, a set per
             direction (object -> destination); absent file = all zero. Nothing is built in.
  sequence   wrist_prepare, open, lift, align, across (jaw axis blends to vertical), shift, open wide, descend (jaw axis vertical, tilt <= 25 deg), close, lift with the object
             (held 2 s), back down to the carry height. Cartesian legs are cut every 12 mm and solved by least squares, seeded by the previous waypoint, with the wrist roll held at the
             roll of the calibration touches.
Joint values are LeRobot's centred degrees, so a raw count is COUNT_DEG degrees here; the gripper is a percent of its calibrated range (motion.gripper_settings).
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
from scipy.optimize import least_squares

import limits
import load
import motion

FIXED_JAW_TIP_IN_TOOL_M = np.array([0.0010, 0.0000, 0.0063])
COUNT_DEG = 360.0 / 4095
STEP_M = 0.012
POSITION_TOL_M = 0.003
AXIS_WEIGHT = 40.0
REGULARISE = 0.002 / COUNT_DEG
LOWER_TILT_MAX_DEG = 25.0
HOLD_SECONDS = 2.0
DOWN = np.array([0.0, 0.0, -1.0])
SPEED_DEG_S = 20.0


def tip(q) -> np.ndarray:
    frame = motion.fk(q)
    return np.asarray(frame.position, float) + np.asarray(frame.rotation, float) @ FIXED_JAW_TIP_IN_TOOL_M


def axis(q) -> np.ndarray:
    return np.asarray(motion.fk(q).rotation, float)[:, motion.TOOL_AXIS]


def tilt_deg(q) -> float:
    return math.degrees(math.acos(float(np.clip(-axis(q)[2], -1.0, 1.0))))


# ---- calibration: the touches, as the reference reads them ------------------------------------------------------------------------------------------------------------
def calibration_of(points) -> dict:
    """pixel -> table xy of the fixed-jaw tip, from the saved touches (4 calibration points; a check point, flagged `check`, is held out). Needs the joints stored with each touch."""
    import cv2
    touches = [p for p in points or [] if isinstance(p.get('joints'), list) and len(p['joints']) >= 5 and isinstance(p.get('pixel'), list)]
    fit = [p for p in touches if not p.get('check')]
    if len(fit) < 4:
        raise motion.PlanRefused('CALIBRATION_REFUSED', 'Calibration thiếu 4 điểm chạm có tư thế robot: calibration lại.')
    tips = [tip(p['joints'][:5]) for p in touches]
    fit_tips = [tip(p['joints'][:5]) for p in fit]
    matrix, _ = cv2.findHomography(np.array([p['pixel'] for p in fit], np.float64), np.array([t[:2] for t in fit_tips], np.float64), 0)
    if matrix is None or not np.isfinite(matrix).all():
        raise motion.PlanRefused('CALIBRATION_REFUSED', 'Các điểm calibration không dựng được phép biến đổi ảnh → bàn.')
    validation = None
    held = [(p, t) for p, t in zip(touches, tips) if p.get('check')]
    if held:
        predicted = project(matrix, held[0][0]['pixel'])
        validation = float(np.linalg.norm(predicted - held[0][1][:2]) * 1000)
    polygon = cv2.convexHull(np.array([p['pixel'] for p in fit], np.float32))
    return {'matrix': matrix, 'tableZ': float(np.median([t[2] for t in tips])), 'polygon': polygon, 'validationMm': validation, 'zSpreadMm': float((max(t[2] for t in tips) - min(t[2] for t in tips)) * 1000)}


def project(matrix, pixel) -> np.ndarray:
    v = np.asarray(matrix, float) @ np.array([pixel[0], pixel[1], 1.0])
    if not np.isfinite(v).all() or abs(v[2]) < 1e-8:
        raise motion.PlanRefused('BAD_PIXEL', 'Điểm ảnh không đổi được sang tọa độ robot.')
    return v[:2] / v[2]


def unproject(matrix, xy) -> np.ndarray:
    v = np.linalg.solve(np.asarray(matrix, float), np.array([xy[0], xy[1], 1.0]))
    return v[:2] / v[2]


def inside(polygon, pixel) -> bool:
    import cv2
    return cv2.pointPolygonTest(polygon, (float(pixel[0]), float(pixel[1])), False) >= 0


# ---- grasp-offsets.json -----------------------------------------------------------------------------------------------------------------------------------------------------
# Same structure and meaning as the reference's config/grasp_offsets.json (millimetres): "gap" holds the general set, used when the object and its destination are on the same half of
# the image or there is no destination; "phai_sang_trai" (object on the right half, destination on the left) and "trai_sang_phai" hold their OWN absolute sets, which replace the general
# one (they are never added to it). phai_anh_mm / len_anh_mm: right / up as seen in the Head camera image. hieu_chinh_robot_x_mm / _y_mm: correction in the robot's table frame.
# cao_tcp_so_voi_ban_mm: height of the jaw tip above the table, shared by every set. THIS robot's values; nothing is built in, a missing file is all zero.
SET_KEYS = ('phai_anh_mm', 'len_anh_mm', 'hieu_chinh_robot_x_mm', 'hieu_chinh_robot_y_mm')
GROUPS = ('phai_sang_trai', 'trai_sang_phai')
# Heights above the table (mm), shared by every set and all optional: a missing one means the reference's own formula for it, computed from THIS arm's rest pose and table (not a number of another robot).
# cao_di_chuyen: the sideways travel; cao_tiep_can: hover over the object before the descent; cao_tcp_so_voi_ban: the jaw tip at the grasp; cao_nang_vat: after closing; cao_tcp_khi_tha_so_voi_ban: at the drop.
HEIGHT_KEYS = ('cao_di_chuyen_mm', 'cao_tiep_can_mm', 'cao_tcp_so_voi_ban_mm', 'cao_nang_vat_mm', 'cao_tcp_khi_tha_so_voi_ban_mm')
HEIGHT_SETTING = {'cao_di_chuyen_mm': 'travelHeight', 'cao_tiep_can_mm': 'hoverHeight', 'cao_tcp_so_voi_ban_mm': 'graspHeight', 'cao_nang_vat_mm': 'liftHeight', 'cao_tcp_khi_tha_so_voi_ban_mm': 'placeHeight'}
MAX_HEIGHT_MM = 500.0
TILT_KEY = 'nghieng_ngam_do'           # optional: the jaw tilt (deg from vertical) of the pick; empty = the least-loaded posture the reference allows (see choose_tilt)
TILT_CANDIDATES = (0.0, 5.0, 10.0, 15.0, 20.0, LOWER_TILT_MAX_DEG)      # up to the reference's own limit for the jaws when it lowers
# The reference robot's own numbers, shown beside this robot's in the Preview for comparison only. They are never applied.
REFERENCE_VALUES = {'gap': {'phai_anh_mm': 30.0, 'len_anh_mm': 55.2, 'hieu_chinh_robot_x_mm': -24.4, 'hieu_chinh_robot_y_mm': 4.3, 'cao_tcp_so_voi_ban_mm': 50.0},
                    'phai_sang_trai': {'phai_anh_mm': 17.0, 'len_anh_mm': 45.2, 'hieu_chinh_robot_x_mm': -24.4, 'hieu_chinh_robot_y_mm': 4.3},
                    'trai_sang_phai': {'phai_anh_mm': 30.0, 'len_anh_mm': 50.2, 'hieu_chinh_robot_x_mm': -24.4, 'hieu_chinh_robot_y_mm': 4.3}}


def _number(value, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise motion.PlanRefused('BAD_OFFSETS', f'grasp-offsets.json: {name} phải là số hữu hạn.')
    return float(value)


def _height(value, name):
    if value is None or value == '':
        return None
    number = _number(value, name)
    if not 0.0 <= number <= MAX_HEIGHT_MM:
        raise motion.PlanRefused('BAD_HEIGHTS', f'grasp-offsets.json: {name} phải nằm trong 0–{MAX_HEIGHT_MM:g} mm so với mặt bàn.')
    return number


def _tilt(value):
    if value is None or value == '':
        return None
    number = _number(value, f'gap.{TILT_KEY}')
    if not 0.0 <= number <= LOWER_TILT_MAX_DEG:
        raise motion.PlanRefused('BAD_OFFSETS', f'grasp-offsets.json: {TILT_KEY} phải nằm trong 0–{LOWER_TILT_MAX_DEG:g}° (giới hạn nghiêng khi hạ của repo tham chiếu).')
    return number


def read_offsets(path) -> dict:
    """The file as stored, validated: {'gap': {5 keys}, 'phai_sang_trai': {4 keys}, 'trai_sang_phai': {4 keys}}. A missing file is all zero; a direction group present but incomplete is refused."""
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except OSError:
        data = {}
    except ValueError:
        raise motion.PlanRefused('BAD_OFFSETS', 'grasp-offsets.json không phải JSON hợp lệ.') from None
    gap = data.get('gap') or {}
    out = {'gap': {k: _number(gap.get(k, 0.0), f'gap.{k}') for k in SET_KEYS}}
    for key in HEIGHT_KEYS:
        out['gap'][key] = _height(gap.get(key), f'gap.{key}')
    out['gap'][TILT_KEY] = _tilt(gap.get(TILT_KEY))
    for group in GROUPS:
        if data.get(group) is None:
            out[group] = None
            continue
        inner = (data[group] or {}).get('gap') or {}
        missing = [k for k in SET_KEYS if k not in inner]
        if missing:
            raise motion.PlanRefused('BAD_OFFSETS', f'grasp-offsets.json: {group}.gap thiếu {", ".join(missing)} (bộ theo hướng là giá trị tuyệt đối, không cộng với bộ chung).')
        out[group] = {k: _number(inner[k], f'{group}.gap.{k}') for k in SET_KEYS}
    return out


def write_offsets(path, data) -> dict:
    """Validate and save what the Preview's editor sends. Applies from the next plan; nothing is cached."""
    clean = {'gap': {k: _number(data.get('gap', {}).get(k, 0.0), f'gap.{k}') for k in SET_KEYS}}
    for key in HEIGHT_KEYS:
        value = _height((data.get('gap') or {}).get(key), f'gap.{key}')
        if value is not None:
            clean['gap'][key] = value
    tilt = _tilt((data.get('gap') or {}).get(TILT_KEY))
    if tilt is not None:
        clean['gap'][TILT_KEY] = tilt
    for group in GROUPS:
        if data.get(group):
            inner = data[group].get('gap') or data[group]
            clean[group] = {'gap': {k: _number(inner.get(k, 0.0), f'{group}.{k}') for k in SET_KEYS}}
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(clean, indent=2, ensure_ascii=False), encoding='utf-8')
    temporary.replace(path)
    return read_offsets(path)


def choose_offsets(stored, direction) -> dict:
    """The one set that applies: the direction's own when there is one and the object and its destination are on opposite halves, else the general set. Never a sum."""
    group = stored.get(direction) if direction else None
    chosen = group or stored['gap']
    return {**{k: chosen[k] for k in SET_KEYS}, **{k: stored['gap'][k] for k in HEIGHT_KEYS}, TILT_KEY: stored['gap'][TILT_KEY], 'set': direction if group else 'gap'}


def direction_of(pick_pixel, drop_pixel, width) -> str | None:
    if drop_pixel is None:
        return None
    if pick_pixel[0] >= width / 2 and drop_pixel[0] < width / 2:
        return 'phai_sang_trai'
    if pick_pixel[0] < width / 2 and drop_pixel[0] >= width / 2:
        return 'trai_sang_phai'
    return None


def target(cal, pixel, offsets) -> dict:
    """Table xy of the grasp: the box centre, plus the offsets in the table plane along the image's own left and up directions."""
    selected = project(cal['matrix'], pixel)
    left = project(cal['matrix'], [pixel[0] - 1.0, pixel[1]]) - selected
    up = project(cal['matrix'], [pixel[0], pixel[1] - 1.0]) - selected
    if np.linalg.norm(left) < 1e-9 or np.linalg.norm(up) < 1e-9:
        raise motion.PlanRefused('BAD_PIXEL', 'Không quy đổi được hướng trái/trên của camera.')
    xy = (selected + np.array([offsets['hieu_chinh_robot_x_mm'], offsets['hieu_chinh_robot_y_mm']]) / 1000.0
          - left * (offsets['phai_anh_mm'] / (1000.0 * np.linalg.norm(left))) + up * (offsets['len_anh_mm'] / (1000.0 * np.linalg.norm(up))))
    shifted = unproject(cal['matrix'], xy)
    if not inside(cal['polygon'], shifted):
        raise motion.PlanRefused('OUTSIDE_CALIBRATION', 'Điểm gắp sau khi áp offset nằm ngoài vùng đã calibration.')
    return {'selected': selected, 'xy': xy, 'pixel': shifted}


# ---- rim grasp: the jaws come down on both sides of the bulb's rim instead of the fixed jaw aiming at the middle of the box -----------------------------------------------
RIM_DIAMETER_TOL = 0.25       # the measured outline may differ this much from the ruler: the rim stands above the table the homography maps, so it looks a little larger


def rim_diameter_mm(matrix, rim) -> float:
    """The long axis of the rim's ellipse mapped to the table."""
    a = math.radians(rim['angle'])
    half = np.array([math.cos(a), math.sin(a)]) * rim['axes'][0] / 2
    centre = np.array(rim['center'], float)
    return float(np.linalg.norm(project(matrix, centre + half) - project(matrix, centre - half)) * 1000)


def jaw_direction(xy, z, roll) -> np.ndarray:
    """Unit vector in the table plane from the moving jaw towards the fixed jaw (+x of the tool frame) with the jaws down over `xy` at the calibration's wrist roll."""
    pan = math.degrees(math.atan2(xy[1], xy[0]))
    seeds = [np.array([pan, 0.0, 17.0, 69.0, roll]), np.array([-pan, 0.0, 17.0, 69.0, roll]), np.array([-pan, 30.0, -10.0, 60.0, roll])]
    q, miss = min((_solve(np.array([xy[0], xy[1], z]), seed, roll, DOWN) for seed in seeds), key=lambda r: r[1])
    if miss > POSITION_TOL_M:
        raise motion.PlanRefused('IK_FAILED', 'Ngàm không với tới điểm gắp trên vành từ trên xuống. Robot chưa chạy.')
    x = np.asarray(motion.fk(q).rotation, float)[:2, 0]
    return x / np.linalg.norm(x)


# ---- IK and the sequence ------------------------------------------------------------------------------------------------------------------------------------------------------
def _solve(goal, previous, roll, want):
    lo, hi = motion.LIMITS_DEG[:, 0], motion.LIMITS_DEG[:, 1]
    free = [i for i in range(5) if not (roll is not None and i == 4)]
    base = np.array(previous, float)
    if roll is not None:
        base[4] = roll

    def full(values):
        q = base.copy()
        q[free] = values
        return q

    def residual(values):
        q = full(values)
        parts = [(tip(q) - goal) * 1000.0]
        if want is not None:
            parts.append((axis(q) - want) * AXIS_WEIGHT)
        parts.append((q - previous) * REGULARISE)
        return np.concatenate(parts)

    solved = least_squares(residual, np.clip(base[free], lo[free] + 1e-3, hi[free] - 1e-3), bounds=(lo[free], hi[free]), max_nfev=300)
    q = full(solved.x)
    return q, float(np.linalg.norm(tip(q) - goal))


def _leg(plan, state, end, phase, *, hold_roll=True, mode='free'):
    """Straight Cartesian leg of the jaw tip from where it is to `end`, every STEP_M. mode: 'free' (position only), 'down', or 'blend' (the jaw axis turns to vertical along the leg)."""
    start, count, first = state['tip'].copy(), None, axis(plan.q)
    count = max(1, math.ceil(float(np.linalg.norm(end - start)) / STEP_M))
    for i in range(1, count + 1):
        goal = start + (end - start) * i / count
        want = None
        if mode == 'down':
            want = state.get('down', DOWN)
        elif mode == 'blend':
            want = (1 - i / count) * first + (i / count) * state.get('down', DOWN)
            want = want / np.linalg.norm(want)
        q, miss = _solve(goal, plan.q, state['roll'] if hold_roll else None, want)
        if miss > POSITION_TOL_M:
            raise motion.PlanRefused('IK_FAILED', f'Không tìm được IK cho chặng {phase} (lệch {miss * 1000:.1f} mm tại {np.round(goal * 1000).tolist()} mm, cách trục robot {float(np.hypot(goal[0], goal[1])) * 1000:.0f} mm'
                                 + (f', cao {(goal[2] - state["tableZ"]) * 1000:.0f} mm so với bàn' if 'tableZ' in state else '') + '): ngàm hướng xuống không với tới độ cao này ở vị trí vật. Hạ độ cao của chặng này trong cấu hình, hoặc đặt vật gần robot hơn. Robot chưa chạy.')
        if phase == 'descend' and tilt_deg(q) > LOWER_TILT_MAX_DEG:
            raise motion.PlanRefused('JAW_NOT_VERTICAL', f'Không đạt tư thế ngàm hướng xuống khi hạ (nghiêng {tilt_deg(q):.1f}°, tối đa {LOWER_TILT_MAX_DEG:g}°): robot chưa chạy.')
        plan.move(q, None, phase, speed=SPEED_DEG_S)
    state['tip'] = end.copy()


CEILING_STEP_M = 0.02


def descent_tilts(xy, z_from, z_to, seeds, roll):
    """{jaw tilt: smallest distance (deg) any joint keeps from its limit} for the tilts (of TILT_CANDIDATES) with which the jaw tip can go straight down from z_from to z_to over xy.
    Each step of the line must be reached, keep the jaws within LOWER_TILT_MAX_DEG of vertical (exactly what the 'descend' leg demands of the plan) and is solved from the step before it,
    so the answer is the continuous path the plan will really follow. The margin counts the whole line, its first point (where the arm arrives from the travel leg) included."""
    lo, hi = motion.LIMITS_DEG[:, 0], motion.LIMITS_DEG[:, 1]
    ok = {}
    for tilt in TILT_CANDIDATES:
        want, q, good, margin = _down(tilt, xy), None, True, 1e9
        count = max(1, math.ceil(abs(z_from - z_to) / STEP_M))
        for i in range(count + 1):
            z = z_from + (z_to - z_from) * i / count
            if q is None:
                solved = [_solve(np.array([xy[0], xy[1], z]), seed, roll, want) for seed in seeds]
                q, miss = min(solved, key=lambda r: r[1])
            else:
                q, miss = _solve(np.array([xy[0], xy[1], z]), q, roll, want)
            if miss > POSITION_TOL_M or tilt_deg(q) > LOWER_TILT_MAX_DEG:
                good = False
                break
            margin = min(margin, float(np.min(np.minimum(q - lo, hi - q)[:4])))
        if good:
            ok[tilt] = round(margin, 1)
    return ok


def travel_ceiling(floor_z, cap_z, grasp_z, positions, xy, seeds, roll):
    """The travel height when none is configured. The reference's own travel height is the FLOOR (it assumes an open table); a pick over a stand needs the jaws clear of it, so the
    arm travels as high as it can still reach, up to the reference's own carry clearance (grasp height + 0.20 m, its retreat leg). Highest first. The jaws stay as near vertical as the descent allows (a bigger joint margin is never bought by leaning them back: a lower travel height is taken instead). A height counts when the arm can be
    there at each place it has to be (where it starts, above the object), then go straight down over the object to the grasp height with every joint at least limits.COMPENSATION_DEG
    (what the runner may add to make up for sag) away from its limit: a height reached only with a joint pinned on its limit is not reliable. Returns (height, {tilt: joint margin})."""
    z = floor_z + math.floor((cap_z - floor_z) / CEILING_STEP_M + 1e-9) * CEILING_STEP_M
    best = None                       # (tilt, -height, height, tilts): the jaws as near vertical as any height allows; among equal tilts the highest height
    while z > floor_z + 1e-9:
        if all(min(_solve(np.array([x, y, z]), seed, roll, None)[1] for seed in seeds) <= POSITION_TOL_M for (x, y) in positions):       # with the jaws already turned to the calibration's roll, as 'a
            tilts = descent_tilts(xy, z, grasp_z, seeds, roll)
            enough = sorted(t for t, margin in (tilts or {}).items() if margin >= limits.COMPENSATION_DEG)
            if enough and (best is None or (enough[0], -z) < best[:2]):
                best = (enough[0], -z, z, tilts)
                if enough[0] == TILT_CANDIDATES[0]:      # vertical jaws at the highest height that allows them: nothing can beat it
                    break
        z -= CEILING_STEP_M
    return (best[2], best[3]) if best else (floor_z, None)


def _down(tilt_deg_value, xy):
    """The jaw axis for a pick tilted `tilt_deg_value` from vertical, the jaws pointing a little outward so the wrist sits nearer the base."""
    azimuth = math.atan2(xy[1], xy[0])
    t = math.radians(tilt_deg_value)
    return np.array([math.sin(t) * math.cos(azimuth), math.sin(t) * math.sin(azimuth), -math.cos(t)])


def choose_tilt(xy, heights, seeds, roll, table_z, allowed=None):      # allowed: {tilt: smallest joint margin of the descent}, from descent_tilts
    """The jaw tilt of the pick. The reference keeps the jaws within LOWER_TILT_MAX_DEG of vertical when it lowers; inside that allowance the posture that asks least of the shoulder_lift and
    elbow_flex servos (gravity load of the arm's own weight, vla/load.py) is taken, because a vertical jaw at long reach stretches the arm out nearly straight and loads those two most.
    Every candidate must reach the grasp, hover and travel heights; none that does means the plain vertical posture and the planner's own refusal. Returns (tilt, report)."""
    report = []
    for tilt in (TILT_CANDIDATES if allowed is None else sorted(allowed)):
        want, worst, ok = _down(tilt, xy), 0.0, True
        for z in heights:
            best = None
            for seed in seeds:
                q, miss = _solve(np.array([xy[0], xy[1], z]), seed, roll, want)
                if best is None or miss < best[1]:
                    best = (q, miss)
            if best[1] > POSITION_TOL_M:
                ok = False
                break
            worst = max(worst, load.peak(best[0]))
        report.append({'tiltDeg': tilt, 'peakLoadNm': round(worst, 3) if ok else None, 'minMarginDeg': (allowed or {}).get(tilt)})
    reachable = [r for r in report if r['peakLoadNm'] is not None]
    if not reachable:
        return 0.0, report
    if allowed:      # the jaws as near vertical as the descent allows: the first tilt whose descent keeps every joint COMPENSATION_DEG from its limit. A bigger margin is never a reason to lean the jaws back
        enough = [r for r in reachable if r['minMarginDeg'] >= limits.COMPENSATION_DEG] or reachable
        return min(enough, key=lambda r: (r['tiltDeg'], r['peakLoadNm']))['tiltDeg'], report
    return min(reachable, key=lambda r: (r['peakLoadNm'], r['tiltDeg']))['tiltDeg'], report


def run(plan, spec, settings, roll):
    """Append the pick to `plan` (a motion._Builder standing at the arm's start pose). spec: {'xy', 'selected', 'tableZ'}; settings: gripperOpen/Wide/Closed (percent), graspHeight (m above the
    table). Returns (grasp, over): the gripper-frame positions at the grasp and above it, for the place that follows."""
    if roll is None:
        raise motion.PlanRefused('NO_ROLL', 'Calibration không lưu hướng xoay ngàm: calibration lại.')
    lo, hi = motion.LIMITS_DEG[:, 0], motion.LIMITS_DEG[:, 1]
    if not lo[4] <= roll <= hi[4]:
        raise motion.PlanRefused('ROLL_OUT_OF_RANGE', f'Hướng ngàm của calibration ({roll:.1f}°) nằm ngoài dải wrist roll của servo hiện tại [{lo[4]:.1f}, {hi[4]:.1f}]°.')
    table_z, xy, selected = float(spec['tableZ']), np.asarray(spec['xy'], float), np.asarray(spec['selected'], float)
    rest_z = float(tip(plan.points[0]['joints'])[2])                           # the arm's own rest pose, where the plan started
    prepared = plan.q.copy()
    prepared[3] = max(lo[3] + 5 * COUNT_DEG, plan.q[3] - 60 * COUNT_DEG)
    if plan.q[3] - prepared[3] < 20 * COUNT_DEG:
        raise motion.PlanRefused('WRIST_NO_TRAVEL', 'Servo wrist_flex không đủ hành trình để chuẩn bị tư thế.')
    plan.move(prepared, None, 'wrist_prepare', speed=SPEED_DEG_S)
    plan.move(plan.q, settings['gripperOpen'], 'open')
    state = {'tip': tip(plan.q), 'roll': roll, 'tableZ': table_z}
    # the reference measures the travel height from the arm's own rest pose (where it starts), not from wherever the unfold path left it
    start = np.array(plan.points[0]['joints'], float)
    start[3] = max(lo[3] + 5 * COUNT_DEG, start[3] - 60 * COUNT_DEG)
    travel_z = max(float(tip(start)[2]) + 0.03, table_z + 0.08, rest_z + 0.02)          # the reference's formula; the saved travel height replaces it
    grasp_z = table_z + float(settings['graspHeight'])
    travel_source, descendable = 'configured', None
    seeds = [plan.q.copy(), np.array([math.degrees(math.atan2(xy[1], xy[0])), 40.0, -40.0, 80.0, roll]), np.array([math.degrees(math.atan2(xy[1], xy[0])), 30.0, -10.0, 60.0, roll])]
    if settings.get('travelHeight') is not None:
        travel_z = table_z + float(settings['travelHeight'])
    else:
        travel_source = 'default'
        travel_z, descendable = travel_ceiling(travel_z, max(travel_z, grasp_z + 0.20), grasp_z, [(state['tip'][0], state['tip'][1]), (selected[0], selected[1]), (xy[0], xy[1])], xy, seeds, roll)
    hover_z = table_z + float(settings['hoverHeight']) if settings.get('hoverHeight') is not None else travel_z
    if descendable is None and travel_z > grasp_z:
        descendable = descent_tilts(xy, travel_z, grasp_z, seeds, roll) or None
    if hover_z > travel_z + 1e-6 or hover_z < grasp_z + 0.02:
        raise motion.PlanRefused('BAD_HEIGHTS', f'Độ cao tiếp cận ({(hover_z - table_z) * 1000:.0f} mm) phải nằm giữa độ cao gắp + 20 mm ({(grasp_z - table_z) * 1000 + 20:.0f}) và độ cao di chuyển ({(travel_z - table_z) * 1000:.0f} mm).')
    if settings.get('jawTilt') is not None:
        jaw_tilt, posture = float(settings['jawTilt']), [{'tiltDeg': float(settings['jawTilt']), 'peakLoadNm': None}]
    else:
        jaw_tilt, posture = choose_tilt(xy, sorted({grasp_z, hover_z, travel_z}), seeds, roll, table_z, descendable)
    state['down'] = _down(jaw_tilt, xy)
    spec['posture'] = {'jawTiltDeg': jaw_tilt, 'candidates': posture}
    _leg(plan, state, np.array([state['tip'][0], state['tip'][1], travel_z]), 'lift_up', hold_roll=False)
    q, miss = _solve(state['tip'], plan.q, roll, None)                       # turn the jaws to the calibration's roll with the tip where it is
    if miss > POSITION_TOL_M:
        raise motion.PlanRefused('IK_FAILED', 'Không xoay được ngàm theo hướng calibration: robot chưa chạy.')
    plan.move(q, None, 'align', speed=SPEED_DEG_S)
    _leg(plan, state, np.array([selected[0], selected[1], travel_z]), 'move_above', mode='blend')
    _leg(plan, state, np.array([xy[0], xy[1], travel_z]), 'move_above', mode='down')
    plan.move(plan.q, settings['gripperWide'], 'open')
    if hover_z < travel_z - 1e-6:
        _leg(plan, state, np.array([xy[0], xy[1], hover_z]), 'hover', mode='down')
    _leg(plan, state, np.array([xy[0], xy[1], grasp_z]), 'descend', mode='down')
    grasp_q = plan.q.copy()
    plan.move(plan.q, settings['gripperClosed'], 'grasp')
    retreat_z = max(travel_z + 0.04, grasp_z + 0.20)
    carry_z = min(retreat_z, max(travel_z + 0.04, table_z + 0.18))
    if settings.get('liftHeight') is not None:
        retreat_z = carry_z = table_z + float(settings['liftHeight'])
        if retreat_z < grasp_z + 0.03:
            raise motion.PlanRefused('BAD_HEIGHTS', f'Độ cao nâng vật ({(retreat_z - table_z) * 1000:.0f} mm) phải cao hơn độ cao gắp ({(grasp_z - table_z) * 1000:.0f} mm) ít nhất 30 mm.')
    _leg(plan, state, np.array([xy[0], xy[1], retreat_z]), 'lift_object')                 # the reference's retreat legs are position-only: the jaws follow the arm up
    plan.move(plan.q, None, 'hold')
    for _ in range(int(HOLD_SECONDS / motion.DT)):                           # lifted with the object and held, so the camera can see it
        plan.points.append({**plan.points[-1], 't': round(len(plan.points) * motion.DT, 3), 'phase': 'hold'})
    _leg(plan, state, np.array([xy[0], xy[1], carry_z]), 'lift_object')
    plan.roll = roll
    state['heightSource'] = {'travel': travel_source, 'hover': 'configured' if settings.get('hoverHeight') is not None else 'travel'}
    state['heightsMm'] = {'travel': round((travel_z - table_z) * 1000, 1), 'hover': round((hover_z - table_z) * 1000, 1), 'grasp': round((grasp_z - table_z) * 1000, 1), 'lift': round((retreat_z - table_z) * 1000, 1)}
    spec['heightsMm'] = state['heightsMm']
    spec['heightSource'] = state['heightSource']
    return np.asarray(motion.fk(grasp_q).position, float), np.asarray(motion.fk(plan.q).position, float)
