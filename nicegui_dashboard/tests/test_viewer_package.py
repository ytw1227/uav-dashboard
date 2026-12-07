"""Portable viewer export must preserve selected pins and exclude host state."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from nicegui_dashboard.viewer_package import (
    EVALUATOR_SOURCES, HTML_SOURCES, MANIFEST, PackageError,
    build_package, latest_records, plan_package, refresh_integrity_manifest, verify_package,
)


class ViewerPackageTests(unittest.TestCase):
    def setUp(self):
        temp_root = Path(__file__).resolve().parents[2] / "tmp"
        temp_root.mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=temp_root)
        self.root = Path(self.temporary.name)
        self.repo = self.root / "repository"
        self.data = self.root / "host/results"
        self.queue = self.root / "jobs.sqlite"
        self.sha = "a" * 40
        self._write(self.repo / "nicegui_dashboard/data/region_selection.json", {
            "selected_regions": ["one", "two"],
        })
        self._write(self.repo / "nicegui_dashboard/__init__.py", b"# application\n")
        self._write(self.repo / "nicegui_dashboard/requirements.txt", b"nicegui==3.19.0\n")
        self._write(self.repo / "result_service/dashboard_service/registry.py", b"# vendor\n")
        for name in HTML_SOURCES:
            self._write(self.repo / "data" / name, b"<html>archive</html>")
        for name in EVALUATOR_SOURCES:
            self._write(self.root / f"host/team-update/versions/{self.sha}/code" / name, b"# rule\n")
        self._write(self.root / f"host/team-update/versions/{self.sha}/snapshot.json", {
            "sha": self.sha, "source": "C:/Users/private/research", "secret": "must not export",
        })
        with closing(sqlite3.connect(self.queue)) as conn, conn:
            conn.executescript("""CREATE TABLE batches(id INTEGER,sha TEXT);
                CREATE TABLE jobs(id INTEGER,batch INTEGER,region TEXT,state TEXT,phase TEXT,
                                  flights TEXT,finished_at TEXT);""")
            conn.execute("INSERT INTO batches VALUES(1,?)", (self.sha,))
        self.pins = {}
        for number, region in enumerate(("one", "two", "excluded"), 1):
            pin = self._flight(region, region)
            self.pins[region] = pin
            self._job(number, region, pin)
        # A newer failed job must not replace the last published flight.
        self._job(9, "one", {"run_id": "bad", "revision": "revision"}, state="failed")

    def tearDown(self):
        self.temporary.cleanup()

    @staticmethod
    def _write(path, content):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content if isinstance(content, bytes) else json.dumps(content).encode())

    def _job(self, number, region, pin, state="completed", phase="published"):
        with closing(sqlite3.connect(self.queue)) as conn, conn:
            conn.execute("INSERT INTO jobs VALUES(?,1,?,?,?,?,?)", (
                number, region, state, phase, json.dumps({"v21": pin}), "2026-11-29T00:00:00Z",
            ))

    def _flight(self, region, suffix):
        revision = "rev-fixture"
        nominal_id, applied_id = f"nominal-{suffix}", f"team-{suffix}"

        def write_bundle(run_id, profile=False, nominal=None):
            root = self.data / "bundles" / run_id / revision
            data = b"immutable scientific result\x00" + run_id.encode()
            manifest = {
                "run_id": run_id, "bundle_revision": revision, "region": region,
                "team_commit": self.sha,
                "artifacts": {"data.sqlite": {
                    "size_bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                }},
            }
            if profile:
                manifest["team_model_profile"] = {"controller": "unchanged"}
            if nominal:
                manifest["nominal_replay"] = nominal
            self._write(root / "data.sqlite", data)
            self._write(root / "manifest.json", manifest)
            digest = hashlib.sha256((root / "manifest.json").read_bytes()).hexdigest()
            self._write(root / "READY", {"manifest_sha256": digest})
            return digest

        nominal_digest = write_bundle(nominal_id)
        nominal = {"run_id": nominal_id, "revision": revision, "manifest_sha256": nominal_digest}
        write_bundle(applied_id, profile=True, nominal=nominal)
        self._write(self.data / f"flight_operations/{applied_id}/{revision}.json", {
            "actual": "role and altitude unchanged",
        })
        return {"run_id": applied_id, "revision": revision}

    def plan(self):
        return plan_package(self.repo, self.data, self.queue)

    def test_export_keeps_latest_published_pairs_byte_exact_and_excludes_host_state(self):
        for name in ("settings.local.json", ".env", ".venv/secrets.py", ".git/config",
                     "nicegui_dashboard/__pycache__/host.pyc", "nicegui_dashboard/tests/secret.py",
                     "result_service/dashboard_tests/secret.py"):
            self._write(self.repo / name, b"private host state")
        new_pin = self._flight("one", "one-new")
        self._job(10, "one", new_pin)
        source_before = {p: p.read_bytes() for p in self.data.rglob("*") if p.is_file()}
        plan = self.plan()
        self.assertEqual(len(plan.records), 2)
        self.assertEqual(len(plan.bundle_pins), 4)
        self.assertEqual(plan.records[0]["flights"]["v21"], new_pin)
        destinations = [f.destination for f in plan.files]
        self.assertFalse(any("team-excluded" in p or "team-one/" in p for p in destinations))
        self.assertFalse(any("secret" in p or "__pycache__" in p or ".git/" in p for p in destinations))
        output = self.root / "laptop-viewer"
        build_package(plan, output)
        verification = verify_package(output)
        self.assertEqual(verification["files"], len(plan.files) + len(plan.generated))
        for file in plan.files:
            self.assertEqual(file.source.read_bytes(), (output / file.destination).read_bytes())
        self.assertEqual(source_before, {p: p.read_bytes() for p in self.data.rglob("*") if p.is_file()})
        settings = json.loads((output / "settings.local.json").read_bytes())
        self.assertEqual(settings["UAV_DATA_ROOT"], "data/results")
        self.assertIs(settings["UAV_READ_ONLY"], True)
        self.assertNotIn("UAV_RESEARCH_CORE", settings)
        self.assertNotIn("UAV_TEAM_SOURCE", settings)
        snapshot = json.loads((output / f"data/team-update/versions/{self.sha}/snapshot.json").read_bytes())
        self.assertEqual(snapshot["sha"], self.sha)
        self.assertNotIn("secret", snapshot)
        self.assertNotIn(str(self.root), (output / MANIFEST).read_text(encoding="utf-8"))
        catalog = json.loads((output / "data/results/viewer-catalog.json").read_bytes())
        self.assertEqual(catalog["records"], plan.records)

    def test_planning_is_read_only_and_unpublished_latest_cannot_shadow_published(self):
        before = sorted(str(p.relative_to(self.root)) for p in self.root.rglob("*"))
        plan = self.plan()
        self.assertEqual(plan.records[0]["flights"]["v21"], self.pins["one"])
        self.assertEqual(before, sorted(str(p.relative_to(self.root)) for p in self.root.rglob("*")))

    def test_missing_selected_region_or_comparison_fails_instead_of_silently_dropping(self):
        with self.assertRaises(PackageError):
            latest_records(self.queue, ["one", "unpublished"])
        root = self.data / "bundles/nominal-one/rev-fixture"
        (root / "READY").unlink()
        with self.assertRaises(PackageError):
            self.plan()

    def test_changed_artifact_cannot_be_distributed_as_original_result(self):
        plan = self.plan()
        file = next(f for f in plan.files if f.destination.endswith("data.sqlite"))
        raw = file.source.read_bytes()
        file.source.write_bytes(bytes([raw[0] ^ 1]) + raw[1:])
        with self.assertRaises(PackageError):
            build_package(plan, self.root / "broken-export")

    def test_no_overwrite_and_integrity_includes_final_runtime_and_launchers(self):
        output = self.root / "viewer"
        plan = self.plan()
        build_package(plan, output)
        with self.assertRaises(PackageError):
            build_package(plan, output)
        self._write(output / "runtime/python.exe", b"portable runtime fixture")
        self._write(output / "Open-Dashboard.cmd", b"portable launcher fixture")
        with self.assertRaises(PackageError):
            verify_package(output)
        refresh_integrity_manifest(output)
        self.assertEqual(verify_package(output)["files"], len(plan.files) + len(plan.generated) + 2)

    def test_traversal_pin_and_missing_profile_fail_closed(self):
        self._job(12, "one", {"run_id": "../../outside", "revision": "rev"})
        with self.assertRaises(PackageError):
            self.plan()
        with closing(sqlite3.connect(self.queue)) as conn, conn:
            conn.execute("DELETE FROM jobs WHERE id=12")
        path = self.data / "bundles/team-one/rev-fixture/manifest.json"
        value = json.loads(path.read_bytes())
        del value["team_model_profile"]
        self._write(path, value)
        self._write(path.parent / "READY", {"manifest_sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
        with self.assertRaises(PackageError):
            self.plan()


if __name__ == "__main__":
    unittest.main()
