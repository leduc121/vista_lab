import base64
import json
import pathlib
import tempfile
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
import ref_pick     # noqa: E402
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

    def test_the_bundled_hole_model_is_used_before_the_old_one_under_vla_home_and_an_explicit_path_wins(self):
        import os, tempfile
        from pathlib import Path
        saved = (scene.BUNDLED_HOLES, dict(os.environ))
        try:
            with tempfile.TemporaryDirectory() as folder:
                os.environ.pop('VISTA_YOLO_HOLE_WEIGHTS', None)
                os.environ['VISTA_VLA_HOME'] = folder
                scene.BUNDLED_HOLES = Path(folder) / 'bundled.pt'
                self.assertEqual(scene.hole_weights_path(), str(Path(folder) / 'yolo' / 'emptyholes.pt'))    # a build without the model: as before
                scene.BUNDLED_HOLES.write_bytes(b'x')
                self.assertEqual(scene.hole_weights_path(), str(scene.BUNDLED_HOLES))
                self.assertTrue(scene.vision.yolo_weights_path().endswith('halogen.pt'))                     # the bulb detector is not touched
                os.environ['VISTA_YOLO_HOLE_WEIGHTS'] = '/x/other.pt'
                self.assertEqual(scene.hole_weights_path(), '/x/other.pt')
        finally:
            scene.BUNDLED_HOLES = saved[0]
            os.environ.clear(); os.environ.update(saved[1])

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


class CalibratedGrasp(unittest.TestCase):
    """The grasp has the posture and the jaw opening the calibration and this follower's gripper give it; nothing is opened "as wide as possible"."""
    RANGE = (1287, 2795)             # a follower's gripper calibration: range_min is the closed stop

    def setUp(self):
        motion.set_gripper_range(self.RANGE)

    def tearDown(self):
        motion.set_gripper_range(None)

    def test_opening_is_a_few_counts_above_the_closed_stop_and_grows_only_for_a_wider_object(self):
        span = self.RANGE[1] - self.RANGE[0]
        small = motion.gripper_settings(None)
        self.assertAlmostEqual(small['gripperOpen'], 100 * 200 / span, places=3)
        self.assertAlmostEqual(small['gripperWide'], 100 * 260 / span, places=3)
        self.assertAlmostEqual(small['gripperClosed'], 100 * 5 / span, places=3)
        self.assertLess(small['gripperWide'], 25)                                             # never anywhere near the 60 % of the old default
        wide = motion.gripper_settings(25)['gripperWide']                                     # a 25 mm object: its width + 7.5 mm clearance on each side
        self.assertAlmostEqual(wide, 100 * ((25 + 15 - 3) / 0.107) / span, places=2)
        self.assertGreater(wide, small['gripperWide']); self.assertLess(wide, 40)
        motion.set_gripper_range(None)
        self.assertEqual(motion.gripper_settings(25), {})                                     # no calibration: nothing is made up

    def test_a_plan_never_opens_beyond_the_calibrated_opening_and_relieves_before_opening_wide(self):
        settings = motion.gripper_settings(None)
        points = motion.pick_place((0.25, 0.0), (0.25, -0.10), start_gripper=settings['gripperClosed'], **settings)
        self.assertLessEqual(max(p['gripper'] for p in points), settings['gripperWide'] + 0.01)
        self.assertAlmostEqual(min(p['gripper'] for p in points if p['phase'] == 'grasp'), settings['gripperClosed'], places=2)
        release = [p['gripper'] for p in points if p['phase'] == 'release']
        self.assertTrue(any(abs(g - settings['gripperOpen']) < 0.01 for g in release))                  # relief first ...
        self.assertLess(release.index(min(release, key=lambda g: abs(g - settings['gripperOpen']))), len(release) - 1)
        self.assertAlmostEqual(release[-1], settings['gripperWide'], places=2)                          # ... then the wide opening

    def test_the_jaws_are_held_at_the_calibration_roll_from_above_the_object_to_the_drop(self):
        roll = 35.0
        points = motion.pick_place((0.25, 0.0), (0.25, -0.10), roll=roll, **motion.gripper_settings(None))
        phases = [p['phase'] for p in points]
        first = len(phases) - 1 - phases[::-1].index('approach')        # the move that turns the jaws to the calibration roll ends here; from here on it is held
        last = len(phases) - 1 - phases[::-1].index('retreat')
        self.assertGreater(last - first, 20)
        for p in points[first:last + 1]:
            self.assertAlmostEqual(p['joints'][4], roll, delta=0.05, msg=p['phase'])
        free = motion.pick_place((0.25, 0.0), (0.25, -0.10), **motion.gripper_settings(None))     # without calibration joints the roll is whatever the IK chooses
        self.assertGreater(max(abs(p['joints'][4] - roll) for p in free[first:]), 1.0)

    def test_a_roll_the_servo_cannot_reach_is_refused_and_inconsistent_calibration_rolls_too(self):
        with self.assertRaises(motion.PlanRefused) as out:
            motion.pick_place((0.25, 0.0), None, roll=400.0)
        self.assertEqual(out.exception.code, 'ROLL_OUT_OF_RANGE')
        self.assertAlmostEqual(motion.calibration_roll([{'joints': [0, 0, 0, 0, 83.87]}, {'joints': [0, 0, 0, 0, 83.96]}]), 83.915, places=2)
        with self.assertRaises(motion.PlanRefused) as out:
            motion.calibration_roll([{'joints': [0, 0, 0, 0, 10.0]}, {'joints': [0, 0, 0, 0, 40.0]}])
        self.assertEqual(out.exception.code, 'ROLL_INCONSISTENT')
        self.assertIsNone(motion.calibration_roll([{'pixel': [1, 1]}]))


class RimGrasp(unittest.TestCase):
    """The bulb's rim from the image: found when its outline is there, never guessed when it is not."""

    def picture(self, axes=None, angle=0, inner=True):
        import cv2
        rgb = np.full((480, 640, 3), 40, np.uint8)
        if axes:
            cv2.ellipse(rgb, (300, 200), axes, angle, 0, 360, (220, 220, 220), 3)
        if inner:      # a highlight inside the reflector, far smaller than the rim
            cv2.circle(rgb, (292, 194), 9, (255, 255, 255), -1)
        return rgb

    def test_the_outer_ellipse_is_the_rim_and_a_highlight_alone_is_not(self):
        box = [258, 168, 342, 232]
        rim = vision.fit_rim(self.picture((40, 30)), box)
        self.assertAlmostEqual(rim['center'][0], 300, delta=2)
        self.assertAlmostEqual(rim['center'][1], 200, delta=2)
        self.assertAlmostEqual(rim['axes'][0], 82, delta=5)
        self.assertGreaterEqual(rim['coverage'], vision.RIM_MIN_COVERAGE)
        self.assertIsNone(vision.fit_rim(self.picture(), box))
        self.assertIsNone(vision.fit_rim(self.picture(inner=False), box))

    def test_the_diameter_on_the_table_comes_from_the_long_axis(self):
        matrix = np.diag([0.001, 0.001, 1.0])      # 1 px = 1 mm
        self.assertAlmostEqual(ref_pick.rim_diameter_mm(matrix, {'center': [300, 200], 'axes': [50.0, 30.0], 'angle': 90.0}), 50.0, places=3)


class RimPlan(unittest.TestCase):
    """The whole Vision + FK/IK plan with the rim chosen: jaws on both sides of the rim, above the bulb first, straight down; anything unverified plans nothing."""
    CENTRE = [225.0, 215.0]

    def run_plan(self, settings, rim=True, check=3.0, holes=None):
        holes = [self.hole(400.0, 230.0)] if holes is None else holes
        touches = ReferencePick.TOUCHES
        matrix = ref_pick.calibration_of(touches)['matrix']
        bulb = {'label': 'halogen', 'color': None, 'kind': 'block', 'bbox': [203.0, 193.0, 247.0, 237.0], 'center': list(self.CENTRE), 'confidence': 0.9, 'detector': 'yolo',
                'rim': {'center': list(self.CENTRE), 'axes': self.axes(matrix, 40.0), 'angle': 0.0, 'coverage': 0.9} if rim else None}
        calibration = {'matrix': matrix.tolist(), 'imageSize': [640, 480], 'points': touches, 'checkMm': check, 'tableZ': ref_pick.calibration_of(touches)['tableZ']}
        saved = (scene.analyse, ai_worker.load_calibration, ai_worker.HOME)
        with tempfile.TemporaryDirectory() as tmp:
            scene.analyse = lambda rgb, cal: [dict(bulb)] + [dict(h) for h in holes]
            ai_worker.load_calibration, ai_worker.HOME = (lambda: calibration), Path(tmp)
            motion.set_gripper_range(ReferencePick.RANGE)
            try:
                return ai_worker.plan_hybrid({'settings': settings}, language.parse('Pick up the halogen bulb and place it in the egg tray.'),
                                             {'top': np.zeros((480, 640, 3), np.uint8)}, [*ReferencePick.START, 3.0], {}, None)
            finally:
                scene.analyse, ai_worker.load_calibration, ai_worker.HOME = saved
                motion.set_gripper_range(None)

    def axes(self, matrix, mm):
        per_px = ref_pick.rim_diameter_mm(matrix, {'center': self.CENTRE, 'axes': [1.0, 1.0], 'angle': 0.0})
        return [mm / per_px, mm / per_px * 0.7]

    def hole(self, u, v):
        return {'label': 'empty hole', 'kind': 'hole', 'color': None, 'bbox': [u - 20, v - 20, u + 20, v + 20], 'center': [u, v], 'slot': [u, v], 'slotRadiusPx': 15.0,
                'polygon': [[u - 20, v - 20], [u + 20, v - 20], [u + 20, v + 20]], 'confidence': 0.8, 'valid': True}

    SETTINGS = {'rimGrasp': True, 'rimDiameter': 0.04, 'objectTop': 0.06, 'topClearance': 0.03, 'graspHeight': 0.05, 'placeHeight': 0.07}

    def test_the_fixed_jaw_goes_inside_the_rim_and_the_bulb_centre_goes_over_the_hole(self):
        out = self.run_plan(self.SETTINGS, holes=[self.hole(400.0, 230.0)])
        self.assertNotIn('refusal', out)
        pick = out['pick']
        fixed = np.array(pick['tipTargetMm'])
        self.assertAlmostEqual(float(np.linalg.norm(fixed - pick['centreMm'])), 20 - motion.JAW_CLEARANCE_MM, delta=0.5)      # inside the 20 mm radius
        self.assertEqual(out['gripToolMm'][0], 21.0)                                                                         # jaw tip 1 mm + radius, towards the fixed jaw
        points = out['trajectory']
        table = ref_pick.calibration_of(ReferencePick.TOUCHES)['tableZ']
        self.assertGreaterEqual(ref_pick.tip([p for p in points if p['phase'] == 'move_above'][-1]['joints'])[2] - table, 0.085)
        down = np.array([ref_pick.tip(p['joints'])[:2] for p in points if p['phase'] == 'descend'])
        self.assertLess(float(np.linalg.norm(down - down[-1], axis=1).max()), 0.004)
        release = motion.fk([p for p in points if p['phase'] == 'lower'][-1]['joints'])
        bulb = release.position + release.rotation @ (np.array(out['gripToolMm']) / 1000)
        self.assertLess(float(np.linalg.norm(bulb[:2] - np.array(out['placeXY']))), 0.008)
        self.assertNotIn('rimBlockers', out)
        self.assertTrue(self.run_plan({**self.SETTINGS, 'placeHeight': 0.13})['rimBlockers'])

    def test_the_old_centre_grasp_compensates_only_when_asked(self):
        plain = self.run_plan({'graspHeight': 0.05, 'placeHeight': 0.07, 'rimDiameter': 0.04})
        fixed = self.run_plan({'graspHeight': 0.05, 'placeHeight': 0.07, 'rimDiameter': 0.04, 'wallOffset': True})
        self.assertEqual((plain['gripToolMm'][0], fixed['gripToolMm'][0]), (0.0, 21.0))
        self.assertEqual(plain['pick']['tipTargetMm'], fixed['pick']['tipTargetMm'])      # the grasp itself is the same
        moved = np.linalg.norm(np.array(plain['pick']['placeOffsetMm']) - np.array(fixed['pick']['placeOffsetMm']))
        self.assertGreater(moved, 15)

    def test_height_correction_pulls_towards_the_point_under_the_camera_only_with_its_height(self):
        calibration = {'matrix': np.diag([0.001, 0.001, 1.0]).tolist()}
        self.assertEqual(ai_worker.undo_height(calibration, [0.5, 0.24], {}, 0.06, 640, 480).tolist(), [0.5, 0.24])
        np.testing.assert_allclose(ai_worker.undo_height(calibration, [0.5, 0.24], {'cameraHeight': 0.6}, 0.06, 640, 480), [0.482, 0.24])

    def test_at_the_pre_grasp_a_hidden_or_moved_bulb_is_a_no(self):
        import cv2
        calibration = {'matrix': np.diag([0.001, 0.001, 1.0]).tolist()}
        ok, data = cv2.imencode('.jpg', np.zeros((480, 640, 3), np.uint8))
        request = {'image': 'data:image/jpeg;base64,' + base64.b64encode(data).decode(), 'expected': [300, 200], 'bbox': [280, 180, 320, 220]}
        saved = (scene.analyse, ai_worker.load_calibration)
        try:
            ai_worker.load_calibration = lambda: calibration
            for seen, expected in (([], False), ([{'center': [303, 200], 'bbox': [283, 180, 323, 220]}], True), ([{'center': [320, 200], 'bbox': [300, 180, 340, 220]}], False),
                                   ([{'center': [300, 190], 'bbox': [280, 180, 320, 200]}], False)):
                scene.analyse = lambda rgb, cal, seen=seen: seen
                self.assertEqual(ai_worker.recheck(request)['ok'], expected, seen)
        finally:
            scene.analyse, ai_worker.load_calibration = saved

    def test_nothing_is_planned_from_an_unverified_rim(self):
        for code, kwargs, settings in (('RIM_NOT_FOUND', {'rim': False}, self.SETTINGS), ('RIM_UNCERTAIN', {}, {**self.SETTINGS, 'rimDiameter': 0.07}),
                                       ('RIM_INPUT_MISSING', {}, {**self.SETTINGS, 'objectTop': 0})):
            out = self.run_plan(settings, **kwargs)
            self.assertEqual(out['refusal']['code'], code)
            self.assertNotIn('trajectory', out)
        self.assertTrue(self.run_plan(self.SETTINGS, check=14.4)['rimBlockers'])

    def test_a_hole_too_small_or_out_of_reach_is_passed_over(self):
        holes = [self.hole(400.0, 230.0), self.hole(420.0, 300.0)]
        holes[0]['slotRadiusPx'] = 2.0
        out = self.run_plan({**self.SETTINGS, 'holeMin': 0.015}, holes=holes)
        self.assertEqual(out['place']['pixel'], [420.0, 300.0])
        out = self.run_plan(self.SETTINGS, holes=[self.hole(635.0, 5.0), self.hole(400.0, 300.0)])
        self.assertEqual(out['place']['pixel'], [400.0, 300.0])


class ReferencePick(unittest.TestCase):
    """The halogen pick of the reference station: tip TCP, grasp-offsets.json, held roll, vertical descent, its gripper values and sequence; none of the old pick."""
    START = [-4.79, -100.35, 95.65, 80.0, 83.5]
    RANGE = (1287, 2795)

    TOUCHES = [{"pixel": [118.6, 94.1], "joints": [-36.26, 81.19, -67.25, 37.8, 83.87]}, {"pixel": [528.0, 89.4], "joints": [22.55, 75.21, -47.65, 14.33, 83.87]}, {"pixel": [36.7, 457.4], "joints": [-98.33, 26.51, 43.52, -23.65, 83.87]}, {"pixel": [533.6, 392.5], "joints": [65.01, -4.09, 77.89, -23.56, 83.87]}, {"pixel": [321.9, 265.4], "joints": [-12.0, -32.4, 96.53, -5.63, 83.96], "check": True}]      # 4 corners and a check point of a real touch session (this arm's own FK joints, pixels in the 640x480 Head image)

    def setUp(self):
        motion.set_gripper_range(self.RANGE)
        self.cal = ref_pick.calibration_of(self.TOUCHES)
        self.pixel = [200.0, 190.0]

    def tearDown(self):
        motion.set_gripper_range(None)

    def plan(self, offsets=None, place=None, **heights):
        aim = ref_pick.target(self.cal, self.pixel, offsets or {k: 0.0 for k in ref_pick.SET_KEYS})
        spec = {'xy': aim['xy'], 'selected': aim['selected'], 'tableZ': self.cal['tableZ']}
        settings = motion.gripper_settings(None)
        return aim, motion.pick_place(aim['selected'], place, start_joints=self.START, start_gripper=3.0, reference_pick=spec, **{'graspHeight': 0.05, **heights}, tableZ=self.cal['tableZ'], roll=83.87, **settings), settings

    def test_the_five_heights_are_saved_once_applied_to_the_plan_and_unset_ones_keep_the_reference_formula(self):
        import tempfile
        height_of = lambda points, phase, last=True: [ref_pick.tip(p['joints'])[2] for p in points if p['phase'] == phase][-1 if last else 0] - self.cal['tableZ']
        _, plain, _ = self.plan()
        _, set_, _ = self.plan(travelHeight=0.12, hoverHeight=0.09, graspHeight=0.06, liftHeight=0.16)
        self.assertNotIn('hover', [p['phase'] for p in plain])                                  # no hover height saved: the reference's own two-level sequence
        self.assertAlmostEqual(height_of(set_, 'move_above') * 1000, 120.0, delta=4.0)
        self.assertAlmostEqual(height_of(set_, 'hover') * 1000, 90.0, delta=4.0)
        self.assertAlmostEqual(height_of(set_, 'descend') * 1000, 60.0, delta=4.0)
        self.assertAlmostEqual(height_of(set_, 'lift_object') * 1000, 160.0, delta=4.0)
        for kwargs in ({'hoverHeight': 0.25, 'travelHeight': 0.12}, {'hoverHeight': 0.04, 'travelHeight': 0.12}, {'liftHeight': 0.06}):
            with self.assertRaises(motion.PlanRefused) as out:
                self.plan(**kwargs)
            self.assertEqual(out.exception.code, 'BAD_HEIGHTS')
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'grasp-offsets.json'
            saved = ref_pick.write_offsets(path, {'gap': {'cao_di_chuyen_mm': 170, 'cao_tiep_can_mm': 110, 'cao_tcp_so_voi_ban_mm': 60, 'cao_nang_vat_mm': 220, 'cao_tcp_khi_tha_so_voi_ban_mm': 90}})
            self.assertEqual([saved['gap'][k] for k in ref_pick.HEIGHT_KEYS], [170.0, 110.0, 60.0, 220.0, 90.0])
            chosen = ref_pick.choose_offsets(saved, 'phai_sang_trai')
            self.assertEqual([chosen[k] for k in ref_pick.HEIGHT_KEYS], [170.0, 110.0, 60.0, 220.0, 90.0])
            self.assertEqual({ref_pick.HEIGHT_SETTING[k] for k in ref_pick.HEIGHT_KEYS}, {'travelHeight', 'hoverHeight', 'graspHeight', 'liftHeight', 'placeHeight'})
            self.assertTrue(all(v is None for k, v in ref_pick.read_offsets(Path(tmp) / 'none.json')['gap'].items() if k in ref_pick.HEIGHT_KEYS))   # nothing of another robot is built in
            with self.assertRaises(motion.PlanRefused):
                ref_pick.write_offsets(path, {'gap': {'cao_nang_vat_mm': -5}})
            with self.assertRaises(motion.PlanRefused):
                ref_pick.write_offsets(path, {'gap': {'cao_nang_vat_mm': 900}})

    def test_the_pick_takes_the_least_loaded_posture_the_reference_allows_and_the_tilt_can_be_set(self):
        import load
        import tempfile
        aim = ref_pick.target(self.cal, self.pixel, {k: 0.0 for k in ref_pick.SET_KEYS})
        spec = {'xy': aim['xy'], 'selected': aim['selected'], 'tableZ': self.cal['tableZ']}
        _, chosen, _ = self.plan()
        descend = [p for p in chosen if p['phase'] == 'descend'][-1]
        report = {}
        _, forced_vertical, _ = self.plan(jawTilt=0.0)
        vertical = [p for p in forced_vertical if p['phase'] == 'descend'][-1]
        self.assertLessEqual(ref_pick.tilt_deg(descend['joints']), ref_pick.LOWER_TILT_MAX_DEG)                # the reference's own allowance
        self.assertLessEqual(load.peak(descend['joints']), load.peak(vertical['joints']) + 1e-6)             # never more load than the vertical posture asks
        spec2 = {**spec}
        motion.pick_place(aim['selected'], None, start_joints=self.START, start_gripper=3.0, reference_pick=spec2, graspHeight=0.05, tableZ=self.cal['tableZ'], roll=83.87, **motion.gripper_settings(None))
        self.assertIn(spec2['posture']['jawTiltDeg'], ref_pick.TILT_CANDIDATES)
        self.assertTrue(all('peakLoadNm' in c for c in spec2['posture']['candidates']))                       # the candidates and their loads are reported for the Preview
        self.assertAlmostEqual(ref_pick.tilt_deg(self.plan(jawTilt=15.0)[1][[p['phase'] for p in self.plan(jawTilt=15.0)[1]].index('descend')]['joints']), 15.0, delta=3.0)
        saved = ref_pick.write_offsets(Path(tempfile.mkdtemp()) / 'o.json', {'gap': {ref_pick.TILT_KEY: 12}})
        self.assertEqual(ref_pick.choose_offsets(saved, None)[ref_pick.TILT_KEY], 12.0)
        for bad in (-1, 40):
            with self.assertRaises(motion.PlanRefused):
                ref_pick.write_offsets(Path(tempfile.mkdtemp()) / 'o.json', {'gap': {ref_pick.TILT_KEY: bad}})

    def test_gravity_load_follows_the_urdf_masses(self):
        import load
        folded = load.torques([0, -100, 95, 80, 0])
        stretched = load.torques([0, 58, -69, 90, 0])
        self.assertLess(abs(folded[1]), abs(stretched[1]))                                                    # an arm held out loads the shoulder more than one folded at rest
        self.assertAlmostEqual(float(load.torques([0, 0, 0, 0, 0])[0]), 0.0, delta=1e-4)                      # the base joint turns about the vertical: no gravity torque

    def test_the_tip_of_the_fixed_jaw_is_the_tcp_and_the_homography_is_fitted_to_it(self):
        point = self.TOUCHES[0]['joints']
        frame = motion.fk(point)
        want = np.asarray(frame.position) + np.asarray(frame.rotation) @ ref_pick.FIXED_JAW_TIP_IN_TOOL_M
        self.assertLess(float(np.linalg.norm(ref_pick.tip(point) - want)), 1e-9)
        self.assertGreater(float(np.linalg.norm(ref_pick.tip(point) - frame.position)), 0.005)        # not the gripper-frame origin
        for touch in self.TOUCHES[:4]:
            self.assertLess(float(np.linalg.norm(ref_pick.project(self.cal['matrix'], touch['pixel']) - ref_pick.tip(touch['joints'])[:2])), 1e-6)    # each touch maps to ITS tip position
        self.assertGreater(self.cal['validationMm'], 0.0)                                           # the check point is held out and reported

    def test_without_a_configured_travel_height_the_arm_travels_high_over_the_table_then_goes_straight_down_over_the_object(self):
        height = lambda p: ref_pick.tip(p['joints'])[2] - self.cal['tableZ']
        aim, points, _ = self.plan(travelHeight=0.08)                                         # the reference's floor, as configured
        _, high, _ = self.plan()                                                              # nothing configured: the default
        floor = [height(p) for p in points if p['phase'] == 'move_above']
        raised = [height(p) for p in high if p['phase'] == 'move_above']
        self.assertAlmostEqual(min(floor) * 1000, 80.0, delta=4.0)
        self.assertGreater(min(raised), min(floor) + 0.01)                                     # above the reference's 80 mm open-table height: as high as keeps the jaws nearest vertical for the descent
        self.assertLessEqual(max(raised) * 1000, 250.0 + 4.0)                                 # never above the reference's own carry clearance (grasp 50 + 200)
        self.assertGreaterEqual(min(raised), max(raised) - 0.012)                              # the height is kept while moving sideways: it does not sink
        down = [p for p in high if p['phase'] == 'descend']
        xy = [ref_pick.tip(p['joints'])[:2] for p in down]
        self.assertLess(max(float(np.linalg.norm(v - xy[0])) for v in xy) * 1000, 3.0)         # straight down: the xy stays put
        self.assertGreater((height(down[0]) - height(down[-1])) * 1000, 40.0)                 # and the descent starts from the travel height
        self.assertLess(min(height(p) for p in high if p['phase'] == 'lift_up' ) * 1000, 250.0)

    def test_the_descent_keeps_every_joint_away_from_its_limit_and_the_posture_is_chosen_for_that_margin(self):
        lo, hi = motion.LIMITS_DEG[:, 0], motion.LIMITS_DEG[:, 1]
        for pixel in ([200.0, 190.0], [120.0, 250.0], [330.0, 300.0]):
            self.pixel = pixel
            aim = ref_pick.target(self.cal, pixel, {k: 0.0 for k in ref_pick.SET_KEYS})
            spec = {'xy': aim['xy'], 'selected': aim['selected'], 'tableZ': self.cal['tableZ']}
            try:
                points = motion.pick_place(aim['selected'], None, start_joints=self.START, start_gripper=3.0, reference_pick=spec, graspHeight=0.05, tableZ=self.cal['tableZ'], roll=83.87, **motion.gripper_settings(None))
            except motion.PlanRefused:
                continue                                                                          # a position this arm cannot reach is refused, never planned on a limit
            q = np.array([p['joints'] for p in points if p['phase'] in ('descend', 'grasp')])
            margin = float(np.min(np.minimum(q - lo, hi - q)[:, :4]))
            self.assertGreaterEqual(margin, limits.COMPENSATION_DEG - 0.5, (pixel, margin))        # room for the runner's sag compensation, from the first step of the descent to the grasp
            report = spec['posture']['candidates']
            chosen = [c for c in report if c['tiltDeg'] == spec['posture']['jawTiltDeg']][0]
            enough = [c['tiltDeg'] for c in report if c['peakLoadNm'] is not None and c['minMarginDeg'] >= limits.COMPENSATION_DEG]
            self.assertEqual(chosen['tiltDeg'], min(enough))                                       # the jaws as near vertical as the margin allows: never leaned back for a bigger margin

    def test_a_bigger_joint_margin_never_leans_the_jaws_back(self):
        seeds = [np.array([40.0, 40.0, -40.0, 80.0, 83.87])]
        tilt, _ = ref_pick.choose_tilt([0.22, 0.2], [0.0092, 0.1192], seeds, 83.87, 0.0, {0.0: limits.COMPENSATION_DEG + 0.5, 10.0: 30.0, 20.0: 40.0})
        self.assertEqual(tilt, 0.0)

    def test_a_jaw_pinned_on_the_wrist_limit_loses_to_one_with_room_even_when_it_loads_the_arm_more(self):
        seeds = [np.array([40.0, 40.0, -40.0, 80.0, 83.87])]
        report = ref_pick.choose_tilt([0.22, 0.2], [0.0092, 0.1192], seeds, 83.87, 0.0, {10.0: 0.0, 20.0: 14.0})
        self.assertEqual(report[0], 20.0)
        self.assertEqual([c['minMarginDeg'] for c in report[1]], [0.0, 14.0])

    def test_a_configured_travel_height_is_used_exactly_and_the_default_is_reported_as_default(self):
        spec = {}
        aim = ref_pick.target(self.cal, self.pixel, {k: 0.0 for k in ref_pick.SET_KEYS})
        spec = {'xy': aim['xy'], 'selected': aim['selected'], 'tableZ': self.cal['tableZ']}
        settings = motion.gripper_settings(None)
        for travel, source in ((0.10, 'configured'), (None, 'default')):
            spec = {'xy': aim['xy'], 'selected': aim['selected'], 'tableZ': self.cal['tableZ']}
            motion.pick_place(aim['selected'], None, start_joints=self.START, start_gripper=3.0, reference_pick=spec, graspHeight=0.05, **({'travelHeight': travel} if travel else {}), tableZ=self.cal['tableZ'], roll=83.87, **settings)
            self.assertEqual(spec['heightSource']['travel'], source)
            if travel:
                self.assertEqual(spec['heightsMm']['travel'], 100.0)

    def test_the_sequence_the_values_and_the_pose_are_those_of_the_reference(self):
        aim, points, settings = self.plan()
        phases = [p['phase'] for p in points]
        order = [x for x in dict.fromkeys(phases)]
        for name in ('wrist_prepare', 'open', 'lift_up', 'align', 'move_above', 'descend', 'grasp', 'lift_object', 'hold'):
            self.assertIn(name, phases)
        self.assertLess(phases.index('wrist_prepare'), phases.index('lift_up'))
        self.assertLess(phases.index('lift_up'), phases.index('move_above'))                 # the lift is finished before anything moves sideways
        self.assertLess(max(i for i, n in enumerate(phases) if n == 'lift_up'), min(i for i, n in enumerate(phases) if n == 'move_above'))
        self.assertLess(phases.index('move_above'), phases.index('descend'))
        self.assertLess(phases.index('descend'), phases.index('grasp'))
        self.assertNotIn('lift0', phases[:phases.index('grasp')])                               # nothing of the old pick: no fold path, no approach line
        self.assertNotIn('approach', phases[:phases.index('grasp')])
        down = [p for p in points if p['phase'] == 'descend'][-1]
        tip = ref_pick.tip(down['joints'])
        self.assertLess(float(np.linalg.norm(tip[:2] - aim['xy'])), 0.003)
        self.assertAlmostEqual(float(tip[2]), self.cal['tableZ'] + 0.05, delta=0.003)           # the TCP height is above the table the TOUCHES measured
        self.assertLessEqual(ref_pick.tilt_deg(down['joints']), 25.0)
        for p in points[len(phases) - 1 - phases[::-1].index('align'):phases.index('lift_object') + 1]:
            self.assertAlmostEqual(p['joints'][4], 83.87, delta=0.05)                            # the roll of the calibration, from the turn above the table to the lift
        span = self.RANGE[1] - self.RANGE[0]
        self.assertAlmostEqual(max(p['gripper'] for p in points[:phases.index('grasp')]), 100 * 260 / span, delta=0.1)     # +260 counts, never the old 60 %
        self.assertAlmostEqual([p for p in points if p['phase'] == 'grasp'][-1]['gripper'], 100 * 5 / span, delta=0.05)     # closed to +5 counts
        hold = [p for p in points if p['phase'] == 'hold']
        self.assertGreaterEqual(len(hold), int(2.0 / motion.DT))                                  # held 2 s with the object

    def test_the_pick_leaves_the_place_to_the_existing_code(self):
        _, points, _ = self.plan(place=(0.30, -0.13))
        phases = [p['phase'] for p in points]
        for name in ('transfer', 'lower', 'release', 'retreat'):
            self.assertIn(name, phases)
        self.assertLess(phases.index('lift_object'), phases.index('transfer'))
        self.assertEqual(points[-1]['joints'], self.START)

    def test_offsets_use_the_reference_structure_choose_one_set_by_direction_and_none_are_built_in(self):
        import tempfile
        zero = {k: 0.0 for k in ref_pick.SET_KEYS}
        stored = ref_pick.read_offsets('/nonexistent/grasp-offsets.json')
        self.assertEqual(stored['gap'], {**zero, **{k: None for k in ref_pick.HEIGHT_KEYS}, ref_pick.TILT_KEY: None})                    # no file: all zero, nothing of another robot
        self.assertEqual((stored['phai_sang_trai'], stored['trai_sang_phai']), (None, None))
        base = ref_pick.target(self.cal, self.pixel, {**zero})
        right = ref_pick.target(self.cal, self.pixel, {**zero, 'phai_anh_mm': 10.0})
        self.assertAlmostEqual(float(np.linalg.norm(right['xy'] - base['xy'])) * 1000, 10.0, delta=0.05)
        self.assertGreater(right['pixel'][0], base['pixel'][0] + 2.0)                              # "phai" is the right of the Head camera image
        self.assertAlmostEqual(right['pixel'][1], base['pixel'][1], delta=0.5)
        up = ref_pick.target(self.cal, self.pixel, {**zero, 'len_anh_mm': 10.0})
        self.assertLess(up['pixel'][1], base['pixel'][1] - 2.0)
        robot = ref_pick.target(self.cal, self.pixel, {**zero, 'hieu_chinh_robot_x_mm': 4.0, 'hieu_chinh_robot_y_mm': -3.0})
        self.assertAlmostEqual(float(robot['xy'][0] - base['xy'][0]) * 1000, 4.0, delta=0.01)
        self.assertAlmostEqual(float(robot['xy'][1] - base['xy'][1]) * 1000, -3.0, delta=0.01)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'grasp-offsets.json'
            saved = ref_pick.write_offsets(path, {'gap': {'phai_anh_mm': 5, 'len_anh_mm': 6, 'cao_tcp_so_voi_ban_mm': 48},
                                                  'phai_sang_trai': {'gap': {'phai_anh_mm': 17, 'len_anh_mm': 45.2, 'hieu_chinh_robot_x_mm': 1, 'hieu_chinh_robot_y_mm': 2}}})
            self.assertEqual(saved, ref_pick.read_offsets(path))                                    # saved, and read back by the next plan
            general = ref_pick.choose_offsets(saved, None)
            self.assertEqual((general['set'], general['phai_anh_mm'], general['len_anh_mm'], general['cao_tcp_so_voi_ban_mm']), ('gap', 5.0, 6.0, 48.0))
            own = ref_pick.choose_offsets(saved, 'phai_sang_trai')
            self.assertEqual((own['set'], own['phai_anh_mm'], own['len_anh_mm'], own['hieu_chinh_robot_x_mm'], own['cao_tcp_so_voi_ban_mm']), ('phai_sang_trai', 17.0, 45.2, 1.0, 48.0))   # replaces the set, never added; height shared
            self.assertEqual(ref_pick.choose_offsets(saved, 'trai_sang_phai')['set'], 'gap')       # no own set for that direction: the general one
            path.write_text(json.dumps({'phai_sang_trai': {'gap': {'phai_anh_mm': 1}}}))
            with self.assertRaises(motion.PlanRefused):                                             # an incomplete direction set is not guessed at
                ref_pick.read_offsets(path)
            path.write_text(json.dumps({'gap': {'phai_anh_mm': 'x'}}))
            with self.assertRaises(motion.PlanRefused):
                ref_pick.read_offsets(path)
        self.assertEqual(ref_pick.direction_of([400, 100], [100, 100], 640), 'phai_sang_trai')
        self.assertEqual(ref_pick.direction_of([100, 100], [400, 100], 640), 'trai_sang_phai')
        self.assertIsNone(ref_pick.direction_of([100, 100], [200, 100], 640))
        self.assertIsNone(ref_pick.direction_of([100, 100], None, 640))
        self.assertEqual(ref_pick.REFERENCE_VALUES['gap']['hieu_chinh_robot_x_mm'], -24.4)         # kept only to compare in the Preview
        with self.assertRaises(motion.PlanRefused) as out:                                          # a shifted point off the calibrated area is refused, not extrapolated
            ref_pick.target(self.cal, self.pixel, {**zero, 'phai_anh_mm': 900.0})
        self.assertEqual(out.exception.code, 'OUTSIDE_CALIBRATION')


class SelfCollisionScan(unittest.TestCase):
    """One mechanism for every method: the plan, the way out and the way back are judged by ai_execute.first_collision, after the model's error at the real rest pose is removed."""
    PAIR, OTHER = ('gripper', 'shoulder'), ('lower_arm', 'wrist')

    def scan(self, depth_by_pose):
        poses = [{'shoulder_lift.pos': float(i)} for i in range(len(depth_by_pose))]
        return ai_execute.first_collision(lambda pose: depth_by_pose[int(pose['shoulder_lift.pos'])], poses)

    def test_a_contact_the_arm_really_has_at_rest_is_allowed_only_as_it_is_and_only_while_unbroken(self):
        self.assertIsNone(self.scan([{self.PAIR: 0.003}, {self.PAIR: 0.003}, {self.PAIR: 0.0035}, {}, {}]))        # the same contact, not deeper (1 mm engine tolerance)
        self.assertIsNone(self.scan([{self.PAIR: 0.003}, {}, {}, {self.PAIR: 0.003}]))                               # and the same on the way back into rest
        self.assertEqual(self.scan([{}, {}, {self.PAIR: 0.003}, {self.PAIR: 0.003}]), (2, self.PAIR))                # but a plan that starts clear has no rest contact to be excused

    def test_a_contact_that_grows_while_leaving_rest_is_a_collision_even_if_the_pair_never_separates(self):
        self.assertEqual(self.scan([{self.PAIR: 0.003}, {self.PAIR: 0.0047}, {self.PAIR: 0.007}, {}]), (1, self.PAIR))
        self.assertEqual(self.scan([{self.PAIR: 0.003}, {self.PAIR: 0.003}, {self.PAIR: 0.006}, {self.PAIR: 0.003}]), (2, self.PAIR))     # the middle of a path never inherits the allowance

    def test_a_deeper_contact_on_the_way_back_is_a_collision(self):
        self.assertEqual(self.scan([{}, {}, {self.PAIR: 0.006}, {self.PAIR: 0.003}]), (2, self.PAIR))
        self.assertEqual(self.scan([{self.PAIR: 0.003}, {}, {}, {self.PAIR: 0.006}]), (3, self.PAIR))                # separated at the start, back in contact at the end: the end is not the rest pose

    def test_a_separated_pair_that_overlaps_again_mid_path_is_a_collision(self):
        self.assertEqual(self.scan([{self.PAIR: 0.003}, {}, {self.PAIR: 0.003}, {}, {}]), (2, self.PAIR))

    def test_a_different_pair_overlapping_at_the_start_is_still_a_collision_and_shallow_contact_is_not(self):
        self.assertEqual(self.scan([{self.PAIR: 0.003}, {self.PAIR: 0.003, self.OTHER: 0.006}, {}]), (1, self.OTHER))
        self.assertIsNone(self.scan([{}, {self.OTHER: 0.0005}, {}]))

    def test_the_model_error_at_the_real_rest_pose_is_found_and_removed_from_every_pose(self):
        def depths(pose):                                    # the model overlaps wherever the elbow reads more than 90: a 6.6 degree error at a rest pose of 96.6
            over = pose['elbow_flex.pos'] - 90.0
            return {SelfCollisionScan.PAIR: over * 0.001} if over > 0 else {}
        rest = {'shoulder_pan.pos': 0.0, 'shoulder_lift.pos': -100.0, 'elbow_flex.pos': 96.6, 'wrist_flex.pos': 80.0}
        offset = ai_execute.rest_correction(depths, rest)
        self.assertLess(offset['elbow_flex.pos'], -5.0)
        self.assertGreater(offset['elbow_flex.pos'], -8.0)
        self.assertEqual(offset['shoulder_pan.pos'], 0.0)                                                         # the smallest offsets, not a shift of everything
        fix = ai_execute.corrected(depths, rest)
        self.assertLessEqual(max(fix(rest).values(), default=0.0), ai_execute.OVERLAP_M)                                                                          # at the real rest pose the corrected model touches nothing
        self.assertIsNone(ai_execute.first_collision(fix, ai_execute.line(rest, {**rest, 'elbow_flex.pos': 60.0})))
        self.assertIsNotNone(ai_execute.first_collision(fix, ai_execute.line(rest, {**rest, 'elbow_flex.pos': 120.0})))     # folding further is still a collision
        self.assertEqual(ai_execute.rest_correction(lambda pose: {}, rest), {})                                    # nothing overlaps: nothing is corrected
        self.assertEqual(ai_execute.rest_correction(lambda pose: {SelfCollisionScan.PAIR: 0.03}, rest), {})       # no offset within the window explains it: nothing is invented

    def test_the_check_uses_the_engines_depths_when_given_one(self):
        class Engine:
            def _depths(self, pose):
                return {SelfCollisionScan.PAIR: 0.003} if pose['shoulder_lift.pos'] < 3 else {}
            def check_path(self, *a, **k):
                raise AssertionError('the per-waypoint check must not be used')
        engine = Engine()
        self.assertIs(ai_execute.depths_function(engine.check_path).__func__, Engine._depths)
        self.assertIsNone(ai_execute.depths_function(lambda *a, **k: None))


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


def station_python():
    """The station's own interpreter (it has MuJoCo) and the SO-101 model, or None on a machine without them."""
    import glob
    root = Path.home() / '.local/share/vista-edge'
    pythons, models = sorted(glob.glob(str(root / 'venv-physical*/bin/python'))), sorted(glob.glob(str(root / 'release-*/web/robot-edu/public/assets/so101')))
    return (pythons[-1], models[-1]) if pythons and models and agent_dir() else None


@unittest.skipUnless(station_python(), 'the station interpreter with MuJoCo is not installed on this machine')
class GripperClearance(unittest.TestCase):
    """The whole end of the arm (wrist motor, both jaws), not only the tool point, is held against the same table, and every phase reports its clearance."""

    def check(self, table_z):
        python, model = station_python()
        profile = {'jointLimitsDeg': {j: [-180, 180] for j in ai_execute.ARM}, 'maxSpeedDegS': 360}
        script = (
            "import sys, json\nsys.path.insert(0, %r)\nsys.path.insert(0, %r)\nimport ai_execute as X\nfrom vista_edge.mujoco_engine import Engine\n"
            "points = [{'t': i * 0.05, 'joints': [0, -20 + 0.5 * i, 40, 40, 0], 'gripper': 20, 'phase': 'a' if i < 6 else 'b'} for i in range(12)]\n"
            "engine = Engine(%r)\nreport = {}\n"
            "try:\n    X.check(X.actions_of({'waypoints': points}), %r, engine.check_path, table_z=%r, phases=[p['phase'] for p in points], report=report)\n    print(json.dumps({'ok': True, 'report': report}))\n"
            "except X.Rejected as e:\n    print(json.dumps({'ok': False, 'codes': [c for c, _ in e.problems], 'report': report}))\n"
        ) % (str(Path(ai_execute.__file__).parent), agent_dir(), model, profile, table_z)
        out = subprocess.run([python, '-I', '-c', script], capture_output=True, text=True, timeout=240)
        self.assertEqual(out.returncode, 0, out.stderr[-800:])
        return json.loads(out.stdout.strip().splitlines()[-1])

    def test_every_phase_reports_how_high_the_tool_point_and_the_lowest_gripper_point_are_above_the_table(self):
        result = self.check(-1.0)
        self.assertTrue(result['ok'], result)
        for phase in ('a', 'b'):
            entry = result['report'][phase]
            self.assertLess(entry['lowestMm'], entry['toolMm'] + 100)                      # reported in the same units, from the same table
            self.assertGreater(entry['toolMm'], 500)

    def test_the_whole_gripper_is_held_against_the_same_table_as_the_tool_point(self):
        level = self.check(-1.0)['report']
        lowest = min(e['lowestMm'] for e in level.values())
        safe = self.check(-1.0 + (lowest - 10.0) / 1000.0)                                      # the lowest point of the gripper 10 mm above the table
        self.assertTrue(safe['ok'], safe)
        under = self.check(-1.0 + (lowest + 30.0) / 1000.0)                                     # the table 30 mm above the lowest point: past the same margin the tool point uses
        self.assertFalse(under['ok'], under)
        self.assertIn('GRIPPER_BELOW_TABLE', under['codes'])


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

    def test_an_unconfirmed_pre_grasp_never_descends_and_returns_to_the_start_and_a_no_from_the_jaws_is_reported(self):
        actions = ai_execute.actions_of({'waypoints': motion.pick_place([0.22, 0.04], [0.24, -0.1])})
        phases = [p['phase'] for p in motion.pick_place([0.22, 0.04], [0.24, -0.1])]
        at, lower = phases.index('descend'), phases.index('transfer')
        out, driver = self.run_it(actions, table_z=0.0, recheck=lambda: False, recheck_at=at, phases=phases)
        self.assertEqual((out['state'], out['code']), ('FAILED', 'TARGET_NOT_CONFIRMED'), out)
        self.assertNotIn(actions[at + 10], driver.sent)
        self.assertEqual(driver.disconnects, 1)
        for joint in ai_execute.ARM:
            self.assertAlmostEqual(driver.pose[f'{joint}.pos'], 0.0, places=3)
        out, _ = self.run_it(actions, table_z=0.0, recheck=lambda: True, recheck_at=at, hold_end=lower)
        self.assertEqual((out['state'], out['code'], out['gripHeld']), ('COMPLETED', 'GRASP_NOT_CONFIRMED', False), out)      # this driver's jaws reach every command: empty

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

    def test_a_joint_the_load_holds_in_place_is_reported_as_stalled_and_not_pushed_for_seconds(self):
        class Held(FakeDriver):
            """The elbow gives out at one pose (the real arm, 2026-12-18: it stood 4.9 deg short and did not move when the goal went 6 deg further) while the other joints follow."""
            def send_action(self, action):
                self.sent.append(action)
                for key, value in action.items():
                    if key == 'elbow_flex.pos' and getattr(self, 'held', None) is not None:
                        continue
                    self.pose[key] = value
                return action
        trajectory = {'waypoints': motion.pick_place([0.22, 0.04], [0.24, -0.1])}
        gates = ai_execute.gates_of(trajectory)
        actions = ai_execute.actions_of(trajectory)
        gate = min(gates)
        driver = Held()
        send = driver.send_action

        def watch(action):
            if action is actions[gate - 1] or len(driver.sent) >= gate:
                if driver.held is None if hasattr(driver, 'held') else True:
                    driver.held = driver.pose['elbow_flex.pos'] - 4.9
                    driver.pose['elbow_flex.pos'] = driver.held
            return send(action)
        driver.held = None
        driver.send_action = watch
        out, _ = self.run_it(actions, driver=driver, gates=gates, table_z=0.0)
        self.assertEqual(out['state'], 'FAILED')
        self.assertEqual(out['code'], 'ARM_STALLED', out)
        self.assertIn('elbow_flex', out['detail'])
        self.assertTrue(all(a['gripper.pos'] >= 10.0 for a in driver.sent))     # the gripper never closed on a pose the arm did not reach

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


class RealCheckpointCameras(unittest.TestCase):
    """The real checkpoint shraavb/act_pick_place_cube (observation schema: ONE camera, `front`, plus the 6-value state): frames reach its observation, the Wrist camera is not needed,
    and a missing camera is refused, never replaced by a sample. Frames here come from files; the app feeds the same slots from the live Head camera."""
    REPO = 'shraavb/act_pick_place_cube'
    STATE = [-4.79, -100.35, 95.65, 80.0, 83.5, 2.0]

    def setUp(self):
        record = ai_worker.registry().get(self.REPO)
        if not record or not (Path(record['path']) / 'model.safetensors').is_file():
            self.skipTest('checkpoint not imported on this machine')
        self.record = record
        self.known = ai_worker.known_tasks
        ai_worker.known_tasks = lambda: {self.REPO: {'task': 'pick and place a cube', 'objects': (None,), 'destinations': ('box',), 'note': ''}}

    def tearDown(self):
        ai_worker.known_tasks = self.known

    def frame(self, name):
        from PIL import Image
        import io, base64
        buffer = io.BytesIO()
        Image.open(ai_worker.SAMPLES / name).convert('RGB').resize((640, 480)).save(buffer, 'JPEG', quality=92)
        return 'data:image/jpeg;base64,' + base64.b64encode(buffer.getvalue()).decode()

    def request(self, images, **extra):
        return {'method': 'act', 'model': self.REPO, 'prompt': 'put the block in the box', 'images': images, 'imageSource': 'camera', 'state': self.STATE, 'stateSource': 'robot', **extra}

    def plan(self, request):
        task = ai_worker.parse_task(request['prompt'])
        images, state, source, sample = ai_worker.observation(request)
        return ai_worker.plan_policy(request, task, images, state, source, sample)

    def test_the_schema_needs_front_only_and_the_frame_reaches_the_observation(self):
        self.assertEqual([c for c in self.record['cameras']], ['observation.images.front'])
        first = self.plan(self.request({'front': self.frame('a1-front.jpg')}))
        second = self.plan(self.request({'front': self.frame('a3-front.jpg')}))
        self.assertEqual(first['cameras'], ['front'])
        self.assertEqual(first['observation']['front']['source'], 'camera')                       # live frames, not a sample
        self.assertEqual(first['observation']['front']['role'], 'head')
        self.assertNotEqual(first['observation']['front']['fingerprint'], second['observation']['front']['fingerprint'])
        self.assertFalse(np.allclose(np.asarray(first['actions']), np.asarray(second['actions'])))     # another frame, another action: the image is really an input

    def test_no_frame_is_refused_and_a_wrist_frame_is_not_substituted_or_needed(self):
        with self.assertRaises(ai_worker.Refused) as out:
            self.plan(self.request({}))
        self.assertEqual(out.exception.code, 'NO_IMAGE')
        with self.assertRaises(ai_worker.Refused) as out:
            self.plan(self.request({'wrist': self.frame('a1-wrist.jpg')}))                     # the wrong camera is not taken for `front`
        self.assertEqual(out.exception.code, 'MISSING_CAMERA')
        both = self.plan(self.request({'front': self.frame('a1-front.jpg'), 'wrist': self.frame('a1-wrist.jpg')}))
        self.assertEqual(list(both['observation']), ['front'])                                      # an extra Wrist frame never enters this model's observation


class RealSmolVLACameras(RealCheckpointCameras):
    """SmolVLA (Elbarbary/so101_smolvla): schema `top` + `wrist` (+ an empty placeholder camera). Both real frames are needed and both reach the model."""
    REPO = 'Elbarbary/so101_smolvla'

    def request(self, images, **extra):
        return {**super().request(images), 'method': 'smolvla', **extra}

    def test_the_schema_needs_front_only_and_the_frame_reaches_the_observation(self):
        first = self.plan(self.request({'top': self.frame('s1-top.jpg'), 'wrist': self.frame('s1-wrist.jpg')}))
        second = self.plan(self.request({'top': self.frame('s2-top.jpg'), 'wrist': self.frame('s1-wrist.jpg')}))
        self.assertEqual(first['cameras'], ['top', 'wrist'])
        self.assertEqual({k: v['role'] for k, v in first['observation'].items()}, {'top': 'head', 'wrist': 'wrist'})
        self.assertTrue(all(v['source'] == 'camera' for v in first['observation'].values()))
        self.assertFalse(np.allclose(np.asarray(first['actions']), np.asarray(second['actions'])))    # the Head frame changes the answer

    def test_no_frame_is_refused_and_a_wrist_frame_is_not_substituted_or_needed(self):
        with self.assertRaises(ai_worker.Refused) as out:
            self.plan(self.request({'top': self.frame('s1-top.jpg')}))                                # this model needs the Wrist camera: refused, not filled in
        self.assertEqual(out.exception.code, 'MISSING_CAMERA')
        self.assertIn('wrist', str(out.exception))
        with self.assertRaises(ai_worker.Refused) as out:
            self.plan(self.request({}))
        self.assertEqual(out.exception.code, 'NO_IMAGE')


class Rollout(unittest.TestCase):
    profile = Execution.profile
    setUpClass = Execution.setUpClass
    """The closed-loop executor: ask for a block, run it, ask again; never home between blocks; ends at the time budget or STOP."""

    def block(self, joint_delta=2.0, rows=6, origin=0.0):
        base = {'joints': [0.0] * 5, 'gripper': 10.0, 'phase': 'policy'}
        return [{**base, 't': 0.05 * i, 'joints': [origin + joint_delta * i / rows] + [0.0] * 4} for i in range(rows)]

    def rollout_it(self, answer, duration=5.0, stop=None, driver=None, **kw):
        import queue
        driver, inbox, needs, ticks, stop = driver or FakeDriver(), queue.Queue(), [], [0.0], stop or threading.Event()

        def send(need):
            needs.append(need)
            reply = answer(need, len(needs))
            if reply is not None:
                inbox.put(reply)
        out = ai_execute.rollout(driver=driver, profile=self.profile, path_check=lambda *a, **k: None, stop=stop, inbox=inbox, send=send, clock=lambda: ticks[0],
                                 sleep=lambda s: ticks.__setitem__(0, ticks[0] + s), duration_s=duration, inference_timeout_s=kw.pop('timeout', 2.0), **kw)
        return out, driver, needs

    def test_blocks_are_chained_from_the_measured_pose_and_the_run_ends_at_the_budget_not_as_a_finished_task(self):
        out, driver, needs = self.rollout_it(lambda need, n: {'op': 'actions', 'seq': need['seq'], 'trajectory': self.block(1.0 * n)}, duration=3.0, return_to_start=False)
        self.assertEqual(out['state'], 'COMPLETED', out)
        self.assertEqual(out['endReason'], 'DURATION')
        self.assertGreater(out['chunks'], 1)                         # one block never ends the run
        self.assertEqual([n['seq'] for n in needs], list(range(1, len(needs) + 1)))
        self.assertEqual(driver.disconnects, 1)

    def test_the_arm_is_not_sent_home_between_blocks(self):
        out, driver, needs = self.rollout_it(lambda need, n: {'op': 'actions', 'seq': need['seq'], 'trajectory': self.block(3.0, origin=need['pose']['shoulder_pan.pos'])}, duration=2.0, return_to_start=False)
        self.assertEqual(out['state'], 'COMPLETED', out)
        self.assertGreater(driver.pose['shoulder_pan.pos'], 5.0)     # it keeps going from where the last block ended; it stays where the last block left it
        self.assertGreater(needs[-1]['pose']['shoulder_pan.pos'], 0.0)

    def test_it_returns_to_the_start_pose_once_at_the_end_when_asked(self):
        out, driver, _ = self.rollout_it(lambda need, n: {'op': 'actions', 'seq': need['seq'], 'trajectory': self.block(10.0)}, duration=2.0, return_to_start=True)
        self.assertEqual(out['state'], 'COMPLETED', out)
        self.assertAlmostEqual(driver.pose['shoulder_pan.pos'], 0.0, places=2)

    def test_a_model_initial_pose_is_reached_from_rest_through_the_checked_transit_before_the_policy_is_asked(self):
        out, driver, needs = self.rollout_it(lambda need, n: {'op': 'actions', 'seq': need['seq'], 'trajectory': self.block(0.0, origin=need['pose']['shoulder_pan.pos'])}, duration=40.0,
                                             return_to_start=True, initial_pose=[10.0, 0.0, 0.0, 0.0, 0.0, 10.0])
        self.assertEqual(out['state'], 'COMPLETED', out)
        self.assertEqual(out['initialPose'], 'REACHED')
        self.assertAlmostEqual(needs[0]['pose']['shoulder_pan.pos'], 10.0, delta=0.6)       # the first observation is taken AT the initial pose
        self.assertAlmostEqual(driver.pose['shoulder_pan.pos'], 0.0, places=2)             # and the arm still returns to rest once, at the end

    def test_an_initial_pose_outside_the_joint_limits_is_refused_before_anything_is_sent(self):
        out, driver, needs = self.rollout_it(lambda need, n: None, duration=5.0, initial_pose=[400.0, 0.0, 0.0, 0.0, 0.0, 10.0])
        self.assertEqual(out['state'], 'FAILED', out)
        self.assertEqual((driver.sent, needs), ([], []))

    def test_a_stale_answer_is_never_run(self):
        out, driver, _ = self.rollout_it(lambda need, n: {'op': 'actions', 'seq': need['seq'] - 1, 'trajectory': self.block(20.0)}, duration=5.0, timeout=0.5)
        self.assertEqual(out['code'], 'POLICY_TIMEOUT')
        self.assertEqual(out['chunks'], 0)
        self.assertEqual(driver.pose['shoulder_pan.pos'], 0.0)

    def test_no_answer_holds_the_arm_and_times_out(self):
        out, driver, _ = self.rollout_it(lambda need, n: None, duration=60.0, timeout=1.0)
        self.assertEqual((out['state'], out['code']), ('FAILED', 'POLICY_TIMEOUT'))
        self.assertEqual(driver.disconnects, 1)
        self.assertEqual(driver.pose['shoulder_pan.pos'], 0.0)

    def test_a_policy_error_ends_the_run_with_its_code(self):
        out, _, _ = self.rollout_it(lambda need, n: {'op': 'error', 'code': 'STALE_OBSERVATION', 'message': 'same frame'})
        self.assertEqual((out['state'], out['code']), ('FAILED', 'STALE_OBSERVATION'))

    def test_a_block_outside_the_joint_limits_is_refused_before_anything_is_sent(self):
        out, driver, _ = self.rollout_it(lambda need, n: {'op': 'actions', 'seq': need['seq'], 'trajectory': self.block(400.0)})
        self.assertEqual(out['state'], 'FAILED', out)
        self.assertEqual(driver.sent, [])

    def test_a_block_that_hits_the_table_is_refused(self):
        refused = lambda *a, **k: (_ for _ in ()).throw(ai_execute.Rejected('SELF_COLLISION', 'x'))
        import queue
        driver, inbox, stop = FakeDriver(), queue.Queue(), threading.Event()
        inbox.put({'op': 'actions', 'seq': 1, 'trajectory': self.block(2.0)})
        out = ai_execute.rollout(driver=driver, profile=self.profile, path_check=refused, stop=stop, inbox=inbox, send=lambda n: None, duration_s=5.0, inference_timeout_s=1.0)
        self.assertEqual(out['state'], 'FAILED', out)
        self.assertEqual(driver.sent, [])

    def test_stop_ends_the_run_and_turns_torque_off(self):
        stop = threading.Event()
        out, driver, _ = self.rollout_it(lambda need, n: stop.set(), duration=60.0, stop=stop)
        self.assertEqual(out['state'], 'STOPPED', out)
        self.assertEqual(driver.disconnects, 1)

    def test_the_duration_is_bounded(self):
        for bad in (0.0, 500.0):
            out, driver, _ = self.rollout_it(lambda need, n: None, duration=bad)
            self.assertEqual(out['code'], 'BAD_DURATION')
            self.assertFalse(driver.connected)


class RolloutServer(unittest.TestCase):
    """The policy side of the closed loop, with a fake checkpoint: loaded once, one fresh observation per block, select_action called the way LeRobot's rollout calls it."""

    class Config:
        n_action_steps, chunk_size, temporal_ensemble_coeff = 4, 100, None

    class FakePolicy:
        def __init__(self, config):
            import torch
            self.config, self.calls, self.resets, self.torch = config, 0, 0, torch

        def reset(self):
            self.resets += 1

        def select_action(self, observation):
            self.calls += 1
            return self.torch.full((1, 6), float(self.calls))

    class Identity:
        def reset(self):
            pass

        def __call__(self, value):
            return value

    def serve(self, requests, config=None, record=None):
        import contextlib
        import io
        policy = self.FakePolicy(config or self.Config())
        loads, batches = [], []

        class Pre(self.Identity):
            def __call__(this, batch):
                batches.append(batch)
                return batch
        record = record or {'architecture': 'act', 'cameras': ['observation.images.top', 'observation.images.wrist'], 'datasets': [], 'path': '/x'}
        lines = [json.dumps({'op': 'open', 'model': 'o/act', 'device': 'cpu'}), *[json.dumps(r) for r in requests], json.dumps({'op': 'close'})]
        out, original = io.StringIO(), (sys.stdin, ai_worker.load_policy, ai_worker.registry)
        sys.stdin = io.StringIO('\n'.join(lines) + '\n')
        ai_worker.registry = lambda: {'o/act': record}
        ai_worker.load_policy = lambda rec, device: (loads.append(device) or (policy, Pre(), self.Identity(), 'cpu', 0.1))
        try:
            with contextlib.redirect_stdout(out):
                code = ai_worker.rollout_server()
        finally:
            sys.stdin, ai_worker.load_policy, ai_worker.registry = original
        return code, [json.loads(l) for l in out.getvalue().splitlines() if l.startswith('{')], policy, loads, batches

    def frame(self, value):
        from PIL import Image
        import io
        buffer = io.BytesIO()
        Image.fromarray(np.full((48, 64, 3), value, dtype=np.uint8)).save(buffer, 'PNG')
        return 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()

    def step(self, seq, value):
        return {'op': 'step', 'seq': seq, 'state': [0, 0, 0, 0, 0, 10], 'images': {'top': self.frame(value), 'wrist': self.frame(value + 1)}}

    def test_the_checkpoint_is_loaded_once_and_every_block_gets_its_own_fresh_observation(self):
        code, out, policy, loads, batches = self.serve([self.step(1, 10), self.step(2, 90)])
        ready = out[0] if out[0]['type'] == 'ready' else next(o for o in out if o['type'] == 'ready')
        chunks = [o for o in out if o['type'] == 'chunk']
        self.assertEqual((code, len(loads), policy.resets), (0, 1, 1))
        self.assertEqual((ready['block'], ready['fps'], ready['fpsSource'], ready['cameras']), (4, 30.0, 'default', ['top', 'wrist']))
        self.assertEqual([c['seq'] for c in chunks], [1, 2])
        self.assertEqual(policy.calls, 8)                          # n_action_steps per observation, the network's queue is consumed exactly once per block
        self.assertEqual(len(batches), 2)
        self.assertNotEqual(chunks[0]['fingerprints'], chunks[1]['fingerprints'])
        self.assertEqual(batches[0]['observation.images.top'].shape, (3, 480, 640))
        self.assertEqual(batches[0]['observation.state'].tolist(), [0, 0, 0, 0, 0, 10])

    def with_frames(self, step, top, wrist):
        return {**step, 'frames': {'top': {'seq': top, 'ageMs': 12, 'fps': 29.9}, 'wrist': {'seq': wrist, 'ageMs': 8, 'fps': 30.0}}}

    def test_a_camera_whose_frame_counter_did_not_move_is_refused_but_identical_looking_pictures_are_not(self):
        _, out, policy, _, _ = self.serve([self.with_frames(self.step(1, 10), 5, 7), self.with_frames(self.step(2, 10), 6, 8), self.with_frames(self.step(3, 10), 6, 9)])
        self.assertEqual([o['type'] for o in out if o['type'] in ('chunk', 'error')], ['chunk', 'chunk', 'error'])     # the 2nd has the same pixels as the 1st and is accepted
        error = next(o for o in out if o['type'] == 'error')
        self.assertEqual(error['code'], 'STALE_OBSERVATION')
        self.assertIn('top', error['message'])
        self.assertEqual(policy.calls, 8)
        self.assertEqual([c['frames']['top']['seq'] for c in out if c['type'] == 'chunk'], [5, 6])      # the freshness evidence is carried with every block

    def stats_folder(self, low, high, mean, std):
        from safetensors.numpy import save_file
        folder = pathlib.Path(tempfile.mkdtemp())
        save_file({f'observation.state.{k}': np.array(v, dtype=np.float32) for k, v in (('min', low), ('max', high), ('mean', mean), ('std', std))}, str(folder / 'policy_preprocessor_step_3_normalizer_processor.safetensors'))
        return folder

    def test_a_state_outside_what_the_checkpoint_was_trained_on_is_reported_and_refused(self):
        folder = self.stats_folder([-30, -91, -75, 31, -29, 0], [21, 55, 97, 88, 48, 60], [-2, -35, 36, 74, -1, 8], [12, 52, 51, 12, 10, 15])
        record = {'architecture': 'act', 'cameras': ['observation.images.top', 'observation.images.wrist'], 'datasets': [], 'path': str(folder)}
        inside = ai_worker.state_compatibility(record, [4, -90, 90, 72, 4, 0.5])
        self.assertEqual((inside['checked'], inside['outside']), (True, []))
        rest = ai_worker.state_compatibility(record, [-3.6, -105.2, 98.5, 75.9, 94.9, 1.6])          # this robot's rest pose: the wrist roll reads 95 where the dataset's robot read 4
        self.assertEqual(rest['outside'], ['wrist_roll'])
        self.assertIn('wrist_roll = 94.9', ai_worker.incompatible_text(rest))
        step = self.step(1, 10); step['state'] = [-3.6, -105.2, 98.5, 75.9, 94.9, 1.6]
        _, out, policy, _, _ = self.serve([step], record=record)
        self.assertEqual(next(o for o in out if o['type'] == 'error')['code'], 'STATE_OUT_OF_DISTRIBUTION')
        self.assertEqual(policy.calls, 0)                                                              # nothing is asked of the network

    def test_a_checkpoint_without_statistics_is_not_judged(self):
        report = ai_worker.state_compatibility({'path': str(tempfile.mkdtemp())}, [0, 0, 0, 0, 90, 0])
        self.assertEqual((report['checked'], report['outside']), (False, []))

    def test_a_missing_camera_or_a_bad_state_is_refused_not_guessed(self):
        bad = self.step(1, 10); del bad['images']['wrist']
        worse = self.step(2, 50); worse['state'] = [0, 0, 0, 0, 0]
        _, out, policy, _, _ = self.serve([bad, worse])
        self.assertEqual([o['code'] for o in out if o['type'] == 'error'], ['MISSING_CAMERA', 'BAD_STATE'])
        self.assertEqual(policy.calls, 0)

    def test_temporal_ensembling_asks_for_one_action_per_observation(self):
        config = self.Config(); config.temporal_ensemble_coeff, config.n_action_steps = 0.01, 1
        _, out, policy, _, _ = self.serve([self.step(1, 10)], config=config)
        self.assertEqual(next(o for o in out if o['type'] == 'ready')['block'], 1)
        self.assertEqual(policy.calls, 1)

    def test_a_dataset_that_orders_the_joints_differently_is_refused(self):
        original = ai_worker.policy_meta
        import huggingface_hub
        real = huggingface_hub.hf_hub_download
        folder = pathlib.Path(tempfile.mkdtemp())
        (folder / 'info.json').write_text(json.dumps({'fps': 25, 'features': {'observation.state': {'names': ['gripper.pos', 'shoulder_pan.pos', 'shoulder_lift.pos', 'elbow_flex.pos', 'wrist_flex.pos', 'wrist_roll.pos']}}}))
        huggingface_hub.hf_hub_download = lambda *a, **k: str(folder / 'info.json')
        try:
            _, out, _, _, _ = self.serve([], record={'architecture': 'act', 'cameras': ['observation.images.top'], 'datasets': ['o/data'], 'path': '/x'})
        except ai_worker.Refused as error:
            self.assertEqual(error.code, 'JOINT_ORDER_MISMATCH')
        else:
            self.fail('a different joint order must be refused')
        finally:
            huggingface_hub.hf_hub_download = real

    def test_the_dataset_fps_and_matching_joint_order_are_used_and_reported(self):
        import huggingface_hub
        real = huggingface_hub.hf_hub_download
        folder = pathlib.Path(tempfile.mkdtemp())
        (folder / 'info.json').write_text(json.dumps({'fps': 25, 'features': {'observation.state': {'names': ['shoulder_pan.pos', 'shoulder_lift.pos', 'elbow_flex.pos', 'wrist_flex.pos', 'wrist_roll.pos', 'gripper.pos']}}}))
        huggingface_hub.hf_hub_download = lambda *a, **k: str(folder / 'info.json')
        try:
            _, out, _, _, _ = self.serve([], record={'architecture': 'act', 'cameras': ['observation.images.top'], 'datasets': ['o/data'], 'path': '/x'})
        finally:
            huggingface_hub.hf_hub_download = real
        ready = next(o for o in out if o['type'] == 'ready')
        self.assertEqual((ready['fps'], ready['fpsSource'], ready['jointOrder']), (25.0, 'dataset', 'dataset'))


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
