"""Region processes share prepared caches only under their scene-identity lock."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import tempfile
from threading import Event
import unittest

from nicegui_dashboard import team_runtime


class ExecutionCacheTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="dashboard-cache-guard-")
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)
        self.code = self.base / "version" / "code"
        self.code.mkdir(parents=True)
        self.primary = self.code / "fast_halfsec/artifacts/map_registry.json"
        self.secondary = self.code / "final_v1/halfsec_expanded/artifacts/map_registry.json"
        self.write_registry(self.primary, [
            {"key": "first", "sha256": "a" * 64},
            {"key": "alias", "sha256": "a" * 64},
            {"key": "other", "sha256": "b" * 64},
        ])
        self.write_registry(self.secondary, [{"key": "expanded_alias", "sha256": "a" * 64}])

    @staticmethod
    def write_registry(path, rows):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"maps": rows}), encoding="utf-8")

    def guard(self, region, cancelled=None):
        return team_runtime.execution_cache_lock(self.code, region, cancelled=cancelled)

    def test_different_regions_with_the_same_scene_are_serialized(self):
        self.assert_serialized("first", "alias")

    def test_expanded_registry_alias_uses_the_same_scene_lock(self):
        self.assert_serialized("first", "expanded_alias")

    def assert_serialized(self, first, alias):
        inside, waiting, second_inside, release = Event(), Event(), Event(), Event()

        def hold():
            with self.guard(first) as acquired:
                self.assertTrue(acquired)
                inside.set()
                self.assertTrue(release.wait(3))

        def follow():
            waiting.set()
            with self.guard(alias) as acquired:
                self.assertTrue(acquired)
                second_inside.set()

        with ThreadPoolExecutor(max_workers=2) as pool:
            holder = pool.submit(hold)
            self.assertTrue(inside.wait(2))
            follower = pool.submit(follow)
            try:
                self.assertTrue(waiting.wait(2))
                self.assertFalse(second_inside.wait(.15), "Aliases cannot write the same pending cache together")
            finally:
                release.set()
            holder.result(timeout=3)
            follower.result(timeout=3)
        self.assertTrue(second_inside.is_set())

    def test_distinct_scenes_can_execute_at_the_same_time(self):
        first_inside, other_inside, release = Event(), Event(), Event()

        def hold(region, entered):
            with self.guard(region) as acquired:
                self.assertTrue(acquired)
                entered.set()
                self.assertTrue(release.wait(3))

        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(hold, "first", first_inside)
            self.assertTrue(first_inside.wait(2))
            other = pool.submit(hold, "other", other_inside)
            try:
                self.assertTrue(other_inside.wait(2), "A different scene must not wait for an unrelated map")
            finally:
                release.set()
            first.result(timeout=3)
            other.result(timeout=3)

    def test_cancelled_waiter_exits_without_waiting_for_the_active_scene(self):
        inside, waiting, cancelled, release = Event(), Event(), Event(), Event()

        def hold():
            with self.guard("first") as acquired:
                self.assertTrue(acquired)
                inside.set()
                self.assertTrue(release.wait(3))

        def follow():
            waiting.set()
            with self.guard("alias", cancelled.is_set) as acquired:
                return acquired

        with ThreadPoolExecutor(max_workers=2) as pool:
            holder = pool.submit(hold)
            self.assertTrue(inside.wait(2))
            waiter = pool.submit(follow)
            try:
                self.assertTrue(waiting.wait(2))
                cancelled.set()
                self.assertFalse(waiter.result(timeout=2))
            finally:
                release.set()
            holder.result(timeout=3)

    def test_already_cancelled_work_never_acquires_a_scene(self):
        with self.guard("first", lambda: True) as acquired:
            self.assertFalse(acquired)

    def test_unknown_scene_fails_instead_of_using_an_unverified_cache_key(self):
        with self.assertRaises(ValueError):
            with self.guard("unknown"):
                self.fail("Unknown scene was permitted to execute")

    def test_invalid_scene_hash_cannot_bypass_the_guard(self):
        self.write_registry(self.primary, [{"key": "broken", "sha256": "not-a-scene-digest"}])
        with self.assertRaises(ValueError):
            with self.guard("broken"):
                self.fail("Malformed scene identity was permitted to execute")

    def test_dashboard_demo_uses_the_selected_installed_scene_identity(self):
        core = self.base / "installed"
        scene = core / "dashboard_execution/maps/demo/scene.local.json"
        scene.parent.mkdir(parents=True)
        scene.write_bytes(b"a selected demonstration scene")
        selected = core / "dashboard_execution/selected_maps.json"
        selected.write_text(json.dumps({"maps": [
            {"key": "demo", "sha256": hashlib.sha256(scene.read_bytes()).hexdigest(),
             "path": "dashboard_execution/maps/demo/scene.local.json"}
        ]}), encoding="utf-8")
        (self.code.parent / "snapshot.json").write_text(json.dumps({"release_root": str(core)}), encoding="utf-8")
        with self.guard("demo") as acquired:
            self.assertTrue(acquired)


if __name__ == "__main__":
    unittest.main()
