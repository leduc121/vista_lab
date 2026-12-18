import base64
import json
import os
import subprocess
import sys
import threading
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'vla'))
import ai_execute   # noqa: E402
import ai_worker    # noqa: E402
import language     # noqa: E402
import motion       # noqa: E402
import limits       # noqa: E402
import scene        # noqa: E402
import vision       # noqa: E402


def agent_dir():
    saved = Path.home() / '.config/vista-lab-station/execution.json'
    value = os.environ.get('VISTA_EDGE_AGENT_DIR') or (json.loads(saved.read_text()).get('agentDir') if saved.is_file() else None)
    return value if value and Path(value, 'vista_edge/guard.py').is_file() else None


class Language(unittest.TestCase):
    def test_supported_prompts(self):
        cases = {'Pick up the red block.': ('pick', 'red', None), 'Move the blue object into the tray.': ('pick_place', 'blue', 'tray'),
                 'Pick up the object and place it on the right.': ('pick_place', None, 'side'), 'Gắp khối đỏ bỏ vào khay': ('pick_place', 'red', 'tray'),
                 'đặt khối vàng vào hộp xanh dương': ('pick_place', 'yellow', 'box'), 'Chuyển vật màu xanh lá sang bên trái': ('pick_place', 'green', 'side')}
        for prompt, (intent, color, destination) in cases.items():
            task = language.parse(prompt)
            self.assertTrue(task['ok'], prompt)
            self.assertEqual((task['intent'], task['object']['color'], task['destination'] and task['destination']['type']), (intent, color, destination), prompt)
            self.assertTrue(language.describe(task))

    def test_refusals_never_guess(self):
        for prompt, code in {'': 'EMPTY', 'throw the block': 'UNSUPPORTED_ACTION', 'do not pick up the red block': 'NEGATION', 'put the red block': 'NO_DESTINATION',
                             'pick up the red and blue blocks': 'MULTI_OBJECT', 'what is the weather': 'NO_INTENT', 'put the red block on the moon': 'UNKNOWN_DESTINATION',
                             'x' * 301: 'TOO_LONG'}.items():
            self.assertEqual(language.parse(prompt).get('code'), code, prompt)


class Vision(unittest.TestCase):
    def setUp(self):
        self.sample = next(s for s in ai_worker.samples()['samples'] if s['id'] == 'table')
        self.rgb = ai_worker.sample_images(self.sample)['top']

    def test_detects_the_drawn_blocks_and_tray(self):
        found = {d['label']: d for d in vision.detect(self.rgb)}
        self.assertEqual(set(found), {'red block', 'green block', 'blue container'})
        np.testing.assert_allclose(found['red block']['center'], [250, 250], atol=3)

    def test_two_matches_are_ambiguous(self):
        chosen, problem = vision.select(vision.detect(self.rgb), {'color': None, 'shape': 'object'})
        self.assertIsNone(chosen)
        self.assertIn('2', problem)

    def test_homography(self):
        points = self.sample['calibration']['points']
        fit = vision.fit_homography(points)
        self.assertLess(fit['rmsMm'], 1)
        np.testing.assert_allclose(vision.project(fit['matrix'], [320, 240])[0], [0.235, 0.0], atol=0.004)
        with self.assertRaises(ValueError):
            vision.fit_homography([{'pixel': [i, i], 'xy': [i / 100, i / 100]} for i in range(4)])
        self.assertFalse(vision.inside_calibrated_area(points, [2000, 2000]))


class Motion(unittest.TestCase):
    def test_ik_reaches_the_target_pointing_down(self):
        for target in ([0.2, 0.0, 0.02], [0.24, 0.1, 0.05], [0.16, -0.1, 0.02]):
            pose = motion.fk(motion.solve_topdown(target))
            self.assertLess(np.linalg.norm(pose.position - target), 0.006)
            self.assertLess(pose.rotation[2, motion.TOOL_AXIS], -0.8)

    def test_unreachable_is_refused(self):
        with self.assertRaises(motion.PlanRefused) as caught:
            motion.solve_topdown([0.9, 0.0, 0.02])
        self.assertEqual(caught.exception.code, 'UNREACHABLE')

    def test_pick_place_is_slow_enough_and_above_the_table(self):
        summary = motion.summary(motion.pick_place([0.22, 0.04], [0.24, -0.1]))
        self.assertLessEqual(summary['maxSpeedDegS'], 30.05)
        self.assertGreaterEqual(summary['minTipZmm'], 5)
        self.assertEqual(summary['phases'][-1], 'return')

    def test_pick_only_sets_the_object_back_before_the_run_ends(self):
        points = motion.pick_place([0.22, 0.04], None)
        self.assertEqual(motion.summary(points)['phases'][-4:], ['lower', 'release', 'retreat', 'return'])
        self.assertGreater(points[-1]['gripper'], 50)

    def test_policy_chunk(self):
        state = [0, 0, 0, 0, 0, 10]
        chunk = [[i * 3.0, 0, 0, 0, 0, -0.4] for i in range(1, 11)]
        points, info = motion.from_actions(chunk, state)
        self.assertLessEqual(motion.summary(points)['maxSpeedDegS'], 30.05)
        self.assertEqual(info['gripperClamped'], 10)
        self.assertGreater(info['timeStretch'], 1)
        for bad, code in (([[200, 0, 0, 0, 0, 0]], 'OUT_OF_RANGE'), ([[0, 0, 0, 0, 0, -20]], 'OUT_OF_RANGE'), ([[float('nan')] * 6], 'NOT_FINITE'), ([[0] * 5], 'BAD_SHAPE')):
            with self.assertRaises(motion.PlanRefused) as caught:
                motion.from_actions(bad, state)
            self.assertEqual(caught.exception.code, code)


class Tasks(unittest.TestCase):
    def test_a_policy_only_takes_its_trained_task(self):
        repo = 'lichtphyz/act_v3_aug_desktop'
        ai_worker.check_task(repo, language.parse('put the block in the bin'))
        for prompt in ('put the red block in the bin', 'pick up the block', 'move the block to the left'):
            with self.assertRaises(ai_worker.Refused):
                ai_worker.check_task(repo, language.parse(prompt))
        with self.assertRaises(ai_worker.Refused):
            ai_worker.check_task('someone/unknown', language.parse('put the block in the bin'))


class CalibrationChecks(unittest.TestCase):
    POSES = [[30, -20, 60, 40, 0], [-30, -20, 60, 40, 0], [30, 5, 35, 45, 0], [-30, 5, 35, 45, 0]]
    CHECK = [0, -10, 48, 42, 0]

    def touch(self, joints, scale=3200.0):
        tip = motion.fk(joints).position
        return {'pixel': [320 - float(tip[1]) * scale, 240 - (float(tip[0]) - 0.19) * scale], 'joints': joints}

    def run_calibrate(self, request):
        import tempfile
        out = []
        saved_emit, saved_path = ai_worker.emit, ai_worker.CALIBRATION
        ai_worker.emit = lambda kind, **kw: out.append((kind, kw))
        with tempfile.TemporaryDirectory() as tmp:
            ai_worker.CALIBRATION = Path(tmp) / 'cal.json'
            try:
                ai_worker.calibrate({'imageSize': [640, 480], **request})
                return out[-1][1]['calibration']
            finally:
                ai_worker.emit, ai_worker.CALIBRATION = saved_emit, saved_path

    def test_independent_check_point_is_measured_and_saved(self):
        result = self.run_calibrate({'points': [self.touch(j) for j in self.POSES], 'check': self.touch(self.CHECK), 'trayPixel': [500, 300]})
        self.assertLess(result['checkMm'], 15)
        self.assertTrue(result['hasTray'])
        self.assertEqual(len(result['points']), 5)

    def test_a_large_error_is_reported_not_used_as_a_cut_off(self):
        bad = self.touch(self.CHECK); bad['pixel'] = [bad['pixel'][0] + 80, bad['pixel'][1] + 80]
        result = self.run_calibrate({'points': [self.touch(j) for j in self.POSES], 'check': bad})
        self.assertGreater(result['checkMm'], 15)          # saved all the same: the Operator reads the number

    def test_every_point_reports_xyz_tilt_and_where_the_others_put_it(self):
        lifted = [list(j) for j in self.POSES]; lifted[2] = [30, -5, 28, 45, 0]       # one point touched at another height
        result = self.run_calibrate({'points': [self.touch(j) for j in lifted], 'check': self.touch(self.CHECK)})
        report = result['report']
        self.assertEqual([r['label'] for r in report], ['1', '2', '3', '4', 'K'])
        for row in report:
            self.assertEqual(len(row['xyzMm']), 3); self.assertIsNotNone(row['errMm']); self.assertGreaterEqual(row['tiltDeg'], 0)
        self.assertGreater(result['zSpreadMm'], 0)        # reported, and the calibration is saved all the same

    def test_four_points_are_enough_to_save(self):
        result = self.run_calibrate({'points': [self.touch(j) for j in self.POSES]})
        self.assertIsNone(result['checkMm']); self.assertEqual(len(result['report']), 4)

    def test_the_table_is_a_plane_fitted_to_the_touches_not_one_height(self):
        pts = [{'xy': [x, y], 'z': -0.1 * x - 0.005} for x, y in ((0.11, 0.05), (0.39, 0.04), (0.11, -0.1), (0.33, -0.18), (0.25, 0.0))]
        fit = vision.fit_table_plane(pts)
        self.assertAlmostEqual(fit['plane'][0], -0.1, places=6); self.assertAlmostEqual(fit['plane'][2], -0.005, places=6)
        self.assertLess(fit['maxResidualMm'], 0.01)
        self.assertIsNone(vision.fit_table_plane(pts[:2]))                                    # two points define no plane
        self.assertIsNone(vision.fit_table_plane([{'xy': [x, 0.0], 'z': 0.0} for x in (0.1, 0.2, 0.3)]))   # three in a line neither

    def test_a_plan_from_a_start_pose_below_the_fitted_plane_climbs_out_and_still_keeps_every_other_point_above_it(self):
        start = [7.34, -87.43, 97.76, 67.6, 107.69]            # the wrist-camera pose of the real arm: elbow beyond the planner range, 9 mm under the plane
        plane = [-0.104, -0.0088, -0.0025]
        points = motion.pick_place([0.33, 0.02], [0.32, -0.09], start_joints=start, start_gripper=1.4, table_plane=plane, graspHeight=0.04, placeHeight=0.065)
        floor = lambda x, y: plane[0] * x + plane[1] * y + plane[2]
        low = [(p['phase'], motion.fk(p['joints']).position) for p in points if p['phase'] not in ('start', 'open', 'lift0', 'return0')]
        self.assertTrue(all(pos[2] >= floor(pos[0], pos[1]) + 0.004 for _, pos in low))
        self.assertEqual(points[0]['joints'], start)                                           # the plan begins exactly where the arm is
        self.assertEqual(points[-1]['joints'], start)                                          # and ends there
        with self.assertRaises(motion.PlanRefused) as refused:                                  # the collision check is still on: grasping 40 mm BELOW the plane is refused
            motion.pick_place([0.33, 0.02], [0.32, -0.09], start_joints=start, table_plane=plane, graspHeight=-0.03, placeHeight=0.065)
        self.assertEqual(refused.exception.code, 'TABLE_COLLISION')

    def test_a_degenerate_transform_is_still_refused(self):
        same = [self.touch(self.POSES[0])] * 4
        with self.assertRaises(ai_worker.Refused):
            self.run_calibrate({'points': same})


class JointRange(unittest.TestCase):
    """One verified joint range for the planner and the runner: this arm's calibration, not the agent's fixed +-90 student-program limits."""
    CAL = {'shoulder_pan': {'range_min': 719, 'range_max': 3488}, 'shoulder_lift': {'range_min': 929, 'range_max': 3366}, 'elbow_flex': {'range_min': 708, 'range_max': 2974},
           'wrist_flex': {'range_min': 801, 'range_max': 3203}, 'wrist_roll': {'range_min': 47, 'range_max': 3913}, 'gripper': {'range_min': 1523, 'range_max': 3035}}

    def files(self, tmp, explicit=None):
        cal = Path(tmp, 'cal.json'); cal.write_text(json.dumps(self.CAL))
        com = Path(tmp, 'com.json'); com.write_text(json.dumps({'calibrationFile': str(cal), **({'jointLimitsDeg': explicit} if explicit else {})}))
        return cal, com

    def test_the_range_is_the_calibrated_span_centred_on_zero(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            cal, com = self.files(tmp)
            span = limits.span_from_calibration(cal)
        self.assertAlmostEqual(span['shoulder_lift'][1], 107.12, places=1); self.assertAlmostEqual(span['elbow_flex'][1], 99.60, places=1)
        self.assertAlmostEqual(span['wrist_roll'][1], 169.93, places=1); self.assertAlmostEqual(span['shoulder_pan'][0], -121.71, places=1)

    def test_the_runner_uses_the_span_and_an_owner_limit_can_only_tighten_it(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            cal, com = self.files(tmp)
            span = limits.span_from_calibration(cal)
            self.assertEqual(limits.operating_limits({'calibrationSpanDeg': span}, com), span)
            cal, com = self.files(tmp, explicit={'shoulder_pan': [-60, 60], 'elbow_flex': [-150, 150]})
            got = limits.operating_limits({'calibrationSpanDeg': span}, com)
        self.assertEqual(got['shoulder_pan'], [-60.0, 60.0])                       # tightened by the owner
        self.assertAlmostEqual(got['elbow_flex'][1], 99.6, places=1)                # never widened beyond what was verified

    def test_the_planner_range_follows_and_keeps_a_margin_from_the_recorded_ends(self):
        import tempfile
        saved = motion.LIMITS_DEG.copy()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cal, com = self.files(tmp)
                motion.set_limits(limits.span_from_commissioning(com))
            self.assertAlmostEqual(motion.LIMITS_DEG[2][1], 99.6 - limits.PLANNER_MARGIN_DEG, places=1)
            self.assertGreater(motion.LIMITS_DEG[1][0], -107.2)
            self.assertLess(motion.LIMITS_DEG[1][0], -90)                           # the old fixed +-90 is gone
            motion.set_limits(None)                                                  # a machine without a commissioned arm keeps the last range, never invents one
        finally:
            motion.LIMITS_DEG = saved

    def test_a_grasp_profile_moves_the_point_in_image_directions_and_nothing_is_built_in(self):
        import tempfile
        matrix = np.array([[0.0005, 0.0, 0.2], [0.0, -0.0005, 0.3], [0.0, 0.0, 1.0]])
        here = ai_worker.vision.project(matrix, [[100.0, 100.0]])[0]
        moved = ai_worker.image_offset(matrix, [100.0, 100.0], [10.0, 20.0])
        self.assertAlmostEqual(float(moved[0] - here[0]), 0.010, places=4); self.assertAlmostEqual(float(moved[1] - here[1]), 0.020, places=4)
        task = {'object': {'color': 'red', 'shape': 'block'}}
        with tempfile.TemporaryDirectory() as folder:
            old = ai_worker.HOME; ai_worker.HOME = Path(folder)
            try:
                self.assertEqual(ai_worker.grasp_profile(task), {})
                (Path(folder) / 'grasp-profiles.json').write_text(json.dumps({'block': {'graspHeight': 0.04}, 'red block': {'graspHeight': 0.03}}))
                self.assertEqual(ai_worker.grasp_profile(task), {'graspHeight': 0.03})
                self.assertEqual(ai_worker.grasp_profile({'object': {'color': 'blue', 'shape': 'block'}}), {'graspHeight': 0.04})
            finally:
                ai_worker.HOME = old

    def test_the_jaws_close_on_the_object_not_the_tool_origin(self):
        grip = [-0.0105, 0.0, 0.0]
        obj, drop = np.array([0.30, 0.03]), np.array([0.29, -0.10])
        points = motion.pick_place(obj, drop, grip_tool=grip, graspHeight=0.04, placeHeight=0.065)
        for phase, want in (('grasp', obj), ('release', drop)):
            point = next(p for p in points if p['phase'] == phase)
            frame = motion.fk(point['joints'])
            closing_point = frame.position[:2] + (frame.rotation @ np.array(grip))[:2]
            self.assertLess(float(np.linalg.norm(closing_point - want)), 0.0015, phase)
        tcp = motion.fk(next(p for p in points if p['phase'] == 'grasp')['joints']).position
        self.assertLess(float(tcp[0]), 0.30 - 0.008)        # the TCP stands short of the object, towards the base

    def test_the_grip_point_comes_from_the_detection_box_and_a_verified_profile_wins(self):
        matrix = np.array([[0.001, 0.0, 0.0], [0.0, 0.001, 0.0], [0.0, 0.0, 1.0]])           # 1 pixel = 1 mm
        bulb = {'bbox': [100, 100, 114, 160]}
        self.assertEqual(ai_worker.grip_tool_mm(bulb, matrix, {}), [-(7.0 + 3.0), 0.0, 0.0])
        self.assertEqual(ai_worker.grip_tool_mm(bulb, matrix, {'gripToolMm': [-12.0, 1.0, 0.0]}), [-12.0, 1.0, 0.0])

    def test_a_plan_leaves_a_folded_start_by_the_found_path_and_comes_home_by_the_same_path_reversed(self):
        start = [-11.82, -101.76, 94.95, 78.68, 84.22]
        q_up = motion.solve_topdown(np.array([0.135, 0.012, 0.081]))
        middle = [-9.0, -98.0, 90.8, 77.0, 80.0]
        fold = {'path': [start, middle, [float(v) for v in q_up]], 'qUp': [float(v) for v in q_up]}
        points = motion.pick_place([0.33, 0.02], [0.32, -0.09], start_joints=start, start_gripper=4.0, table_plane=[-0.104, -0.0088, -0.0025], fold=fold, graspHeight=0.04, placeHeight=0.065)
        joints = [p['joints'] for p in points]
        self.assertEqual(joints[0], start); self.assertEqual(joints[-1], start)
        near = lambda a, b: max(abs(x - y) for x, y in zip(a, b)) < 0.01
        out = next(i for i, j in enumerate(joints) if near(j, middle))
        back = max(i for i, j in enumerate(joints) if near(j, middle))
        self.assertLess(out, 40); self.assertGreater(back, len(joints) - 80)         # through the middle of the fold path on the way out, and again on the way home

    def test_a_trajectory_is_checked_on_all_joints_and_every_problem_is_reported_together(self):
        profile = {'jointLimitsDeg': {j: [-100, 100] for j in ai_execute.ARM}, 'maxSpeedDegS': 60}
        base = {f'{j}.pos': 0.0 for j in ai_execute.ARM} | {'gripper.pos': 10.0}
        actions = [dict(base), dict(base, **{'shoulder_lift.pos': -110.0, 'elbow_flex.pos': 105.0, 'wrist_flex.pos': 99.0, 'gripper.pos': 120.0}), dict(base)]
        with self.assertRaises(ai_execute.Rejected) as raised:
            ai_execute.check(actions, profile, lambda a, b, samples=8: None)
        text = str(raised.exception)
        for part in ('shoulder_lift', 'elbow_flex', 'gripper', 'TOO_FAST' if False else 'nhanh nhất'):
            self.assertIn(part, text)
        self.assertNotIn('wrist_flex: quỹ đạo', text)                               # inside the range: no range problem reported for it
        self.assertGreaterEqual(len(raised.exception.problems), 4)


class TwoModelScene(unittest.TestCase):
    """The bulb model and the empty-hole model together: what is picked, where it is placed, what is ignored, and the evidence afterwards."""
    CAL = {'matrix': [[0, 0.001, 0.1], [-0.001, 0, 0.32], [0, 0, 1]], 'imageSize': [640, 480], 'trayPixel': [500, 290],
           'points': [{'pixel': p} for p in ([100, 100], [540, 100], [540, 400], [100, 400])]}

    @staticmethod
    def bulb(u, v, conf=0.8):
        return {'label': 'halogen', 'color': None, 'kind': 'block', 'bbox': [u - 15, v - 15, u + 15, v + 15], 'center': [u, v], 'confidence': conf, 'detector': 'yolo'}

    @staticmethod
    def hole(u, v, conf=0.7, r=10):
        polygon = [[u - r, v - r], [u + r, v - r], [u + r, v + r], [u - r, v + r]]
        return {'label': 'empty hole', 'color': None, 'kind': 'hole', 'bbox': [u - r, v - r, u + r, v + r], 'center': [u, v], 'confidence': conf, 'detector': 'yolo-seg',
                'polygon': polygon, 'slot': [u, v], 'slotRadiusPx': float(r)}

    def analyse(self, bulbs, holes):
        saved = (scene.vision.detect, scene.detect_holes, scene.holes_available)
        scene.vision.detect, scene.detect_holes, scene.holes_available = (lambda rgb, d: bulbs), (lambda rgb: holes), (lambda: True)
        try:
            return scene.analyse(np.zeros((480, 640, 3), np.uint8), self.CAL)
        finally:
            scene.vision.detect, scene.detect_holes, scene.holes_available = saved

    def test_the_first_bulb_and_the_first_free_hole_in_reading_order_are_chosen_not_the_most_confident(self):
        seen = self.analyse([self.bulb(300, 300, 0.95), self.bulb(200, 150, 0.6)], [self.hole(480, 330), self.hole(470, 250)])
        pick = [d for d in seen if d.get('role') == 'pick'][0]; place = [d for d in seen if d.get('role') == 'place'][0]
        self.assertEqual(pick['center'], [200, 150]); self.assertEqual(place['center'], [470, 250])

    def test_a_detection_on_the_robot_or_off_the_table_is_ignored_with_its_reason(self):
        on_robot = self.bulb(300, 40 + 400 * 0)        # table y of this pixel: 0.1 + 0.001 * 40 = 0.14 m ... inside the calibrated hull edge
        seen = self.analyse([self.bulb(300, 420), self.bulb(30, 30), self.bulb(300, 250)], [])
        by_center = {tuple(d['center']): d for d in seen}
        self.assertFalse(by_center[(30, 30)]['valid']); self.assertIn('calibration', by_center[(30, 30)]['reason'])
        # (300, 250) -> x = 0.35, y = 0.02 : a normal table position
        self.assertTrue(by_center[(300, 250)]['valid'])
        near_base = self.analyse([self.bulb(320, 0)], [])[0]            # x = 0.1, y = 0.0 : on the robot's own footprint (and outside the touched hull)
        self.assertFalse(near_base['valid'])

    def test_a_bulb_inside_an_empty_hole_and_a_bulb_already_in_the_tray_are_not_picked(self):
        seen = self.analyse([self.bulb(480, 330, 0.5)], [self.hole(480, 330, 0.9)])
        self.assertFalse([d for d in seen if d['kind'] == 'block'][0]['valid'])           # the hole is the more certain detection
        seen = self.analyse([self.bulb(470, 270, 0.9)], [self.hole(470, 250, 0.7), self.hole(480, 330, 0.7)])
        self.assertEqual([d['reason'] for d in seen if d['kind'] == 'block'], ['đã nằm trong khay'])
        seen = self.analyse([self.bulb(480, 330, 0.5)], [self.hole(480, 330, 0.3 + 0.1)])
        self.assertFalse([d for d in seen if d['kind'] == 'hole'][0]['valid'])             # now the bulb is the more certain: the hole counts as occupied

    def test_the_plan_places_into_the_chosen_hole_and_never_falls_back_to_the_old_t_point(self):
        task = {'destination': {'type': 'tray', 'color': None, 'side': None}}
        target = self.bulb(200, 150)
        seen = self.analyse([target], [self.hole(480, 330), self.hole(470, 250)])
        xy, place = ai_worker.place_target(task, target, seen, self.CAL)
        self.assertEqual(place['kind'], 'hole'); self.assertEqual(place['pixel'], [470, 250]); self.assertTrue(place['polygon'])
        occupied = [dict(d, valid=False, reason='lỗ đã có vật') if d['kind'] == 'hole' else d for d in seen]
        with self.assertRaises(ai_worker.Refused) as refused:
            ai_worker.place_target(task, target, occupied, self.CAL)          # T is saved in CAL, and still not used
        self.assertEqual(refused.exception.code, 'NO_FREE_HOLE'); self.assertIn('T', str(refused.exception))

    def test_the_result_is_confirmed_only_by_a_bulb_seen_in_the_chosen_hole(self):
        place = {'polygon': self.hole(470, 250)['polygon']}
        saved = (scene.vision.detect, scene.detect_holes, scene.holes_available)
        scene.holes_available = lambda: True
        try:
            scene.vision.detect, scene.detect_holes = (lambda rgb, d: [self.bulb(470, 250, 0.8)]), (lambda rgb: [])
            self.assertTrue(scene.verify(np.zeros((480, 640, 3), np.uint8), place, self.CAL)['placed'])
            scene.vision.detect, scene.detect_holes = (lambda rgb, d: []), (lambda rgb: [self.hole(470, 250)])
            self.assertFalse(scene.verify(np.zeros((480, 640, 3), np.uint8), place, self.CAL)['placed'])
            scene.vision.detect, scene.detect_holes = (lambda rgb, d: []), (lambda rgb: [])
            self.assertIsNone(scene.verify(np.zeros((480, 640, 3), np.uint8), place, self.CAL)['placed'])     # nothing seen either way: not confirmed
        finally:
            scene.vision.detect, scene.detect_holes, scene.holes_available = saved

    def test_inner_point_is_the_centre_of_the_widest_part_of_the_mask(self):
        pixel, radius = scene.inner_point([[0, 0], [40, 0], [40, 10], [0, 10]], (60, 60))
        self.assertTrue(4 <= radius <= 6); self.assertTrue(4 <= pixel[1] <= 6)


class Halogen(unittest.TestCase):
    """A halogen bulb is its own object: its own words, only the YOLO class answers to it, and nothing unsafe is unpickled to find it."""

    def test_both_languages_give_halogen_pick_and_place_into_the_tray(self):
        for prompt in ('Pick up the halogen bulb and place it in the egg tray.', 'Gắp bóng đèn halogen và đặt vào khay trứng.'):
            task = language.parse(prompt)
            self.assertTrue(task['ok'], prompt)
            self.assertEqual((task['intent'], task['object'], task['destination']['type']), ('pick_place', {'color': None, 'shape': 'halogen'}, 'tray'), prompt)
            self.assertIn('halogen', language.describe(task))

    def test_a_colour_blob_is_never_a_halogen(self):
        blob = {'label': 'red block', 'color': 'red', 'kind': 'block', 'bbox': [0, 0, 9, 9], 'center': [4, 4], 'confidence': 0.9, 'detector': 'color'}
        self.assertIsNone(vision.select([blob], {'color': None, 'shape': 'halogen'})[0])
        bulb = {'label': 'halogen', 'color': None, 'kind': 'block', 'bbox': [0, 0, 9, 9], 'center': [4, 4], 'confidence': 0.9, 'detector': 'yolo'}
        self.assertEqual(vision.select([blob, bulb], {'color': None, 'shape': 'halogen'})[0], bulb)
        faint = dict(bulb, center=[40, 40], confidence=0.51)
        self.assertEqual(vision.select([faint, bulb], {'color': None, 'shape': 'halogen'})[0], bulb)   # a faint second box does not block the certain one

    def checkpoint(self, folder, global_name):
        import pickle
        import zipfile
        path = Path(folder) / 'w.pt'
        module, name = global_name.rsplit('.', 1)
        body = b'\x80\x02c' + module.encode() + b'\n' + name.encode() + b'\nq\x00.'     # protocol 2: GLOBAL, then STOP; never executed
        with zipfile.ZipFile(path, 'w') as z:
            z.writestr('archive/data.pkl', body)
        return str(path)

    def test_checkpoint_gate_reads_without_executing_and_refuses_anything_but_network_layers(self):
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(vision.check_checkpoint(self.checkpoint(folder, 'torch.nn.modules.conv.Conv2d')), ['torch.nn.modules.conv.Conv2d'])
            self.assertEqual(vision.check_checkpoint(self.checkpoint(folder, 'ultralytics.nn.tasks.DetectionModel')), ['ultralytics.nn.tasks.DetectionModel'])
            for bad in ('os.system', 'builtins.eval', 'subprocess.Popen', 'torch.load', 'torch.storage._load_from_bytes'):
                with self.assertRaises(vision.UnsafeCheckpoint, msg=bad):
                    vision.check_checkpoint(self.checkpoint(folder, bad))
            (Path(folder) / 'notzip.pt').write_bytes(b'not a zip')
            with self.assertRaises(vision.UnsafeCheckpoint):
                vision.check_checkpoint(str(Path(folder) / 'notzip.pt'))

    def test_detect_refuses_to_hand_a_dangerous_file_to_ultralytics(self):
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            path = self.checkpoint(folder, 'os.system')
            with self.assertRaises(ValueError) as caught:
                vision._YOLO.clear()
                try:
                    import ultralytics  # noqa: F401
                except ImportError:
                    self.skipTest('ultralytics not installed')
                vision.detect_yolo(np.zeros((8, 8, 3), np.uint8), path)
            self.assertIn('os.system', str(caught.exception))


class GeneralTasks(unittest.TestCase):
    """Prompts name the object and the destination; nothing is assumed to be a halogen bulb or a tray, and the point T saved at calibration is never a silent destination."""
    CAL = {'matrix': [[0, 0.001, 0.1], [-0.001, 0, 0.32], [0, 0, 1]], 'imageSize': [640, 480], 'trayPixel': [500, 290]}

    def image(self):
        rgb = np.full((480, 640, 3), 120, np.uint8)
        rgb[200:260, 100:160] = (200, 30, 30)          # a red cube
        rgb[300:420, 380:540] = (12, 12, 12)           # a black box, much larger than a block
        return rgb

    def test_the_prompts_of_the_acceptance_list_parse_to_object_and_destination(self):
        for text, obj, dest in (('Pick up the red cube and place it into the black box', ('red', 'block'), ('box', 'black')),
                                ('Pick up the blue block and place it into the tray', ('blue', 'block'), ('tray', None)),
                                ('Pick up the halogen bulb and place it into the egg tray', (None, 'halogen'), ('tray', None))):
            task = language.parse(text)
            self.assertTrue(task['ok'], text)
            self.assertEqual((task['object']['color'], task['object']['shape']), obj); self.assertEqual((task['destination']['type'], task['destination']['color']), dest)
        self.assertIn('đen', language.describe(language.parse('Pick up the black block')))

    def test_the_black_box_is_found_as_a_container_and_the_red_cube_as_a_block(self):
        found = vision.detect(self.image(), 'color')
        self.assertTrue(any(d['kind'] == 'container' and d['color'] == 'black' for d in found), [d['label'] for d in found])
        self.assertTrue(any(d['kind'] == 'block' and d['color'] == 'red' for d in found))
        task = language.parse('Pick up the red cube and place it into the black box')
        xy, place = ai_worker.place_target(task, None, found, self.CAL)
        self.assertEqual(place['kind'], 'box')
        box = next(d for d in found if d['color'] == 'black')
        self.assertLess(float(np.linalg.norm(xy - vision.project(self.CAL['matrix'], box['center'])[0])), 1e-9)      # the box where it is NOW

    def test_a_destination_that_is_not_in_the_picture_is_refused_not_guessed_from_the_old_t_point(self):
        image = np.full((480, 640, 3), 120, np.uint8)
        image[200:260, 100:160] = (200, 30, 30)
        found = vision.detect(image, 'color')
        task = language.parse('Pick up the red cube and place it into the black box')
        with self.assertRaises(ai_worker.Refused) as refused:
            ai_worker.place_target(task, None, found, self.CAL)
        self.assertEqual(refused.exception.code, 'NO_DESTINATION'); self.assertIn('đen', str(refused.exception))


class GeneralPipeline(unittest.TestCase):
    """The same task engine, detector record and planner for every colour and destination: nothing below is a special case of one prompt. Synthetic scenes, no robot, no camera."""
    CAL = {'matrix': [[0, 0.001, 0.1], [-0.001, 0, 0.32], [0, 0, 1]], 'imageSize': [640, 480], 'tableZ': -0.03, 'rmsMm': 0.0,
           'points': [{'pixel': p, 'xy': [0.001 * p[1] + 0.1, -0.001 * p[0] + 0.32]} for p in ([5, 5], [635, 5], [635, 475], [5, 475])]}
    RGB = {'red': (200, 30, 30), 'orange': (255, 140, 0), 'yellow': (230, 220, 0), 'green': (20, 160, 40), 'blue': (20, 40, 200), 'black': (12, 12, 12), 'white': (245, 245, 245)}

    def scene(self, cube=None, cube_at=(280, 230), box=None, box_at=(450, 200), extra=()):
        rgb = np.full((480, 640, 3), 120, np.uint8)
        if cube:
            u, v = cube_at; rgb[v - 25:v + 25, u - 25:u + 25] = self.RGB[cube]
        if box:
            u, v = box_at; rgb[v - 60:v + 60, u - 75:u + 75] = self.RGB[box]
        for colour, (u, v) in extra:
            rgb[v - 25:v + 25, u - 25:u + 25] = self.RGB[colour]
        return rgb

    def plan(self, prompt, rgb):
        task = language.parse(prompt)
        self.assertTrue(task['ok'], prompt)
        return ai_worker.plan_hybrid({'settings': {}}, task, {'top': rgb}, None, {'image': 'file', 'state': 'none'}, {'calibration': self.CAL})

    def test_every_colour_goes_to_every_box_with_one_engine(self):
        for cube in ('red', 'orange', 'yellow', 'green', 'blue'):
            for box in ('black', 'white'):
                result = self.plan(f'Pick up the {cube} cube and place it into the {box} box.', self.scene(cube, box=box))
                self.assertIsNone(result.get('refusal'), (cube, box, result.get('refusal')))
                self.assertEqual((result['target']['color'], result['place']['kind']), (cube, 'box'))
                self.assertTrue(result['trajectory'])
                roles = {d['label']: d['role'] for d in result['detections']}
                self.assertEqual(sorted(r for r in roles.values() if r), ['pick', 'place'])
                self.assertTrue(all('robot' in d and 'pixel' in d and 'class' in d and 'confidence' in d for d in result['detections']))

    def test_yellow_block_into_a_tray_and_the_vietnamese_prompts_are_the_same_task(self):
        scene = self.scene('yellow', box='blue')            # a tray of any colour: the one container in view
        english = self.plan('Pick up the yellow block and put it in the tray.', scene)
        vietnamese = self.plan('Gắp khối vàng và đặt vào khay.', scene)
        self.assertIsNone(english.get('refusal'), english.get('refusal'))
        self.assertEqual(english['objectXY'], vietnamese['objectXY']); self.assertEqual(english['placeXY'], vietnamese['placeXY'])
        green = self.plan('Gắp khối xanh lá và đặt vào hộp đen.', self.scene('green', box='black'))
        self.assertEqual((green['target']['color'], green['place']['kind']), ('green', 'box'))

    def test_moving_the_cube_and_the_box_moves_the_plan(self):
        a = self.plan('Pick up the red cube and place it into the black box.', self.scene('red', cube_at=(280, 230), box='black', box_at=(450, 200)))
        b = self.plan('Pick up the red cube and place it into the black box.', self.scene('red', cube_at=(300, 150), box='black', box_at=(440, 240)))
        self.assertNotEqual(a['objectXY'], b['objectXY']); self.assertNotEqual(a['placeXY'], b['placeXY'])
        self.assertAlmostEqual(b['objectXY'][0], 0.001 * 150 + 0.1, places=3); self.assertAlmostEqual(b['placeXY'][1], -0.001 * 440 + 0.32, places=3)

    def test_what_is_not_in_the_picture_is_refused_and_never_guessed(self):
        self.assertEqual(self.plan('Pick up the red cube and place it into the black box.', self.scene('blue', box='black'))['refusal']['code'], 'OBJECT_NOT_FOUND')
        with self.assertRaises(ai_worker.Refused) as no_box:
            self.plan('Pick up the red cube and place it into the white box.', self.scene('red', box='black'))
        self.assertEqual(no_box.exception.code, 'NO_DESTINATION')
        self.assertIn('trắng', str(no_box.exception))
        two = self.plan('Pick up the red cube and place it into the black box.', self.scene('red', box='black', extra=[('red', (120, 120))]))
        self.assertEqual(two['refusal']['code'], 'OBJECT_NOT_FOUND'); self.assertIn('2', two['refusal']['reason'])

    def test_a_backdrop_or_a_mat_is_neither_an_object_nor_a_container(self):
        rgb = np.full((480, 640, 3), 8, np.uint8)             # a black mat filling the picture
        self.assertEqual(vision.detect(rgb, 'color'), [])
        white_strip = np.full((480, 640, 3), 120, np.uint8); white_strip[:, :40] = 250        # a white wall along the edge
        self.assertEqual([d for d in vision.detect(white_strip, 'color') if d['color'] == 'white'], [])

    def test_a_new_colour_is_a_config_entry_not_a_code_change(self):
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            old = os.environ.get('VISTA_VLA_HOME'); os.environ['VISTA_VLA_HOME'] = folder
            try:
                Path(folder, 'detector-colors.json').write_text(json.dumps({'purple': {'words': ['purple', 'tím'], 'hsv': [[[131, 60, 40], [160, 255, 255]]]},
                                                                           'red': {'words': ['x'], 'hsv': [[[0, 0, 0], [1, 1, 1]]]}}))
                import colors
                self.assertIn('purple', colors.table()); self.assertEqual(colors.table()['red']['words'], ('red', 'đỏ'))      # a built-in cannot be redefined
                rgb = np.full((480, 640, 3), 120, np.uint8); rgb[225:275, 225:275] = (128, 0, 170)
                self.assertTrue(any(d['color'] == 'purple' for d in vision.detect(rgb, 'color')))
            finally:
                if old is None: os.environ.pop('VISTA_VLA_HOME')
                else: os.environ['VISTA_VLA_HOME'] = old

    def test_count_order_and_several_tasks_are_understood_and_refused_for_one_run(self):
        self.assertEqual(language.parse('pick up two red blocks and put them in the tray')['code'], 'MULTI_OBJECT')
        two = language.parse('pick up the red block and put it in the tray, then pick up the blue block and put it in the box')
        self.assertEqual(two['code'], 'MULTI_TASK'); self.assertEqual(len(two['steps']), 2)
        one = language.parse('pick up the red block then place it in the tray')
        self.assertTrue(one['ok']); self.assertEqual([s['action'] for s in one['steps']], ['PICK', 'PLACE'])

    def test_grasp_profiles_follow_the_geometry_and_the_destination_not_the_colour(self):
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            old = ai_worker.HOME; ai_worker.HOME = Path(folder)
            try:
                Path(folder, 'grasp-profiles.json').write_text(json.dumps({'block': {'graspHeight': 0.03, 'gripperOpen': 55.0}, 'place:box': {'placeHeight': 0.09}, 'place:tray': {'placeHeight': 0.05}}))
                red = ai_worker.grasp_profile(language.parse('Pick up the red cube and place it into the black box.'))
                blue = ai_worker.grasp_profile(language.parse('Pick up the blue cube and place it into the tray.'))
                self.assertEqual((red['graspHeight'], red['placeHeight'], red['gripperOpen']), (0.03, 0.09, 55.0))
                self.assertEqual((blue['graspHeight'], blue['placeHeight']), (0.03, 0.05))
                self.assertEqual(ai_worker.grasp_profile(language.parse('Pick up the halogen bulb and place it into the egg tray.')), {'placeHeight': 0.05})      # no halogen measurements lent by a block
            finally:
                ai_worker.HOME = old


class ModelTasks(unittest.TestCase):
    """A checkpoint's tasks are declared, never inferred from the import; a policy never receives detector output."""

    def test_an_undeclared_checkpoint_is_refused_and_a_declared_one_only_for_its_own_task(self):
        import tempfile
        task = language.parse('Pick up the red cube and place it into the black box.')
        with tempfile.TemporaryDirectory() as folder:
            old = ai_worker.HOME; ai_worker.HOME = Path(folder)
            try:
                with self.assertRaises(ai_worker.Refused) as unknown:
                    ai_worker.check_task('someone/act_red_cube', task)
                self.assertEqual(unknown.exception.code, 'UNVERIFIED_MODEL')
                Path(folder, 'model-tasks.json').write_text(json.dumps({'someone/act_red_cube': {'task': 'Pick the red cube into the box', 'objects': ['red'], 'destinations': ['box']},
                                                                        'bad/entry': {'task': 'x', 'objects': ['not-a-colour'], 'destinations': ['box']}}))
                self.assertEqual(ai_worker.check_task('someone/act_red_cube', task)['task'], 'Pick the red cube into the box')
                self.assertNotIn('bad/entry', ai_worker.known_tasks())
                with self.assertRaises(ai_worker.Refused) as other:
                    ai_worker.check_task('someone/act_red_cube', language.parse('Pick up the blue cube and place it into the black box.'))
                self.assertEqual(other.exception.code, 'TASK_NOT_TRAINED'); self.assertIn('đỏ', str(other.exception))
                with self.assertRaises(ai_worker.Refused):
                    ai_worker.check_task('someone/act_red_cube', language.parse('Pick up the red cube and place it into the tray.'))
            finally:
                ai_worker.HOME = old

    def test_a_registry_declaration_wins_over_the_local_file_and_needs_no_json_editing(self):
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            old = ai_worker.HOME; ai_worker.HOME = Path(folder)
            try:
                Path(folder, 'registry-tasks.json').write_text(json.dumps({'team/act': {'task': 'Pick a block into the tray', 'objects': ['red', None], 'destinations': ['tray']}}))
                Path(folder, 'model-tasks.json').write_text(json.dumps({'team/act': {'task': 'old', 'objects': ['blue'], 'destinations': ['box']},
                                                                        'team/other': {'task': 'Other', 'objects': ['green'], 'destinations': ['box']}}))
                known = ai_worker.known_tasks()
                self.assertEqual(known['team/act']['task'], 'Pick a block into the tray')
                self.assertEqual(known['team/other']['task'], 'Other')      # the local file still covers a checkpoint the registry does not declare
                self.assertEqual(ai_worker.check_task('team/act', language.parse('Pick up the red cube and place it in the tray.'))['task'], 'Pick a block into the tray')
                with self.assertRaises(ai_worker.Refused):
                    ai_worker.check_task('team/act', language.parse('Pick up the red cube and place it into the black box.'))
            finally:
                ai_worker.HOME = old


class FakeDriver:
    """A follower that follows its targets exactly. It is not a robot: results from it are software evidence only."""

    def __init__(self):
        self.pose = {**{f'{j}.pos': 0.0 for j in ai_execute.ARM}, 'gripper.pos': 10.0}
        self.connected, self.disconnects, self.sent = False, 0, []

    def connect(self, verify=None):
        if verify:
            verify(dict(self.pose))
        self.connected = True

    def get_observation(self):
        return dict(self.pose)

    def send_action(self, action):
        self.sent.append(action)
        self.pose.update(action)
        return action

    def disconnect(self):
        self.connected = False
        self.disconnects += 1


@unittest.skipUnless(agent_dir(), 'station agent (vista_edge) is not installed on this machine')
class Execution(unittest.TestCase):
    profile = {'jointLimitsDeg': {j: [-100, 100] for j in ai_execute.ARM}, 'calibrationSpanDeg': {j: [-100, 100] for j in ai_execute.ARM},
               'maxSpeedDegS': 60, 'approachSpeedDegS': 30, 'maxTrackingErrorDeg': 15}

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, agent_dir())

    def run_it(self, actions, stop=None, driver=None, **kw):
        driver = driver or FakeDriver()
        ticks = [0.0]
        out = ai_execute.run(actions, driver=driver, profile=self.profile, path_check=lambda *a, **k: None, stop=stop or threading.Event(),
                             clock=lambda: ticks[0], sleep=lambda s: ticks.__setitem__(0, ticks[0] + s), **kw)
        return out, driver

    def plan(self):
        return ai_execute.actions_of({'waypoints': motion.pick_place([0.22, 0.04], [0.24, -0.1])})

    def test_completes_returns_to_start_and_turns_torque_off(self):
        out, driver = self.run_it(self.plan(), table_z=0.0)
        self.assertEqual(out['state'], 'COMPLETED', out)
        self.assertEqual(driver.disconnects, 1)
        self.assertAlmostEqual(driver.pose['gripper.pos'], 10.0, places=3)

    def test_the_gripper_waits_for_the_arm_to_arrive_before_closing_or_opening(self):
        class Lagging(FakeDriver):
            def send_action(self, action):                  # a loaded servo: it covers a third of the remaining distance per command
                self.sent.append(action)
                for key, value in action.items():
                    self.pose[key] = value if key == 'gripper.pos' else self.pose[key] + (value - self.pose[key]) / 3.0
                return action
        trajectory = {'waypoints': motion.pick_place([0.22, 0.04], [0.24, -0.1])}
        actions, driver = ai_execute.actions_of(trajectory), Lagging()
        errors, send = [], driver.send_action

        def watch(action):
            before = dict(driver.pose)
            if action['gripper.pos'] != before['gripper.pos']:     # a gripper command: the arm must already be where this pose says
                errors.append(max(abs(before[f'{j}.pos'] - action[f'{j}.pos']) for j in ai_execute.ARM))
            return send(action)
        driver.send_action = watch
        out, _ = self.run_it(actions, driver=driver, gates=ai_execute.gates_of(trajectory), table_z=0.0)
        self.assertEqual(out['state'], 'COMPLETED', out)
        self.assertTrue(errors)
        grasp_release = [e for e in errors[:]]
        self.assertLessEqual(sorted(grasp_release)[len(grasp_release) // 2], ai_execute.SETTLE_TOLERANCE_DEG)

    def test_a_loaded_joint_that_rests_short_of_its_goal_is_brought_to_it_through_the_goal(self):
        class Sagging(FakeDriver):
            """P-only servo carrying a load: it settles 6.7 degrees short on shoulder_lift whatever the goal is (the real arm, measured), and follows the goal with a lag."""
            def send_action(self, action):
                self.sent.append(action)
                for key, value in action.items():
                    if key == 'gripper.pos':
                        self.pose[key] = value
                    else:
                        rest = value - (6.7 if key == 'shoulder_lift.pos' else 0.0)
                        self.pose[key] += (rest - self.pose[key]) / 3.0
                return action
        trajectory = {'waypoints': motion.pick_place([0.22, 0.04], [0.24, -0.1])}
        actions, driver = ai_execute.actions_of(trajectory), Sagging()
        changed, send = [], driver.send_action

        def watch(action):
            if action['gripper.pos'] != driver.pose['gripper.pos']:
                changed.append(abs(driver.pose['shoulder_lift.pos'] - action['shoulder_lift.pos']))
            return send(action)
        driver.send_action = watch
        out, _ = self.run_it(actions, driver=driver, gates=ai_execute.gates_of(trajectory), table_z=0.0)
        self.assertEqual(out['state'], 'COMPLETED', out)
        self.assertTrue(changed)
        self.assertLessEqual(max(sorted(changed)[:max(1, len(changed) // 2)]), 10.0)      # the goal carries the offset; the encoder reached the planned pose before each gripper step
        self.assertLess(max(abs(a['shoulder_lift.pos'] - b['shoulder_lift.pos']) for a, b in zip(driver.sent, driver.sent[1:])), 3.0)   # never a jump in the goal

    def test_a_gripper_phase_never_starts_when_the_arm_does_not_get_there(self):
        class Stuck(FakeDriver):
            def send_action(self, action):                  # the arm freezes once the descent has begun (the gripper still takes commands)
                self.sent.append(action)
                if not getattr(self, 'frozen', False):
                    self.pose.update(action)
                return action
        trajectory = {'waypoints': motion.pick_place([0.22, 0.04], [0.24, -0.1])}
        gates = ai_execute.gates_of(trajectory)
        first = min(gates)
        driver = Stuck()
        send = driver.send_action
        driver.send_action = lambda a: (setattr(driver, 'frozen', True) if len(driver.sent) > 60 else None, send(a))[1]
        out, _ = self.run_it(ai_execute.actions_of(trajectory), driver=driver, gates=gates, table_z=0.0)
        self.assertEqual(out['state'], 'FAILED')
        self.assertIn(out['code'], ('NOT_AT_TARGET', 'TRACKING_ERROR'))
        self.assertTrue(all(a['gripper.pos'] >= 10.0 for a in driver.sent))     # it never closed (a close would go below the opened value)

    def test_stop_ends_the_run_with_torque_off(self):
        stop, driver = threading.Event(), FakeDriver()
        send = driver.send_action
        driver.send_action = lambda a: (stop.set() if len(driver.sent) == 20 else None, send(a))[1]
        out, _ = self.run_it(self.plan(), stop=stop, driver=driver)
        self.assertEqual(out['state'], 'STOPPED')
        self.assertLessEqual(out['commands'], 22)
        self.assertFalse(driver.connected)

    def test_a_joint_that_does_not_follow_stops_the_run(self):
        driver = FakeDriver()
        driver.send_action = lambda action: action          # the arm is blocked
        out, _ = self.run_it(self.plan(), driver=driver)
        self.assertEqual((out['state'], out['code']), ('FAILED', 'TRACKING_ERROR'))
        self.assertFalse(driver.connected)

    def test_refused_before_torque(self):
        base = {f'{j}.pos': 0.0 for j in ai_execute.ARM} | {'gripper.pos': 10.0}
        for actions, code in (([base, base | {'elbow_flex.pos': 105.0}], 'OUTSIDE_COMMISSIONED_LIMITS'), ([base, base | {'shoulder_pan.pos': 30.0}], 'TOO_FAST')):
            out, driver = self.run_it(actions)
            self.assertEqual(out['code'], code)
            self.assertEqual(driver.disconnects + len(driver.sent), 0)

    def test_malformed_trajectory(self):
        for bad in ({}, {'waypoints': [{'joints': [0] * 5, 'gripper': float('nan')}] * 3}, {'waypoints': [{'joints': [0] * 4, 'gripper': 1}] * 3}):
            with self.assertRaises(ai_execute.Rejected):
                ai_execute.actions_of(bad)


class LiveDetection(unittest.TestCase):
    """`ai_worker.py detect-stream`: the read-only detector behind the live camera view."""

    def run_stream(self, frames):
        data = lambda path: 'data:image/jpeg;base64,' + base64.b64encode(Path(path).read_bytes()).decode()
        lines = [json.dumps({'id': 'a', 'image': data(ROOT / 'vla/samples_ai/table-top.jpg')}), json.dumps({'id': 'bad', 'image': 'data:image/png;base64,AAAA'}),
                 'not json', json.dumps({'id': 'b', 'image': data(ROOT / 'vla/samples_ai/table-top.jpg'), 'detector': 'color'})][:frames]
        done = subprocess.run([sys.executable, str(ROOT / 'vla/ai_worker.py'), 'detect-stream'], input='\n'.join(lines) + '\n', capture_output=True, text=True, timeout=120)
        return done.returncode, [json.loads(line) for line in done.stdout.splitlines() if line.strip()]

    def test_frames_in_order_with_their_own_boxes_and_errors_do_not_end_the_stream(self):
        code, out = self.run_stream(4)
        self.assertEqual(code, 0)
        self.assertEqual([m['type'] for m in out], ['ready', 'detections', 'error', 'error', 'detections'])
        self.assertEqual([m.get('id') for m in out[1:]], ['a', 'bad', None, 'b'])
        red = [d for d in out[1]['detections'] if d['label'].startswith('red')]
        self.assertEqual(len(red), 1)
        x0, y0, x1, y1 = red[0]['bbox']
        self.assertTrue(x0 < 250 < x1 and y0 < 250 < y1)          # the drawn red block is centred at (250, 250) in table-top.jpg
        self.assertEqual(out[1]['imageSize'], [640, 480])
        self.assertEqual(out[1]['detections'], out[4]['detections'])
        self.assertEqual(out[2]['code'], 'BAD_IMAGE')

    def test_the_stream_has_no_robot_or_model_imports(self):
        source = (ROOT / 'vla/ai_worker.py').read_text()
        body = source[source.index('def detect_stream'):source.index('def main')]
        for word in ('serial', 'vista_edge', 'torch', 'infer_policy', 'send_action', 'open('):
            self.assertNotIn(word, body)


if __name__ == '__main__':
    unittest.main()
