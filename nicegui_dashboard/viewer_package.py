"""Build a portable, pinned results viewer without a research runtime or local settings.

Planning is read-only. Building copies immutable bundles first and application source
last, so callers can finish application changes before invoking this module. A
Windows embedded Python runtime and the laptop launchers can be added afterwards;
``refresh_integrity_manifest`` includes those additions in the final inventory.
"""
from __future__ import annotations

import argparse
from contextlib import closing
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import sqlite3
from typing import Any


SIDECARS = (
    "flight_comparisons", "flight_corrections", "flight_evaluations",
    "flight_forecasts", "flight_model_metrics", "flight_operations",
)
EVALUATOR_SOURCES = (
    "final_v1/transformer_upgrade/alerts.py",
    "final_v1/transformer_upgrade/capture.py",
    "final_v1/halfsec_joint/run.py",
    "final_v1/halfsec_joint/mission.py",
    "final_v1/halfsec_joint/model.py",
    "final_v1_fast/runner.py",
)
HTML_SOURCES = ("상암DMC_대시보드.html", "UAV_대시보드_v2.html")
EXCLUDED_DIRS = frozenset((
    ".git", ".venv", "venv", "__pycache__", ".pytest_cache", ".nicegui",
    "node_modules", "tmp", "tests", "dashboard_tests", "test-results",
    "playwright-report", ".aws", ".codex", ".agents",
))
SOURCE_EXTENSIONS = frozenset((
    ".py", ".js", ".css", ".html", ".json", ".txt", ".svg", ".png", ".ico",
))
MANIFEST = "VIEWER_PACKAGE_MANIFEST.json"


class PackageError(ValueError):
    """An input cannot be copied safely and completely."""


def _json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _json_bytes(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")


def _hash(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _relative(value: str) -> PurePosixPath:
    if not isinstance(value, str) or "\\" in value or ":" in value:
        raise PackageError("A package path must be a portable relative path.")
    result = PurePosixPath(value)
    if result.is_absolute() or not result.parts or any(p in (".", "..") for p in result.parts):
        raise PackageError("A package path must stay inside its root.")
    return result


def _token(value: Any, label: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", value) or ".." in value:
        raise PackageError(f"Invalid {label}.")
    return value


def _safe_file(root: Path, relative: str | PurePosixPath) -> Path:
    parts = _relative(str(relative)).parts
    path = root
    for part in parts:
        path = path / part
        if path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
            raise PackageError("Linked files or directories are not portable package inputs.")
    if not path.resolve().is_relative_to(root.resolve()) or not path.is_file():
        raise PackageError(f"Missing or unsafe package input: {relative}")
    return path


@dataclass(frozen=True)
class CopyFile:
    source: Path
    destination: str
    category: str
    size: int
    expected_sha256: str | None = None


@dataclass
class PackagePlan:
    files: list[CopyFile]
    generated: dict[str, bytes]
    records: list[dict[str, Any]]
    bundle_pins: list[dict[str, str]]
    missing_sidecars: dict[str, int] = field(default_factory=dict)

    def summary(self) -> dict[str, Any]:
        groups: dict[str, dict[str, int]] = {}
        for item in self.files:
            group = groups.setdefault(item.category, {"files": 0, "bytes": 0})
            group["files"] += 1
            group["bytes"] += item.size
        return {
            "schema_version": 1, "read_only": True,
            "regions": len(self.records), "bundle_pins": len(self.bundle_pins),
            "commits": sorted({record["sha"] for record in self.records}),
            "files_to_copy": len(self.files), "generated_files": len(self.generated),
            "uncompressed_bytes": sum(item.size for item in self.files) + sum(map(len, self.generated.values())),
            "categories": groups, "missing_optional_sidecars": self.missing_sidecars,
            "runtime_included_by_builder": False,
        }


def latest_records(queue_db: Path, selected: list[str]) -> list[dict[str, Any]]:
    """Select the newest successfully published flight, not newest file mtime."""
    if not queue_db.is_file():
        raise PackageError("The publication catalog is missing.")
    wanted = set(selected)
    if len(wanted) != len(selected) or not wanted:
        raise PackageError("The selected region list must be nonempty and unique.")
    records: dict[str, dict[str, Any]] = {}
    with closing(sqlite3.connect(queue_db.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        rows = conn.execute(
            "SELECT j.region,j.flights,j.finished_at,b.sha FROM jobs j "
            "JOIN batches b ON b.id=j.batch "
            "WHERE j.state='completed' AND j.phase='published' ORDER BY j.id DESC"
        )
        for region, raw, finished_at, sha in rows:
            if region not in wanted or region in records:
                continue
            flights = json.loads(raw or "{}")
            pin = flights.get("v21", {})
            if not pin.get("run_id") or not pin.get("revision"):
                raise PackageError("The latest published flight has no applied-flight pin.")
            if not re.fullmatch(r"[0-9a-f]{40}", sha or ""):
                raise PackageError("The published flight has no immutable team commit.")
            records[region] = {
                "region": region, "sha": sha,
                "flights": {"v21": {"run_id": _token(pin["run_id"], "run ID"),
                                     "revision": _token(pin["revision"], "revision")}},
                "finished_at": finished_at,
            }
    if missing := wanted - records.keys():
        raise PackageError(f"No completed published flight for {len(missing)} selected region(s).")
    return [records[region] for region in selected]


def plan_package(repo_root: Path, data_root: Path, queue_db: Path,
                 selection_file: Path | None = None,
                 versions_root: Path | None = None) -> PackagePlan:
    repo_root, data_root = repo_root.resolve(), data_root.resolve()
    selection_file = selection_file or repo_root / "nicegui_dashboard/data/region_selection.json"
    versions_root = (versions_root or data_root.parent / "team-update/versions").resolve()
    selection = _json(selection_file)
    selected = selection.get("selected_regions", [])
    if not isinstance(selected, list) or not all(isinstance(x, str) for x in selected):
        raise PackageError("The region selection is invalid.")
    records = latest_records(queue_db, selected)
    files: dict[str, CopyFile] = {}
    pins: dict[tuple[str, str], dict[str, str]] = {}
    missing_sidecars = dict.fromkeys(SIDECARS, 0)

    def add(source_root: Path, relative: str, destination: str, category: str,
            expected: str | None = None, expected_size: int | None = None):
        source = _safe_file(source_root, relative)
        destination = str(_relative(destination))
        size = source.stat().st_size
        if expected_size is not None and size != expected_size:
            raise PackageError(f"Artifact size changed: {destination}")
        item = CopyFile(source, destination, category, size, expected)
        if destination in files and files[destination] != item:
            raise PackageError(f"Conflicting package inputs: {destination}")
        files[destination] = item

    def bundle(pin: dict[str, str], region: str, sha: str, applied: bool,
               expected_manifest: str | None = None) -> dict[str, Any]:
        run_id = _token(pin["run_id"], "run ID")
        revision = _token(pin["revision"], "revision")
        relative = f"bundles/{run_id}/{revision}"
        root = data_root / relative
        manifest_path = _safe_file(data_root, relative + "/manifest.json")
        manifest_hash = _hash(manifest_path)
        ready = _json(_safe_file(data_root, relative + "/READY"))
        if ready.get("manifest_sha256") != manifest_hash or (expected_manifest and expected_manifest != manifest_hash):
            raise PackageError("A pinned bundle's READY or paired manifest hash does not match.")
        manifest = _json(manifest_path)
        if (manifest.get("run_id") != run_id or manifest.get("bundle_revision") != revision
                or manifest.get("region") != region or manifest.get("team_commit") != sha):
            raise PackageError("A pinned flight's identity does not match its publication record.")
        if applied and not isinstance(manifest.get("team_model_profile"), dict):
            raise PackageError("The applied flight lacks its embedded model profile; Git fallback is not portable.")
        artifacts = manifest.get("artifacts", {})
        if not isinstance(artifacts, dict) or not artifacts:
            raise PackageError("A pinned flight lacks its artifact inventory.")
        for name, specification in artifacts.items():
            name = str(_relative(name))
            add(root, name, f"data/results/{relative}/{name}", "bundles",
                specification["sha256"], specification["size_bytes"])
        # Preserve any additional bundle records, including future embedded telemetry.
        for source in sorted(root.rglob("*")):
            if source.is_symlink() or (hasattr(source, "is_junction") and source.is_junction()):
                raise PackageError("A pinned bundle contains a linked input.")
            if source.is_file():
                name = source.relative_to(root).as_posix()
                if name not in artifacts:
                    add(root, name, f"data/results/{relative}/{name}", "bundles",
                        manifest_hash if name == "manifest.json" else None)
        pins[(run_id, revision)] = {"run_id": run_id, "revision": revision,
                                    "manifest_sha256": manifest_hash, "region": region,
                                    "mode": "applied" if applied else "nominal"}
        for sidecar in SIDECARS:
            name = f"{sidecar}/{run_id}/{revision}.json"
            if (data_root / name).is_file():
                add(data_root, name, f"data/results/{name}", "sidecars")
            else:
                missing_sidecars[sidecar] += 1
        return manifest

    for record in records:
        manifest = bundle(record["flights"]["v21"], record["region"], record["sha"], True)
        nominal = manifest.get("nominal_replay", {})
        if not nominal.get("run_id") or not nominal.get("revision") or not nominal.get("manifest_sha256"):
            raise PackageError("An applied flight lacks its exact nominal comparison replay.")
        bundle(nominal, record["region"], record["sha"], False, nominal["manifest_sha256"])
        record["flights"]["nominal"] = {"run_id": nominal["run_id"], "revision": nominal["revision"]}

    generated = {
        "data/results/viewer-catalog.json": _json_bytes({"schema_version": 1, "records": records}),
        "settings.local.json": _json_bytes({
            "UAV_SHARED_S": "data/" + HTML_SOURCES[0], "UAV_SHARED_B": "data/" + HTML_SOURCES[1],
            "UAV_DATA_ROOT": "data/results", "UAV_READ_ONLY": True,
        }),
        "requirements.txt": b"-r nicegui_dashboard/requirements.txt\n",
    }
    for sha in sorted({record["sha"] for record in records}):
        snapshot = versions_root / sha
        if _json(_safe_file(snapshot, "snapshot.json")).get("sha") != sha:
            raise PackageError("The evaluator snapshot commit does not match the selected flight.")
        # Only the immutable identity is required here. Original snapshot metadata
        # contains this PC's private absolute paths and is deliberately not copied.
        generated[f"data/team-update/versions/{sha}/snapshot.json"] = _json_bytes({
            "sha": sha, "purpose": "read-only native evaluation rules",
        })
        for name in EVALUATOR_SOURCES:
            add(snapshot / "code", name, f"data/team-update/versions/{sha}/code/{name}", "evaluation_rules")

    for name in HTML_SOURCES:
        add(repo_root / "data", name, f"data/{name}", "source_html")
    for package in ("nicegui_dashboard", "result_service"):
        package_root = repo_root / package
        for source in sorted(package_root.rglob("*")):
            relative = source.relative_to(repo_root)
            if any(p in EXCLUDED_DIRS or p.startswith(".venv") for p in relative.parts):
                continue
            if source.is_file() and source.suffix.lower() in SOURCE_EXTENSIONS:
                if source.name.startswith(".env") or source.name == "settings.local.json":
                    continue
                add(repo_root, relative.as_posix(), relative.as_posix(), "application_source")
    if not any(f.destination == "result_service/dashboard_service/registry.py" for f in files.values()):
        raise PackageError("The bundled result service source is missing.")
    for name in ("Open-Viewer.cmd", "Stop-Sharing.cmd"):
        if (repo_root / name).is_file():
            add(repo_root, name, name, "application_source")
    for name in ("share_site/index.html", "share_site/hosts.json"):
        if (repo_root / name).is_file():
            add(repo_root, name, name, "application_source")
    # Source copies are deliberately last. No research runtime, Git data, queue DB,
    # old result revisions, local settings or virtual environment is traversed.
    ordered = sorted(files.values(), key=lambda f: (f.category == "application_source", f.destination))
    return PackagePlan(ordered, generated, records, list(pins.values()), missing_sidecars)


def _copy_hashed(item: CopyFile, destination: Path) -> dict[str, Any]:
    before = item.source.stat()
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    with item.source.open("rb") as source, destination.open("xb") as target:
        while chunk := source.read(4 * 1024 * 1024):
            digest.update(chunk)
            target.write(chunk)
    after = item.source.stat()
    checksum = digest.hexdigest()
    if (before.st_size != item.size or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns
            or (item.expected_sha256 and checksum != item.expected_sha256)):
        raise PackageError(f"The source changed or failed its checksum: {item.destination}")
    return {"path": item.destination, "bytes": after.st_size, "sha256": checksum,
            "category": item.category}


def _write_manifest(output: Path, entries: list[dict[str, Any]], metadata: dict[str, Any]) -> Path:
    path = output / MANIFEST
    content = {"schema_version": 1, "created_at": datetime.now(timezone.utc).isoformat(),
               "purpose": "Windows results viewing and sharing only", "read_only": True,
               "inventory": metadata, "files": sorted(entries, key=lambda x: x["path"])}
    path.write_bytes(_json_bytes(content))
    return path


def build_package(plan: PackagePlan, output: Path) -> Path:
    """Copy and hash once; never hardlink or change the original scientific data."""
    output = output.resolve()
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise PackageError("The staging destination must be empty; no existing files are overwritten.")
    for item in plan.files:
        if output == item.source or output.is_relative_to(item.source.parent):
            raise PackageError("The staging destination overlaps a source input.")
    output.mkdir(parents=True, exist_ok=True)
    entries = [_copy_hashed(item, output / item.destination) for item in plan.files]
    for name, content in plan.generated.items():
        destination = output / str(_relative(name))
        destination.parent.mkdir(parents=True, exist_ok=True)
        with destination.open("xb") as stream:
            stream.write(content)
        entries.append({"path": name, "bytes": len(content),
                        "sha256": hashlib.sha256(content).hexdigest(), "category": "portable_configuration"})
    return _write_manifest(output, entries, plan.summary())


def refresh_integrity_manifest(output: Path) -> Path:
    """Record final launchers/runtime additions; no private source paths are stored."""
    output = output.resolve()
    previous = _json(_safe_file(output, MANIFEST))
    entries = []
    for source in sorted(output.rglob("*")):
        if source.is_symlink() or (hasattr(source, "is_junction") and source.is_junction()):
            raise PackageError("A completed package must not contain filesystem links.")
        if source.is_file() and source.name != MANIFEST:
            name = source.relative_to(output).as_posix()
            entries.append({"path": name, "bytes": source.stat().st_size,
                            "sha256": _hash(source), "category": "packaged_file"})
    return _write_manifest(output, entries, previous["inventory"])


def verify_package(output: Path) -> dict[str, int]:
    output = output.resolve()
    manifest = _json(_safe_file(output, MANIFEST))
    expected = set()
    total = 0
    for item in manifest["files"]:
        name = str(_relative(item["path"]))
        if name in expected:
            raise PackageError("The package inventory contains a duplicate path.")
        expected.add(name)
        path = _safe_file(output, name)
        if path.stat().st_size != item["bytes"] or _hash(path) != item["sha256"]:
            raise PackageError(f"Package checksum failed: {name}")
        total += item["bytes"]
    actual = {p.relative_to(output).as_posix() for p in output.rglob("*") if p.is_file() and p.name != MANIFEST}
    if actual != expected:
        raise PackageError("The package has files missing from its integrity inventory.")
    return {"files": len(expected), "bytes": total}


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--data-root", required=True, type=Path)
    parser.add_argument("--queue-db", required=True, type=Path)
    parser.add_argument("--selection", type=Path)
    parser.add_argument("--versions-root", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    if not args.dry_run and args.output is None:
        parser.error("--output is required unless --dry-run is used")
    plan = plan_package(args.repo_root, args.data_root, args.queue_db, args.selection, args.versions_root)
    print(json.dumps(plan.summary(), ensure_ascii=True, indent=2))
    if not args.dry_run:
        build_package(plan, args.output)
        print("Results viewer package staged successfully.")


if __name__ == "__main__":
    main()
