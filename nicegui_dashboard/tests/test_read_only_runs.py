"""The laptop viewer selects sealed exports without needing Git or a simulator."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from nicegui_dashboard.__main__ import load_path_settings, main
from nicegui_dashboard.read_only_runs import ReadOnlyCodeState, ReadOnlyRuns
from nicegui_dashboard.team_region_view import RegionalRuns


class ReadOnlyRunTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.rows = []

    def add(self, region="bundang", number=1, sha="a" * 40):
        rid, rev = f"team-fixture{number}", f"rev-fixture{number}"
        bundle = self.root / "bundles" / rid / rev
        bundle.mkdir(parents=True)
        for name, contents in (("scene.json", b"{}"), ("data.sqlite", b"synthetic fixture")):
            (bundle / name).write_bytes(contents)
        manifest = dict(run_id=rid, bundle_revision=rev, region=region, team_commit=sha,
                        artifacts={name: {"size_bytes": (bundle / name).stat().st_size}
                                   for name in ("scene.json", "data.sqlite")})
        encoded = json.dumps(manifest).encode()
        (bundle / "manifest.json").write_bytes(encoded)
        (bundle / "READY").write_text(json.dumps({"manifest_sha256": hashlib.sha256(encoded).hexdigest()}))
        row = dict(region=region, sha=sha, finished_at=f"2026-11-{number:02}T00:00:00Z",
                   flights={"v21": {"run_id": rid, "revision": rev}})
        self.rows.append(row)
        self.save()
        return bundle, row

    def save(self):
        (self.root / "viewer-catalog.json").write_text(json.dumps(dict(schema_version=1, records=self.rows)))

    def test_current_and_history_preserve_exported_pins_without_mutating_queue(self):
        _, current = self.add(number=2)
        self.add(number=1)
        before = {p.relative_to(self.root): p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        with patch("nicegui_dashboard.team_source.source_status", side_effect=AssertionError("Git must not run")):
            runs = ReadOnlyRuns(self.root)
            self.assertEqual(runs.current("bundang"), current)
            self.assertEqual(runs.history("bundang"), self.rows)
            self.assertIsNone(runs.current("missing"))
            self.assertEqual(runs.status("bundang")["state"], "completed")
            self.assertIsNone(runs.batch())
            self.assertFalse(runs.coverage("a" * 40)["bundang"]["eligible"])
            self.assertEqual(runs.commit, "a" * 40)
        self.assertEqual(before, {p.relative_to(self.root): p.read_bytes() for p in self.root.rglob("*") if p.is_file()})
        copied = runs.current("bundang")
        copied["flights"]["v21"]["run_id"] = "changed"
        self.assertEqual(runs.current("bundang"), current)

    def test_invalid_current_is_reported_instead_of_silently_opening_old_flight(self):
        bundle, _ = self.add(number=2)
        self.add(number=1)
        runs = ReadOnlyRuns(self.root)
        (bundle / "data.sqlite").write_bytes(b"wrong-size")
        with self.assertRaisesRegex(ValueError, "bundang"):
            runs.current("bundang")
        with self.assertRaisesRegex(ValueError, "bundang"):
            ReadOnlyRuns(self.root)

    def test_unsealed_or_wrong_identity_and_escaping_pins_are_rejected(self):
        bundle, _ = self.add()
        ready = (bundle / "READY").read_bytes()
        (bundle / "READY").unlink()
        with self.assertRaises(ValueError):
            ReadOnlyRuns(self.root)
        (bundle / "READY").write_bytes(ready)
        self.rows[0]["sha"] = "b" * 40
        self.save()
        with self.assertRaises(ValueError):
            ReadOnlyRuns(self.root)
        self.rows[0]["flights"]["v21"]["run_id"] = "../../outside"
        self.save()
        with self.assertRaises(ValueError):
            ReadOnlyRuns(self.root)

    def test_missing_catalog_is_not_an_archival_fallback(self):
        with self.assertRaises((ValueError, OSError)):
            ReadOnlyRuns(self.root)
        (self.root / "viewer-catalog.json").write_text('{"schema_version":1,"records":[]}')
        with self.assertRaises(ValueError):
            ReadOnlyRuns(self.root)

    def test_every_update_entry_point_rejects_new_calculation(self):
        self.add()
        runs = ReadOnlyRuns(self.root)
        for name in ("start", "start_many", "retry", "cancel", "resume_demo_regions", "run_worker"):
            with self.subTest(name=name), self.assertRaises(RuntimeError):
                getattr(runs, name)("unused")
        state = ReadOnlyCodeState(runs.commit)
        with self.assertRaises(RuntimeError):
            asyncio.run(state.sync())

    def test_workspace_uses_export_without_constructing_mutable_queue_or_reading_git(self):
        from nicegui_dashboard import workspace

        self.add()
        routes, pages = {}, {}
        fake_app, fake_ui = MagicMock(), MagicMock()

        def decorator(target, path):
            def register(callback):
                target[path] = callback
                return callback
            return register

        fake_app.get.side_effect = lambda path, **kwargs: decorator(routes, path)
        fake_ui.page.side_effect = lambda path, **kwargs: decorator(pages, path)
        args = SimpleNamespace(data_root=self.root, max_output_gib=4, s=self.root / "s.html",
                               b=self.root / "b.html", codec_dir=self.root, port=8092,
                               service_url="http://127.0.0.1:1234", read_only=True)
        with (patch.object(workspace, "app", fake_app), patch.object(workspace, "ui", fake_ui),
              patch.object(workspace, "register_package_routes"),
              patch("nicegui_dashboard.local_view.install_assets"),
              patch("nicegui_dashboard.team_replay_data.register_team_replay_routes"),
              patch("nicegui_dashboard.team_update.TeamUpdates") as mutable,
              patch("nicegui_dashboard.team_source.source_status") as git):
            workspace.serve_workspace(args, {})
            self.assertEqual(routes["/api/team-source"]()["commit"], "a" * 40)
            self.assertTrue(routes["/api/team-source"]()["read_only"])
            self.assertEqual(pages["/local"]().headers["location"], "/regions")
            self.assertEqual(asyncio.run(pages["/sangam"]()).headers["location"], "/regions")
            mutable.assert_not_called()
            git.assert_not_called()
            fake_ui.run.assert_called_once()

    def test_workspace_normal_mode_still_constructs_original_manager(self):
        from nicegui_dashboard import workspace

        fake_app, fake_ui = MagicMock(), MagicMock()
        fake_app.get.side_effect = lambda *a, **k: lambda callback: callback
        fake_ui.page.side_effect = lambda *a, **k: lambda callback: callback
        args = SimpleNamespace(data_root=self.root, max_output_gib=4, s=self.root / "s.html",
                               b=self.root / "b.html", codec_dir=self.root, port=8092,
                               service_url="http://127.0.0.1:1234")
        with (patch.object(workspace, "app", fake_app), patch.object(workspace, "ui", fake_ui),
              patch.object(workspace, "register_package_routes"),
              patch("nicegui_dashboard.local_view.install_assets"),
              patch("nicegui_dashboard.team_replay_data.register_team_replay_routes"),
              patch("nicegui_dashboard.team_update.TeamUpdates") as mutable):
            workspace.serve_workspace(args, {})
            mutable.assert_called_once_with(self.root, max_output_gib=4, max_workers=2)

    def test_read_only_model_route_disables_git_and_normal_route_preserves_it(self):
        from fastapi import FastAPI
        from nicegui_dashboard.team_replay_data import register_team_replay_routes

        bundle, row = self.add()
        manifest = json.loads((bundle / "manifest.json").read_text())
        pin = row["flights"]["v21"]
        for options, allowed in (({"read_only": True}, False), ({}, True)):
            api = FastAPI()
            register_team_replay_routes(api, self.root, **options)
            endpoint = next(route.endpoint for route in api.routes if route.path.endswith("/model"))
            with (patch("nicegui_dashboard.team_replay_data.checked_record", return_value=(manifest, {}, [])),
                  patch("nicegui_dashboard.team_model.model_for_flight", return_value={}) as reader):
                endpoint(pin["run_id"], pin["revision"])
                reader.assert_called_once_with(manifest, bundle, allow_git=allowed)


class ReadOnlyRegionalTests(unittest.IsolatedAsyncioTestCase):
    async def test_callbacks_cannot_reach_mutating_manager_or_source(self):
        manager = MagicMock(read_only=True)
        runs = RegionalRuns(manager, SimpleNamespace(cards=[]), "http://localhost", ReadOnlyCodeState("a" * 40))
        runs.scope = MagicMock()
        with patch("nicegui_dashboard.team_region_view.source_status", side_effect=AssertionError("No Git")):
            await runs.start_run()
            await runs.cancel_batch()
            await runs.retry_failed()
        manager.start_many.assert_not_called()
        manager.cancel.assert_not_called()
        runs.scope.assert_not_called()

    async def test_both_modes_open_the_exported_edition_without_offering_archival_fallback(self):
        from nicegui_dashboard.tests.test_regional_editions import EditionTests

        fixture = EditionTests("test_selected_edition_drives_card_filter_recall_and_replay_together")
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        runs = fixture.runs
        runs.read_only = True
        await runs.show_selection()
        self.assertNotIn("archive", runs.versions.set_options.call_args[0][0])
        self.assertEqual(runs.display_choice, "team-old/rev-old")
        runs.replay.select_run.assert_not_awaited()
        runs.selection = fixture.card.flights["nominal"].key
        await runs.show_selection()
        runs.replay.open_team.assert_awaited_with(
            "상암", ("team-old", "rev-old"), "old" * 10, "nominal", 2, False)
        runs.replay.select_run.assert_not_awaited()

class ReadOnlySettingsTests(unittest.TestCase):
    def test_nominal_and_applied_models_never_consult_git_in_read_only_mode(self):
        from nicegui_dashboard.team_model import identity, model_for_flight

        flight = dict(run_id="team-fixture", bundle_revision="rev-fixture", team_commit="a" * 40,
                      controller="halfsec_planned_eight", model_sha256="b" * 64,
                      decision_interval_s=.5, model_threshold=.6)
        profile = dict(identity=identity(flight), status="verified", model={"threshold": .6})
        with (patch("nicegui_dashboard.team_model._git_bytes", side_effect=AssertionError("No Git")) as git,
              patch("nicegui_dashboard.team_model.source_path", side_effect=AssertionError("No checkout")) as source):
            self.assertEqual(model_for_flight({**flight, "team_model_profile": profile}, allow_git=False)["profile"], profile)
            self.assertIsNone(model_for_flight(flight, allow_git=False)["profile"])
            nominal = {**flight, "mode": "nominal", "controller": "nominal_no_relocation"}
            self.assertIsNone(model_for_flight(nominal, allow_git=False)["profile"])
            git.assert_not_called()
            source.assert_not_called()

    def test_read_only_controls_are_hidden_while_result_selector_is_retained(self):
        from nicegui import ui

        with ui.column() as container:
            manager = SimpleNamespace(read_only=True)
            runs = RegionalRuns(manager, SimpleNamespace(cards=[]), "http://localhost", ReadOnlyCodeState(None))
            runs.render()
        self.addCleanup(container.delete)
        for control in (runs.scope, runs.start, runs.cancel, runs.retry, runs.management):
            self.assertFalse(control.visible)
        self.assertIsNotNone(runs.versions)
        self.assertIsNotNone(runs.source_note)
    def test_boolean_setting_does_not_become_a_path_and_environment_wins(self):
        with TemporaryDirectory() as folder, patch.dict(os.environ, {}, clear=True):
            settings = Path(folder) / "settings.local.json"
            settings.write_text(json.dumps({"UAV_READ_ONLY": True, "UAV_DATA_ROOT": "results"}))
            load_path_settings(settings)
            self.assertEqual(os.environ["UAV_READ_ONLY"], "true")
            self.assertEqual(os.environ["UAV_DATA_ROOT"], str((Path(folder) / "results").resolve()))
            os.environ["UAV_READ_ONLY"] = "false"
            load_path_settings(settings)
            self.assertEqual(os.environ["UAV_READ_ONLY"], "false")
            settings.write_text('{"UAV_READ_ONLY":"true"}')
            with self.assertRaises(ValueError):
                load_path_settings(settings)

    def test_read_only_disallows_git_commands_and_requires_local_catalog_root(self):
        with patch.dict(os.environ, {}, clear=True), patch("nicegui_dashboard.__main__.load_path_settings"):
            for argv in (["dashboard", "team-sync", "--read-only"],
                         ["dashboard", "app", "--read-only", "--service-url", "http://localhost:8765"]):
                with self.subTest(argv=argv), patch("sys.argv", argv), self.assertRaises(SystemExit) as error:
                    main()
                self.assertEqual(error.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
