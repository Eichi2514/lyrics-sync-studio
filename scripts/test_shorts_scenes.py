"""Scene detection and crop timeline regression tests, no AI or media required."""
import unittest
from unittest.mock import patch
from uuid import uuid4

import numpy as np
from scripts import shorts_scenes as scenes


class SceneTests(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(27)
        self.a, self.b = rng.integers(0, 190, (2, 90, 160, 3), dtype=np.uint8)

    def cuts(self, images):
        plan = scenes.detect(((i*40000, im) for i, im in enumerate(images)), lambda im: None)
        return plan['scenes']

    def test_cut_on_first_new_frame(self):
        self.assertEqual(self.cuts([self.a]*7 + [self.b]*4), [[0, .5], [280000, .5]])

    def test_reject_motion_lighting_and_fades(self):
        moved = self.a.copy()
        moved[:, 20:66] = 255
        for change in (self.a+52, np.roll(self.a, (6, 16), axis=(0,1)), moved):
            self.assertEqual(self.cuts([self.a]*4 + [change]*4), [[0, .5]])
        self.assertEqual(self.cuts([self.a]*4 + [self.b] + [self.a]*4), [[0, .5]])
        fade = [np.uint8(self.a*(1-x)+self.b*x) for x in np.linspace(0,1,14)]
        self.assertEqual(self.cuts(fade), [[0, .5]])

    def test_odd_pixel_camera_pan_and_zoom(self):
        # The previous half-resolution comparison lost all detail on odd shifts.
        for moved in (np.roll(self.a, (5, 15), axis=(0, 1)),
                      self.a[np.ix_(np.round((np.arange(90)-44.5)*.8+44.5).astype(int),
                                    np.round((np.arange(160)-79.5)*.8+79.5).astype(int))]):
            self.assertEqual(self.cuts([self.a]*4 + [moved]*4), [[0, .5]])

    def test_lone_edge_candidate_is_not_discarded(self):
        from scripts.shorts_export import central_target
        frame = np.full((90,160,3), 150, np.uint8)
        frame[15:32, 8:24] = [231,176,132]
        frame[21:24, 11:14] = frame[21:24, 18:21] = 0
        self.assertLess(central_target(frame), .1)
        self.assertGreater(central_target(frame[:,::-1]), .9)

    def test_representative_and_source_reuse(self):
        key = uuid4().hex
        self.addCleanup(scenes._cache.pop, key, None)
        samples = [(i*400000, im) for i, im in enumerate([self.a]*3+[self.b]*2)]
        with patch.object(scenes, '_decode', return_value=iter(samples)) as decode, \
                patch('scripts.shorts_export.central_target', side_effect=[.42,.41,.70,None,None]):
            plan = scenes.analyze(None, key, 2, lambda: None)
            self.assertIs(plan, scenes.analyze(None, key, 2, lambda: None))
            decode.assert_called_once()
        self.assertEqual(plan['scenes'], [[0, .42], [1200000, .5]])
        self.assertEqual(scenes.clip_points(plan, .3, 1.25), [(300000,.42), (1200000,.5)])
        self.assertEqual(scenes.clip_points(plan, 1.2, 2, 20), [(1200000,.2)])
        self.assertEqual(scenes.clip_points(plan, .5, 1.2), [(500000,.42)])

    def test_manual_cuts_are_local_and_validate_pts(self):
        plan = dict(frames=[0, 33000, 81000, 100000], scenes=[[0,.35], [81000,.65]])
        changes = [[12000,.45], [33000,.77]]
        points = scenes.clip_points(plan, .012, .1, edits=changes)
        self.assertEqual(points, [(12000,.45), (33000,.77)])
        self.assertNotIn('*(t-', scenes.crop_expression(points))
        self.assertEqual(scenes.clip_points(plan, .012, .1), [(12000,.35), (81000,.65)])
        for bad in ([], [[0,.1]], [[12000,1.1]], [[12000,.5],[35000,.2]],
                    changes+[[33000,.4]], changes+[[100000,.4]], changes+[[81000,float('nan')]]):
            with self.assertRaises(ValueError):
                scenes.clip_points(plan, .012, .1, edits=bad)
