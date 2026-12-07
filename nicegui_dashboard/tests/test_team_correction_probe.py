"""Causal reservation attribution without changing the native mission state."""
from copy import deepcopy
from types import SimpleNamespace
import unittest

try:
    import numpy as np
except ImportError:
    np = None

from nicegui_dashboard.team_correction_probe import CorrectionExecutionProbe, SOURCE


def advance(points, predecessor, start, end, elapsed, goals, age, ns, dt=.1):
    for i in range(len(start)):
        if start[i] != end[i] and elapsed[i] >= .3 - 1e-8:
            start[i], elapsed[i] = end[i], 0.
        if start[i] == end[i] and start[i] != goals[i]:
            target = int(goals[i])
            if predecessor[target, start[i]] >= 0:
                target = int(predecessor[target, start[i]])
            end[i], elapsed[i], age[i] = target, 0., 0.
        elapsed[i] += dt
        age[i] += dt
    return 0


def advance_mission(points, predecessor, neighbors, start, end, elapsed, age, goals, ns, stalled):
    return advance(points, predecessor, start, end, elapsed, goals, age, ns)


class Motion:
    def __init__(self, city):
        self.city = city
        self.start = np.array([0, 0], dtype=np.int32)
        self.end = self.start.copy()
        self.elapsed = np.zeros(2)
        self.age = np.zeros(2)
        self.blocked = 0

    def positions(self):
        phase = np.minimum(1., self.elapsed / .3)
        a, b = self.city.points[self.start], self.city.points[self.end]
        xy = a + (b - a) * phase[:, None]
        velocity = (b - a) / .3
        velocity[phase >= 1.] = 0.
        return xy, velocity


class Navigator:
    def __init__(self):
        points = np.array([[0., 0.], [1., 0.], [0., 1.], [2., 0.], [0., 2.]])
        predecessor = np.broadcast_to(np.arange(5)[:, None], (5, 5)).copy()
        self.city = SimpleNamespace(points=points, predecessor=predecessor, neighbors=np.zeros((5, 2), dtype=np.int32))
        self.motion = Motion(self.city)
        self.ns, self.stage, self.stalled, self.clearing = 1, 0, 0, False
        self.heights = np.array([50., 50.])
        self.mask = np.zeros(2, dtype=bool)
        self.by_offset = {0: 1, 1: 2, 2: 4}
        self.target_override = None
        self.calls = 0
        self.last_result = None

    def update(self, now):
        return ("update", now)

    def held(self):
        return self.mask.copy()

    def run_targets(self, offsets):
        target = self.by_offset[int(offsets[0])] if self.target_override is None else self.target_override
        return np.array([0, target], dtype=np.int32)

    def step(self, offsets):
        self.calls += 1
        goals = self.run_targets(offsets)
        goals[self.mask] = self.motion.end[self.mask]
        if self.clearing:
            goals = self.motion.end.copy()
        self.motion.blocked += advance(self.city.points, self.city.predecessor,
                                       self.motion.start, self.motion.end, self.motion.elapsed,
                                       goals, self.motion.age, self.ns)
        self.last_result = self.motion.positions()
        return self.last_result


@unittest.skipIf(np is None, "requires the existing research NumPy runtime")
class CorrectionExecutionProbeTests(unittest.TestCase):
    def attach(self, nav=None):
        nav = nav or Navigator()
        probe = CorrectionExecutionProbe(bindings={"advance": advance, "advance_mission": advance_mission})
        probe.attach(nav)
        return nav, probe

    def tick(self, nav, time, offset):
        self.assertEqual(nav.update(time), ("update", time))
        result = nav.step(np.array([offset], dtype=np.int32))
        self.assertIs(result, nav.last_result, "The observer returns the native result object")
        return result

    def test_native_state_result_and_random_stream_are_unchanged(self):
        observed, probe = self.attach()
        control = Navigator()
        random_before = deepcopy(np.random.get_state())
        sequence = [0, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2]
        for frame, offset in enumerate(sequence):
            actual = self.tick(observed, frame / 10., offset)
            expected = self.tick(control, frame / 10., offset)
            for value, reference in zip(actual, expected):
                np.testing.assert_array_equal(value, reference)
            for field in ("start", "end", "elapsed", "age"):
                np.testing.assert_array_equal(getattr(observed.motion, field), getattr(control.motion, field))
        after = np.random.get_state()
        self.assertEqual(random_before[0], after[0])
        np.testing.assert_array_equal(random_before[1], after[1])
        self.assertEqual(random_before[2:], after[2:])
        self.assertEqual(observed.calls, len(sequence))
        self.assertTrue(probe.recording()["segments"])

    def test_preexisting_leg_is_not_new_command_execution(self):
        nav, probe = self.attach()
        self.tick(nav, 0., 0)
        self.tick(nav, .1, 1)
        self.tick(nav, .2, 1)
        self.assertEqual(probe.recording()["segments"], [])
        self.tick(nav, .3, 1)
        segment = probe.recording()["segments"][0]
        self.assertEqual(segment["received_s"], .1)
        self.assertEqual(segment["start_s"], .3)
        self.assertEqual(segment["points"][0], dict(time_s=.3, x=1., y=0., z=50.))
        self.assertEqual(segment["actual_leg"], [1, 2])
        self.assertEqual(segment["referenceproof"]["reference_end_node"], 1)
        self.assertEqual(segment["source"], SOURCE)

    def test_already_reserved_execution_keeps_original_owner_on_new_command(self):
        nav, probe = self.attach()
        for frame, offset in enumerate([0, 1, 1, 1, 2, 2, 2]):
            self.tick(nav, frame / 10., offset)
        segments = probe.recording()["segments"]
        first = segments[0]
        self.assertEqual(first["received_s"], .1)
        self.assertEqual(first["end_s"], .6)
        self.assertTrue(first["complete"])
        self.assertEqual(first["points"][-1], dict(time_s=.6, x=0., y=1., z=50.))
        self.assertEqual(segments[1]["received_s"], .4)
        self.assertEqual(segments[1]["start_s"], .6)

    def test_unchanged_reserved_prefix_is_not_attributed_to_correction(self):
        nav = Navigator()
        nav.city.predecessor[2, 0] = 1
        nav, probe = self.attach(nav)
        for frame in range(3):
            self.tick(nav, frame / 10., 1)
        self.assertEqual(probe.recording()["segments"], [])
        self.tick(nav, .3, 1)
        first = probe.recording()["segments"][0]
        self.assertEqual(first["actual_leg"], [1, 2])
        self.assertEqual(first["referenceproof"]["reference_end_node"], 1)

    def test_stage_change_excludes_later_general_flight(self):
        nav, probe = self.attach()
        self.tick(nav, 0., 1)
        self.tick(nav, .1, 1)
        nav.stage = 1
        self.tick(nav, .2, 1)
        nav.target_override = 3
        for frame in range(3, 10):
            self.tick(nav, frame / 10., 1)
        segments = probe.recording()["segments"]
        self.assertEqual(len(segments), 1)
        self.assertEqual(segments[0]["end_s"], .3)
        self.assertTrue(segments[0]["complete"])

    def test_target_change_excludes_unrelated_followup_without_stage_change(self):
        nav, probe = self.attach()
        for frame in range(3):
            self.tick(nav, frame / 10., 1)
        nav.target_override = 3
        for frame in range(3, 8):
            self.tick(nav, frame / 10., 1)
        self.assertEqual(len(probe.recording()["segments"]), 1)

    def test_clearing_and_held_motion_are_not_correction_execution(self):
        nav, probe = self.attach()
        nav.clearing = True
        for frame in range(3):
            self.tick(nav, frame / 10., 1)
        self.assertEqual(probe.recording()["segments"], [])
        self.assertEqual(len(probe.recording()["receipts"]), 1)
        nav, probe = self.attach()
        nav.mask[1] = True
        for frame in range(3):
            self.tick(nav, frame / 10., 1)
        self.assertEqual(probe.recording()["segments"], [])

    def test_offset_reset_to_zero_is_a_valid_received_correction(self):
        nav, probe = self.attach()
        for frame, offset in enumerate([1, 1, 1, 0, 0, 0]):
            self.tick(nav, frame / 10., offset)
        segments = probe.recording()["segments"]
        self.assertEqual(len(segments), 2)
        self.assertEqual(segments[1]["offset_index"], 0)
        self.assertEqual(segments[1]["previous_offset_index"], 1)
        self.assertTrue(segments[1]["complete"])

    def test_recording_is_a_copy_and_never_includes_future_points(self):
        nav, probe = self.attach()
        for frame in range(3):
            self.tick(nav, frame / 10., 1)
        clipped = probe.recording(end_time_s=.15)
        self.assertEqual([p["time_s"] for p in clipped["segments"][0]["points"]], [0., .1])
        self.assertFalse(clipped["segments"][0]["complete"])
        clipped["segments"][0]["points"][0]["x"] = 999
        self.assertEqual(probe.recording()["segments"][0]["points"][0]["x"], 0.)


if __name__ == "__main__":
    unittest.main()
