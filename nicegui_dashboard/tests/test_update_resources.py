import unittest
from unittest.mock import patch

from nicegui_dashboard import update_resources as resources


class UpdateResourceTests(unittest.TestCase):
    def test_interactive_reserve_and_requested_single_worker(self):
        with patch.object(resources.os, "cpu_count", return_value=12), patch.object(
                resources, "_physical_memory", return_value=(32 * resources.GIB, 12 * resources.GIB)):
            self.assertEqual(resources.worker_capacity(2), 2)
            self.assertEqual(resources.worker_capacity(1), 1)

    def test_low_current_memory_limits_next_submission(self):
        with patch.object(resources.os, "cpu_count", return_value=12), patch.object(
                resources, "_physical_memory", return_value=(32 * resources.GIB, 7 * resources.GIB)):
            self.assertEqual(resources.worker_capacity(2), 1)

    def test_small_host_and_unknown_memory_keep_one_worker(self):
        with patch.object(resources.os, "cpu_count", return_value=4):
            for memory in ((8 * resources.GIB, 8 * resources.GIB), None):
                with patch.object(resources, "_physical_memory", return_value=memory):
                    self.assertEqual(resources.worker_capacity(), 1)

    def test_low_cpu_never_requests_memory_probe(self):
        with patch.object(resources.os, "cpu_count", return_value=2), patch.object(resources, "_physical_memory") as probe:
            self.assertEqual(resources.worker_capacity(), 1)
            probe.assert_not_called()

    def test_rejects_unbounded_or_ambiguous_requested_values(self):
        for count in (0, 3, -1, True, 2.0, "2"):
            with self.subTest(count=count), self.assertRaises(ValueError):
                resources.worker_capacity(count)

    def test_container_limit_is_not_confused_with_host_memory(self):
        with patch.object(resources.Path, "is_file", return_value=True), patch.object(
                resources.Path, "read_text", side_effect=[str(resources.GIB // 2), str(resources.GIB // 4)]):
            self.assertEqual(resources._cgroup_memory(), (resources.GIB // 2, resources.GIB // 4))

    def test_unbounded_container_and_unreadable_limit(self):
        with patch.object(resources.Path, "is_file", return_value=True):
            with patch.object(resources.Path, "read_text", return_value="max"):
                self.assertIsNone(resources._cgroup_memory())
            with patch.object(resources.Path, "read_text", side_effect=OSError()):
                self.assertEqual(resources._cgroup_memory(), (0, 0))
