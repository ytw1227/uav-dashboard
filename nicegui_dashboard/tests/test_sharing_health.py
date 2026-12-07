"""The public handshake only announces existing, sealed playback data."""
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from fastapi import FastAPI
from fastapi.testclient import TestClient

from nicegui_dashboard.sharing_health import inspect_share_readiness, register_share_health


class ShareHealthTests(TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.sources = (self.root / "s.html", self.root / "b.html")
        for source in self.sources:
            source.write_text("<!doctype html>", encoding="utf-8")
        self.data = self.root / "result-data"
        self.data.mkdir()

    def seal(self, run_id="run-1", revision="rev-1"):
        bundle = self.data / "bundles" / run_id / revision
        bundle.mkdir(parents=True)
        artifacts = {}
        for name, value in (("scene.json", b"{}"), ("data.sqlite", b"sealed fixture replay")):
            (bundle / name).write_bytes(value)
            artifacts[name] = {"size_bytes": len(value)}
        manifest = {"run_id": run_id, "bundle_revision": revision, "artifacts": artifacts}
        encoded = json.dumps(manifest).encode()
        (bundle / "manifest.json").write_bytes(encoded)
        (bundle / "READY").write_text(json.dumps({"manifest_sha256": hashlib.sha256(encoded).hexdigest()}))
        return {"run_id": run_id, "revision": revision}

    def catalog(self):
        flights = {"nominal": self.seal("run-nominal"), "v21": self.seal("run-applied")}
        catalog = {"schema_version": 1, "records": [{"region": "bundang", "flights": flights}]}
        (self.data / "viewer-catalog.json").write_text(json.dumps(catalog), encoding="utf-8")
        return catalog

    def inspect(self, **kwargs):
        return inspect_share_readiness(self.data, shared_sources=self.sources, **kwargs)

    def test_server_with_no_data_and_missing_source_are_not_ready(self):
        self.assertFalse(self.inspect()["ready"])
        self.seal()
        self.sources[0].unlink()
        value = self.inspect()
        self.assertFalse(value["ready"])
        self.assertEqual(value["state"], "source_missing")

    def test_desktop_ignores_unsealed_candidates_but_accepts_real_sealed_recording(self):
        (self.data / "bundles" / "run-unfinished" / "rev-1").mkdir(parents=True)
        self.seal()
        self.assertTrue(self.inspect()["ready"])
        (self.data / "bundles" / "run-1" / "rev-1" / "data.sqlite").write_bytes(b"truncated")
        self.assertFalse(self.inspect()["ready"])

    def test_read_only_requires_catalog_and_both_pinned_flights(self):
        self.seal()
        self.assertFalse(self.inspect(read_only=True)["ready"])
        self.catalog()
        self.assertTrue(self.inspect(read_only=True)["ready"])
        (self.data / "bundles" / "run-nominal" / "rev-1" / "READY").unlink()
        self.assertFalse(self.inspect(read_only=True)["ready"])

    def test_tampered_manifest_and_malformed_catalog_fail_closed(self):
        self.catalog()
        path = self.data / "bundles" / "run-applied" / "rev-1" / "manifest.json"
        path.write_text(path.read_text() + " ")
        self.assertFalse(self.inspect()["ready"])
        (self.data / "viewer-catalog.json").write_text("<not-json>")
        self.assertFalse(self.inspect()["ready"])

    def test_catalog_path_escape_and_unapproved_revision_are_rejected(self):
        catalog = self.catalog()
        catalog["records"][0]["flights"]["v21"]["run_id"] = "../../outside"
        (self.data / "viewer-catalog.json").write_text(json.dumps(catalog))
        self.assertFalse(self.inspect()["ready"])

    def test_public_route_is_read_only_cors_scoped_and_has_no_private_metadata(self):
        self.catalog()
        app = FastAPI()
        register_share_health(app, self.data, shared_sources=self.sources, read_only=True)
        with TestClient(app) as client:
            response = client.get("/api/share-health", headers={"Origin": "https://ytw1227.github.io"})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), {"application": "uav-dashboard", "protocol": 1,
                                              "ready": True, "state": "ready"})
            self.assertEqual(response.headers["access-control-allow-origin"], "*")
            self.assertIn("no-store", response.headers["cache-control"])
            self.assertNotIn(str(self.root), response.text)
            self.assertEqual(client.post("/api/share-health").status_code, 405)
            self.assertNotIn("access-control-allow-origin", client.get("/missing").headers)
