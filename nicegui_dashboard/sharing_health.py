"""Small public readiness handshake for the two-PC sharing entry page.

This route only reads local files. It never starts a job, queries Git or reveals
filesystem paths. Bundle sealing is checked without reading large replay files.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
from threading import Lock
import time

from fastapi.responses import JSONResponse


APPLICATION = "uav-dashboard"
PROTOCOL = 1
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}\Z")
MAX_CATALOG_BYTES = 2 * 1024 * 1024
MAX_MANIFEST_BYTES = 2 * 1024 * 1024


def _json(path, limit):
    if not path.is_file() or not 0 < path.stat().st_size <= limit:
        raise ValueError("invalid metadata")
    return json.loads(path.read_text(encoding="utf-8"))


def _bundle_ready(root, run_id, revision):
    try:
        return _sealed_bundle_ready(root, run_id, revision)
    except (OSError, ValueError, TypeError, KeyError):
        return False


def _sealed_bundle_ready(root, run_id, revision):
    if not all(isinstance(value, str) and IDENTIFIER.fullmatch(value)
               for value in (run_id, revision)):
        return False
    bundle = (root / "bundles" / run_id / revision).resolve()
    if not bundle.is_relative_to(root):
        return False
    marker = _json(bundle / "READY", 4096)
    manifest_path = bundle / "manifest.json"
    manifest = _json(manifest_path, MAX_MANIFEST_BYTES)
    if not isinstance(marker, dict) or not isinstance(manifest, dict):
        return False
    if marker.get("manifest_sha256") != hashlib.sha256(manifest_path.read_bytes()).hexdigest():
        return False
    if manifest.get("run_id") != run_id or manifest.get("bundle_revision") != revision:
        return False
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, dict):
        return False
    for name in ("scene.json", "data.sqlite"):
        reference = artifacts.get(name)
        if not isinstance(reference, dict) or type(reference.get("size_bytes")) is not int:
            return False
        artifact = (bundle / name).resolve()
        if not artifact.is_relative_to(bundle) or not artifact.is_file():
            return False
        if not reference["size_bytes"] > 0 or artifact.stat().st_size != reference["size_bytes"]:
            return False
    return True


def inspect_share_readiness(data_root, *, shared_sources=(), read_only=False):
    """Return public, path-free readiness metadata; no local service is started."""
    result = {"application": APPLICATION, "protocol": PROTOCOL, "ready": False}
    try:
        sources = tuple(Path(path) for path in shared_sources)
        if not sources or any(not source.is_file() or source.stat().st_size == 0 for source in sources):
            return {**result, "state": "source_missing"}
        if data_root is None:
            return {**result, "state": "data_missing"}
        root = Path(data_root).resolve()
        if not root.is_dir():
            return {**result, "state": "data_missing"}
        catalog_path = root / "viewer-catalog.json"
        if read_only or catalog_path.exists():
            catalog = _json(catalog_path, MAX_CATALOG_BYTES)
            if not isinstance(catalog, dict) or catalog.get("schema_version") != 1:
                return {**result, "state": "catalog_invalid"}
            records = catalog.get("records")
            if not isinstance(records, list) or not records or len(records) > 1000:
                return {**result, "state": "catalog_invalid"}
            for record in records:
                if not isinstance(record, dict) or not isinstance(record.get("flights"), dict):
                    return {**result, "state": "catalog_invalid"}
                flights = record["flights"]
                if not {"nominal", "v21"} <= flights.keys():
                    return {**result, "state": "data_missing"}
                for mode in ("nominal", "v21"):
                    pin = flights[mode]
                    if not isinstance(pin, dict) or not _bundle_ready(root, pin.get("run_id"), pin.get("revision")):
                        return {**result, "state": "data_missing"}
            return {**result, "ready": True, "state": "ready"}
        # A normal desktop keeps its existing mutable result registry. Only look
        # for a sealed recording; the normal startup already validates its sources.
        bundles = root / "bundles"
        if not bundles.is_dir():
            return {**result, "state": "data_missing"}
        checked = 0
        for run in bundles.iterdir():
            if not run.is_dir() or not IDENTIFIER.fullmatch(run.name):
                continue
            for revision in run.iterdir():
                checked += 1
                if checked > 2000:
                    return {**result, "state": "data_missing"}
                if revision.is_dir() and _bundle_ready(root, run.name, revision.name):
                    return {**result, "ready": True, "state": "ready"}
        return {**result, "state": "data_missing"}
    except (OSError, ValueError, TypeError, KeyError):
        return {**result, "state": "data_unavailable"}


def register_share_health(app, data_root, *, shared_sources=(), read_only=False):
    """Install one GET endpoint with short cached checks and public CORS.

    CORS is deliberately scoped to this non-sensitive status route. It does not
    grant cross-origin access to any other dashboard data or action.
    """
    lock = Lock()
    cached = None
    checked_at = float("-inf")

    @app.get("/api/share-health", include_in_schema=False)
    def share_health():
        nonlocal cached, checked_at
        with lock:
            now = time.monotonic()
            if cached is None or now - checked_at >= 2:
                cached = inspect_share_readiness(data_root, shared_sources=shared_sources, read_only=read_only)
                checked_at = now
        return JSONResponse(cached, headers={
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store, max-age=0",
            "X-Content-Type-Options": "nosniff",
        })
