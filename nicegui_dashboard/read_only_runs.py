"""Open exported flight pins without a simulator checkout or a mutable job queue."""
from copy import deepcopy
from pathlib import Path
import re

from result_service.dashboard_contract.validation import confined, read_json, sha256


ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
SHA = re.compile(r"[0-9a-f]{40}")


class ReadOnlyRuns:
    """The export's ordered records are the only current/history flight source.

    ``viewer-catalog.json`` has ``schema_version: 1`` and a ``records`` list.
    Each record has region, sha, flights.v21.{run_id,revision}, finished_at.
    Records for the same region are newest first, as in TeamUpdates.history.
    The catalog is checked once on startup; sealed files are checked when read.
    """

    read_only = True

    def __init__(self, output_root):
        self.output_root = Path(output_root).resolve()
        path = confined(self.output_root, "viewer-catalog.json")
        catalog = read_json(path)
        if (not isinstance(catalog, dict) or type(catalog.get("schema_version")) is not int
                or catalog["schema_version"] != 1 or not isinstance(catalog.get("records"), list)
                or not catalog["records"]):
            raise ValueError("결과 보기용 비행 목록의 형식을 확인할 수 없습니다.")
        self._records = {}
        pins = set()
        for raw in catalog["records"]:
            if not isinstance(raw, dict):
                raise ValueError("결과 보기용 비행 기록의 형식이 다릅니다.")
            region, commit, flights = raw.get("region"), raw.get("sha"), raw.get("flights")
            if (not isinstance(region, str) or not ID.fullmatch(region)
                    or not isinstance(commit, str) or not SHA.fullmatch(commit)
                    or not self._available(flights, region, commit)):
                raise ValueError(f"결과 보기용 비행 기록을 확인할 수 없습니다: {region}")
            pin = (flights["v21"]["run_id"], flights["v21"]["revision"])
            if pin in pins:
                raise ValueError("결과 보기용 비행 목록에 중복 기록이 있습니다.")
            pins.add(pin)
            self._records.setdefault(region, []).append(deepcopy(raw))
        commits = {rows[0]["sha"] for rows in self._records.values()}
        self.commit = next(iter(commits)) if len(commits) == 1 else None

    def _available(self, flights, region, commit):
        # Match the normal queue's sealed identity and artifact-size checks.
        if not isinstance(flights, dict) or "v21" not in flights:
            return False
        for pair in flights.values():
            if not isinstance(pair, dict) or not all(isinstance(pair.get(k), str) and ID.fullmatch(pair[k])
                                                     for k in ("run_id", "revision")):
                return False
            try:
                root = confined(self.output_root, Path("bundles") / pair["run_id"] / pair["revision"], must_exist=False)
                ready = read_json(confined(root, "READY"), 4096)
                path = confined(root, "manifest.json")
                manifest = read_json(path)
                if not isinstance(ready, dict) or ready.get("manifest_sha256") != sha256(path):
                    return False
                identity = dict(run_id=pair["run_id"], bundle_revision=pair["revision"],
                                region=region, team_commit=commit)
                if not isinstance(manifest, dict) or any(manifest.get(k) != v for k, v in identity.items()):
                    return False
                artifacts = manifest.get("artifacts")
                if not isinstance(artifacts, dict) or not {"scene.json", "data.sqlite"} <= artifacts.keys():
                    return False
                for name, reference in artifacts.items():
                    if not isinstance(reference, dict) or type(reference.get("size_bytes")) is not int:
                        return False
                    if confined(root, name).stat().st_size != reference["size_bytes"]:
                        return False
            except (OSError, ValueError, TypeError, KeyError):
                return False
        return True

    def history(self, region):
        rows = self._records.get(region, [])
        for row in rows:
            if not self._available(row["flights"], region, row["sha"]):
                raise ValueError(f"복사된 비행 파일을 확인할 수 없습니다: {region}")
        return deepcopy(rows)

    def current(self, region):
        return next(iter(self.history(region)), None)

    def status(self, region):
        row = self.current(region)
        return {"state": "completed" if row else "idle", "region": region,
                "sha": row["sha"] if row else "", "phase": "published" if row else "",
                "message": "저장된 결과 보기", "flights": row["flights"] if row else None}

    def batch(self):
        return None

    def coverage(self, sha, *, refresh=False):
        return {region: {"eligible": False, "reason": "결과 보기·공유 모드입니다."}
                for region in self._records}

    def _reject(self, *args, **kwargs):
        raise RuntimeError("결과 보기·공유 모드에서는 새 계산이나 팀 코드 갱신을 실행할 수 없습니다.")

    start = start_many = retry = cancel = resume_demo_regions = run_worker = _reject


class ReadOnlyCodeState:
    """Expose only the exported revision; never consult Git or fetch code."""

    read_only = True
    syncing = False
    generation = 0

    def __init__(self, commit):
        self.commit = commit

    def subscribe(self, callback):
        # An immutable exported catalog never generates source-update events.
        pass

    async def sync(self):
        raise RuntimeError("결과 보기·공유 모드에서는 팀 코드를 갱신할 수 없습니다.")
