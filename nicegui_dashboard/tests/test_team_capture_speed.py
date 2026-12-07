"""Refresh preserves both real replay arms while the retired reference is opt-in.

The flight and publisher boundaries are faked: these tests do not run a model,
advance a simulated aircraft, write an installed result, or require NumPy.
"""
import contextlib
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from nicegui_dashboard import team_capture


class RefreshCaptureBoundaryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.result = self.root / "attempt" / "result.json"
        self.code = self.root / "code"
        self.core = self.root / "core"
        self.store = self.root / "store"
        self.commit = "a" * 40
        self.scene = self.root / "scene.json"
        self.applied = {
            "duration_s": 20.0, "controller": "halfsec_planned_eight",
            "spec": {"region": "fixture", "seed": 2026110701, "kind": "continuous", "direction": "east_west"},
            "team_commit": self.commit, "model_sha256": "b" * 64,
            "onsets": 3, "cut_seconds": 5.0, "generated": 100, "delivered": 98,
            "timely": 90, "network_fraction": .9,
            "_regional_control": {"summary": {"starts_per_h": 540., "cut_seconds_per_h": 900.,
                                                 "timely_pdr": .9, "relay_m": 100.}},
            "_operations_recording": {"source": "native_navigation_callbacks", "progress": [{"time_s": 0.}]},
        }
        self.arrays = {"positions": [[[0., 0.], [1., 1.]]], "network": [True, False],
                       "fleet_onset_probability": [.2, .8]}
        self.baseline = ({"controller": "nominal_no_relocation", "duration_s": 20.},
                         {"positions": [[[0., 0.], [1., 1.]]], "network": [True, True]})
        self.pin = {"run_id": "team-" + "c" * 28, "revision": "rev-" + "d" * 24}
        self.argv = ["capture", "--core", str(self.core), "--code", str(self.code),
                     "--output-root", str(self.store), "--result", str(self.result),
                     "--region", "fixture", "--commit", self.commit]

    @contextlib.contextmanager
    def boundaries(self, flags=()):
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(sys, "argv", self.argv + list(flags)))
            # Restore only the four options changed by main. Snapshotting and
            # clearing the whole environment can discard protected Git values
            # supplied by the desktop test runner.
            absent = object()
            previous = {key: os.environ.get(key, absent) for key in
                        ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS")}
            def restore_threads():
                for key, value in previous.items():
                    if value is absent:
                        os.environ.pop(key, None)
                    else:
                        os.environ[key] = value
            stack.callback(restore_threads)
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            capture = stack.enter_context(patch.object(team_capture, "capture",
                                                       return_value=(self.applied, self.arrays, self.scene)))
            baseline = stack.enter_context(patch("nicegui_dashboard.team_baseline.capture_pair",
                                                 return_value=self.baseline))
            publish = stack.enter_context(patch("nicegui_dashboard.team_bundle.publish_capture",
                                                return_value=self.pin))
            yield capture, baseline, publish

    def test_normal_refresh_still_captures_both_replay_arms_without_extra_reference(self):
        with self.boundaries() as (capture, baseline, publish):
            team_capture.main()
        capture.assert_called_once_with(self.code.resolve(), self.core.resolve(),
                                        self.applied["spec"], self.commit, None)
        baseline.assert_called_once_with(self.code.resolve(), self.core.resolve(),
                                         self.applied, self.arrays, include_evaluation=False)
        publish.assert_called_once_with(self.applied, self.arrays, self.scene, self.store.resolve(),
                                        nominal=self.baseline)
        self.assertEqual(json.loads(self.result.read_bytes())["v21"], self.pin)

    def test_explicit_reference_option_retains_full_reference_evaluation_path(self):
        with self.boundaries(["--include-reference-evaluation"]) as (capture, baseline, publish):
            team_capture.main()
        self.assertEqual(capture.call_count, 1)
        baseline.assert_called_once_with(self.code.resolve(), self.core.resolve(),
                                         self.applied, self.arrays, include_evaluation=True)
        self.assertEqual(publish.call_args.kwargs["nominal"], self.baseline)

    def test_speed_path_preserves_native_inputs_model_control_and_forecast_records(self):
        before = deepcopy((self.applied, self.arrays, self.baseline))
        with self.boundaries() as (_, _, publish):
            team_capture.main()
        passed = publish.call_args
        self.assertIs(passed.args[0], self.applied)
        self.assertIs(passed.args[1], self.arrays)
        self.assertIs(passed.kwargs["nominal"], self.baseline)
        self.assertEqual((self.applied, self.arrays, self.baseline), before)
        result = json.loads(self.result.read_bytes())
        self.assertEqual((result["team_commit"], result["region"], result["v21"]),
                         (self.commit, "fixture", self.pin))

    def test_short_diagnostic_never_calculates_baseline_or_publishes_even_with_reference_option(self):
        folder = self.root / "diagnostic"
        numpy = SimpleNamespace(savez_compressed=Mock())
        with patch.dict(sys.modules, {"numpy": numpy}), self.boundaries([
                "--max-seconds", "20", "--capture-dir", str(folder),
                "--include-reference-evaluation"]) as (capture, baseline, publish):
            team_capture.main()
        self.assertEqual(capture.call_args.args[-1], 20.)
        baseline.assert_not_called()
        publish.assert_not_called()
        numpy.savez_compressed.assert_called_once_with(folder / "frames.npz", **self.arrays)
        result = json.loads(self.result.read_bytes())
        self.assertTrue(result["diagnostic"])
        self.assertEqual(result["duration_s"], 20.)
        self.assertNotIn("v21", result)

    def test_failed_applied_capture_cannot_publish_or_start_a_comparison(self):
        with self.boundaries() as (capture, baseline, publish):
            capture.side_effect = ValueError("native safety check failed")
            with self.assertRaisesRegex(ValueError, "native safety check"):
                team_capture.main()
        baseline.assert_not_called()
        publish.assert_not_called()
        self.assertFalse(self.result.exists())

    def test_failed_baseline_cannot_publish_an_applied_only_refresh(self):
        with self.boundaries() as (_, baseline, publish):
            baseline.side_effect = ValueError("comparison identity changed")
            with self.assertRaisesRegex(ValueError, "comparison identity"):
                team_capture.main()
        publish.assert_not_called()
        self.assertFalse(self.result.exists())


if __name__ == "__main__":
    unittest.main()
