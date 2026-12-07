"""Pinned observations of command-dependent execution, separate from research results."""
from copy import deepcopy
from contextlib import closing
import json
import math
from pathlib import Path
import sqlite3
import zlib

from result_service.dashboard_contract.validation import canonical_hash, confined, read_json, sha256
from .team_operations import embedded_identity, identity_for

SOURCE = "native_execution_counterfactual"


def execution_path(output_root, rid, revision):
    return confined(Path(output_root).resolve(), Path("flight_corrections") / rid / (revision + ".json"),
                    must_exist=False)


def payload_digest(data):
    return canonical_hash({k: v for k, v in data.items() if k != "payload_sha256"})


def _events(bundle):
    with closing(sqlite3.connect((Path(bundle) / "data.sqlite").resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        return [json.loads(blob if isinstance(blob, str) else zlib.decompress(blob)) for (blob,) in
                db.execute("SELECT payload FROM events WHERE type IN ('intervention','applied_command') ORDER BY start_s,event_id")]


def _normalise(recording, events):
    if recording.get("schema_version") != 1 or recording.get("source") != SOURCE:
        raise ValueError("보정 실행 관측의 출처를 확인할 수 없습니다.")
    requests = {(e["related_uav_ids"][0], round(e["source_detail"]["published_s"], 6)): e
                for e in events if e["type"] == "intervention" and "published_s" in e.get("source_detail", {})}
    receipts = {(e["related_uav_ids"][0], round(e["start_s"], 6)): e
                for e in events if e["type"] == "applied_command"}
    segments = []
    for original in recording.get("segments", []):
        item = deepcopy(original)
        item.setdefault("proof", item.get("referenceproof", {}))
        if item.get("complete") is False:
            item["end_s"] = None
        receipt = receipts.get((item.get("drone_id"), round(item.get("received_s", -1), 6)))
        request = requests.get((item.get("drone_id"), round(receipt.get("source_command_s", -1), 6))) if receipt else None
        if receipt and request is None:
            # The native broadcaster can republish the unchanged request after
            # its first publication. Match the latest request at that actual
            # broadcast time, never an arbitrary older matching vector.
            broadcast = receipt.get("source_command_s", -1)
            candidates = [event for (drone, published), event in requests.items()
                          if drone == item.get("drone_id") and published <= broadcast]
            request = max(candidates, key=lambda e: e["source_detail"]["published_s"], default=None)
        if (not receipt or not request or item.get("offset_index") != receipt.get("offset_index")
                or request["source_detail"].get("new_offset") != receipt.get("offset_xy_m")):
            raise ValueError("실제 이동의 보정 명령 수신 기록을 원 비행과 대조할 수 없습니다.")
        item.update(command_s=request["start_s"], command_id=request["id"], receipt_id=receipt["id"],
                    source=SOURCE)
        segments.append(item)
    return segments


def validate_execution(data, manifest, identity):
    if (not isinstance(data, dict) or data.get("schema_version") != 1 or data.get("status") != "available"
            or data.get("source") != SOURCE or data.get("identity") != identity
            or data.get("payload_sha256") != payload_digest(data)):
        raise ValueError("보정 실행 이동 기록의 실행·버전·검사값이 다릅니다.")
    fleet = {node["id"] for node in manifest["fleet"] if node["role"] == "relay"}
    limit = manifest["simulation_end_s"]
    seen = set()
    for segment in data.get("segments", []):
        sid = segment.get("id")
        start, end = segment.get("start_s"), segment.get("end_s")
        received, command = segment.get("received_s"), segment.get("command_s")
        proof = segment.get("proof", {})
        if (not isinstance(sid, str) or sid in seen or segment.get("drone_id") not in fleet
                or segment.get("source") != SOURCE
                or not all(type(t) in (int, float) and math.isfinite(t) for t in (start, received, command))
                or not 0 <= command <= received <= start <= limit
                or (end is not None and (type(end) not in (int, float) or not start < end <= limit))
                or type(proof.get("actual_end_node")) is not int
                or type(proof.get("reference_end_node")) is not int
                or proof["actual_end_node"] == proof["reference_end_node"]):
            raise ValueError("보정에 따라 달라진 실제 실행 구간의 증거를 확인할 수 없습니다.")
        seen.add(sid)
        points = segment.get("points", [])
        previous = None
        if len(points) < 2:
            raise ValueError("보정 실행 구간의 실제 위치 표본이 부족합니다.")
        for point in points:
            values = [point.get(k) for k in ("time_s", "x", "y", "z")]
            if (not all(type(v) in (int, float) and math.isfinite(v) for v in values)
                    or not start <= values[0] <= (end if end is not None else limit)
                    or previous is not None and not previous < values[0]):
                raise ValueError("보정 실행 위치의 좌표 또는 시각 순서가 올바르지 않습니다.")
            previous = values[0]
        if points[0]["time_s"] != start or (end is not None and points[-1]["time_s"] != end):
            raise ValueError("보정 실행 구간의 시작·끝과 위치 표본이 다릅니다.")
    if not data.get("verification", {}).get("algorithm_unchanged"):
        raise ValueError("기존 알고리즘 보존 확인이 없는 보정 실행 기록입니다.")
    return data


def _payload(manifest, recording, events, identity, verification):
    result = dict(schema_version=1, status="available", source=SOURCE, identity=identity,
                  segments=_normalise(recording, events), verification=verification)
    result["payload_sha256"] = payload_digest(result)
    return validate_execution(result, manifest, identity)


def store_execution(bundle, manifest, row, arrays):
    recording = row.get("_correction_execution_recording")
    if recording is None:
        return
    path = Path(bundle) / "correction_execution.json"
    data = _payload(manifest, recording, _events(bundle), embedded_identity(manifest),
                    dict(algorithm_unchanged=True, method="passive_native_execution_observer"))
    from .team_capture import write_result
    write_result(path, data)
    manifest["artifacts"][path.name] = dict(sha256=sha256(path), size_bytes=path.stat().st_size)
    manifest["correction_execution"] = dict(artifact=path.name, schema_version=1, source=SOURCE)


def write_execution(output_root, manifest, recording, verification):
    """Attach replay-verified observations without modifying the sealed flight."""
    if (verification.get("positions_equal") is not True or verification.get("algorithm_unchanged") is not True):
        raise ValueError("원 비행 위치와 대조되지 않은 보정 실행 기록은 연결하지 않습니다.")
    root = Path(output_root).resolve()
    bundle = root / "bundles" / manifest["run_id"] / manifest["bundle_revision"]
    for name, original in verification.get("original_sha256", {}).items():
        if name not in {"manifest.json", "data.sqlite", "scene.json", "READY"} or sha256(confined(bundle, name)) != original:
            raise ValueError("보정 실행 관측 이후 원 비행 파일이 바뀌어 기록을 연결하지 않습니다.")
    identity = identity_for(root, manifest)
    result = _payload(manifest, recording, _events(bundle), identity, verification)
    from .team_capture import write_result
    target = execution_path(root, manifest["run_id"], manifest["bundle_revision"])
    write_result(target, result)
    return target


def load_execution(bundle, manifest):
    bundle = Path(bundle).resolve()
    root = bundle.parents[2]
    descriptor = manifest.get("correction_execution")
    if descriptor is not None:
        if descriptor != dict(artifact="correction_execution.json", schema_version=1, source=SOURCE):
            raise ValueError("보정 실행 기록의 형식이 지원되는 계약과 다릅니다.")
        path = confined(bundle, descriptor["artifact"])
        artifact = manifest.get("artifacts", {}).get(path.name)
        if not artifact or path.stat().st_size != artifact["size_bytes"] or sha256(path) != artifact["sha256"]:
            raise ValueError("보정 실행 기록의 원본 검사값이 다릅니다.")
        return validate_execution(read_json(path), manifest, embedded_identity(manifest))
    path = execution_path(root, manifest["run_id"], manifest["bundle_revision"])
    if not path.is_file():
        return dict(schema_version=1, status="not_recorded", segments=[],
                    message="이 비행의 보정 실행 이동 기록이 없습니다.")
    return validate_execution(read_json(path), manifest, identity_for(root, manifest))


def execution_stamp(bundle):
    bundle = Path(bundle).resolve()
    path = execution_path(bundle.parents[2], bundle.parent.name, bundle.name)
    return (path.stat().st_mtime_ns, path.stat().st_size) if path.is_file() else None
