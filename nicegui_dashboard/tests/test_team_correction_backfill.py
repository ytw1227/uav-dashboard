"""The navigation replay may consume only original, identically ordered checks."""
import unittest
from nicegui_dashboard.team_correction_backfill import RecordedChecks, _same_sample


class RecordedChecksTests(unittest.TestCase):
    def test_callback_order_and_arguments_are_reused_exactly(self):
        checks = RecordedChecks([
            dict(kind="confirmation", time_s=3., since_s=2., relay=6, passed=False),
            dict(kind="descent_safe", time_s=4., target_m=55., relay=6, passed=True)])
        self.assertFalse(checks.confirm(3., 2., 6))
        self.assertTrue(checks.descent_safe(4., 6, 55.))
        checks.complete()
        with self.assertRaises(ValueError):
            checks.confirm(5., 2., 6)

    def test_new_reordered_or_different_calls_fail_closed(self):
        row = dict(kind="confirmation", time_s=3., since_s=2., relay=6, passed=True)
        for args in ((3.1, 2., 6), (3., 1., 6), (3., 2., 4)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                RecordedChecks([row]).confirm(*args)
        with self.assertRaises(ValueError):
            RecordedChecks([row]).descent_safe(3., 6, 55.)
        with self.assertRaises(ValueError):
            RecordedChecks([row]).complete()

    def test_progress_values_must_match_original(self):
        self.assertTrue(_same_sample(dict(time_s=3., stage=5, complete=False),
                                     dict(time_s=3., stage=5, complete=False, network_connected=True)))
        self.assertFalse(_same_sample(dict(stage=6), dict(stage=5)))


if __name__ == "__main__":
    unittest.main()
