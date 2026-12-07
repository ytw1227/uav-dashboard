"""Replay immutable navigation inputs without running a policy, RF or packet simulation.

The original navigator receives the original placement, offset deliveries and
recorded callback answers. Nothing is published unless every saved position,
altitude and operation sample is reproduced exactly in its stored precision.
"""
from contextlib import closing
from copy import copy
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import sys
import time
import zlib


def _unpack(blob):
    return json.loads(blob if isinstance(blob, str) else zlib.decompress(blob))


class RecordedChecks:
    """Return only an exactly matching recorded native callback answer."""

    def __init__(self, rows):
        self.rows = rows
        self.cursor = 0

    def _take(self, kind, now, relay, key, value):
        if self.cursor >= len(self.rows):
            raise ValueError("원본에 없는 항법 확인을 요청해 이동 기록을 연결하지 않습니다.")
        row = self.rows[self.cursor]
        if (row.get("kind") != kind or row.get("relay") != int(relay)
                or not math.isclose(row.get("time_s", -1), float(now), abs_tol=1e-7, rel_tol=0)
                or not math.isclose(row.get(key, -1), float(value), abs_tol=1e-7, rel_tol=0)
                or type(row.get("passed")) is not bool):
            raise ValueError("재생 항법 확인 순서·시각·대상이 원본과 다릅니다.")
        self.cursor += 1
        return row["passed"]

    def confirm(self, now, since, relay):
        return self._take("confirmation", now, relay, "since_s", since)

    def descent_safe(self, now, relay, target):
        return self._take("descent_safe", now, relay, "target_m", target)

    def complete(self):
        if self.cursor != len(self.rows):
            raise ValueError("원본 항법 확인 기록을 모두 소비하지 못했습니다.")


def _read_inputs(bundle):
    uri = (Path(bundle) / "data.sqlite").resolve().as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        positions = [(float(t), _unpack(blob)) for t, blob in db.execute(
            "SELECT time_s,payload FROM positions ORDER BY time_s")]
        receipts = [_unpack(blob) for (blob,) in db.execute(
            "SELECT payload FROM events WHERE type='applied_command' ORDER BY start_s,event_id")]
    return positions, receipts


def _same_sample(actual, expected):
    # These optional fields are added only by the supplemental display service.
    for key, value in actual.items():
        other = expected.get(key)
        if isinstance(value, float):
            if not isinstance(other, (float, int)) or not math.isclose(value, other, abs_tol=1e-7, rel_tol=0):
                return False
        elif isinstance(value, list):
            # Height arrays are stored in float32, as in the original positions.
            import numpy as np
            if not np.array_equal(np.asarray(value, np.float32), np.asarray(other, np.float32)):
                return False
        elif value != other:
            return False
    return True


def replay_navigation(bundle, manifest, operations, code, core, *, observe=True):
    """Return verified execution observations from the original navigation only."""
    import numpy as np
    from .team_operations_probe import progress_sample
    from .team_entry import planned_map
    from .team_runtime import native_path

    bundle, code, core = Path(bundle).resolve(), native_path(code), Path(core).resolve()
    marker = json.loads((code.parent / "snapshot.json").read_text(encoding="utf8"))
    if (marker.get("sha") != manifest["team_commit"]
            or Path(marker.get("release_root", "")).resolve() != core
            or manifest.get("controller") != "halfsec_planned_eight"
            or manifest.get("mode") == "nominal"):
        raise ValueError("원래 비행의 코드·연구 자료·항법 버전을 확인할 수 없습니다.")
    spec = manifest["source_identity"]["spec"]
    catalog = json.loads((core / "dashboard_execution/selected_maps.json").read_text(encoding="utf8"))
    cards = [row for row in catalog["maps"] if row["key"] == manifest["region"]]
    if len(cards) != 1 or cards[0]["sha256"] != manifest["map_hash"]:
        raise ValueError("이동 재생의 지도와 원 비행 지도가 다릅니다.")
    plan = operations["plan"]
    if (plan["region"], plan["direction"], plan["map_sha256"]) != (
            manifest["region"], spec["direction"], manifest["map_hash"]):
        raise ValueError("저장된 배치안과 원 비행의 지도가 다릅니다.")
    positions, receipts = _read_inputs(bundle)
    by_time = {round(t * 10): row for t, row in positions}
    progress = {round(row["time_s"] * 10): row for row in operations["progress"]}
    ticks = round(manifest["simulation_end_s"] * 10)
    if not positions or positions[0][0] != 0 or positions[-1][0] != manifest["simulation_end_s"]:
        raise ValueError("원 비행의 처음·마지막 위치 기록이 없습니다.")
    commands = {}
    for receipt in receipts:
        tick = round(receipt["start_s"] * 10)
        if abs(tick / 10 - receipt["start_s"]) > 1e-7:
            raise ValueError("저장된 명령 수신 시각이 항법 시계와 다릅니다.")
        commands.setdefault(tick, []).append(receipt)
    checks = RecordedChecks(operations["checks"])
    started = time.monotonic()
    original_cwd = Path.cwd()
    sys.path.insert(0, str(code))
    os.chdir(code)
    try:
        from run_latest_final_v1 import activate_latest
        activate_latest()
        from fast_halfsec import context
        from final_v1.halfsec_main import submission
        from final_v1.halfsec_main.navigation_pass import PassCity
        from final_v1.halfsec_main.planned_eight_motion import HeightWindow

        with planned_map(submission, context, spec, core, cards[0], False):
            with submission.map_registry(spec["region"]):
                # scene_for reads the registered city and its existing survey cache.
                # It does not call plan_for, load_model, geometry or a radio engine.
                raw_city, scenario, fleet, survey, _ = submission.planned_eight.scene_for(
                    spec["region"], spec["direction"])
            city = copy(raw_city)
            city._cooperative_scenario = scenario
            survey = submission.planned_eight.station_survey(city, fleet, survey, plan["station"])
            city = PassCity(city)
            nav = submission.SubmissionNavigator(city, fleet.ns, survey,
                [HeightWindow(**row) for row in plan["windows"]], checks.confirm, checks.descent_safe)
            observer = None
            if observe:
                from .team_correction_probe import CorrectionExecutionProbe
                observer = CorrectionExecutionProbe()
                observer.attach(nav)
            offsets = np.zeros(fleet.n - fleet.ns, np.int32)
            checked = operation_samples = 0
            for tick in range(ticks + 1):
                now = tick / 10
                # MAX_MISSION expires after the last integration without update(end).
                terminal = tick == ticks and progress.get(tick, {}).get("terminal_snapshot", False)
                if not terminal:
                    nav.update(now)
                if tick in by_time:
                    saved = by_time[tick]["uavs"]
                    xy, _ = nav.motion.positions()
                    expected_xy = np.asarray([[n["x"], n["y"]] for n in saved], np.float32)
                    expected_z = np.asarray([n["z"] for n in saved], np.float32)
                    if (not np.array_equal(np.asarray(xy, np.float32), expected_xy)
                            or not np.array_equal(np.asarray(nav.heights, np.float32), expected_z)):
                        raise ValueError(f"원 비행과 {now:g}초의 실제 위치·고도가 달라 기록을 연결하지 않습니다.")
                    checked += 1
                if tick in progress:
                    if not _same_sample(progress_sample(nav, now), progress[tick]):
                        raise ValueError(f"원 비행과 {now:g}초의 운용 상태가 다릅니다.")
                    operation_samples += 1
                if tick == ticks:
                    break
                for receipt in commands.get(tick, []):
                    relay = int(receipt["related_uav_ids"][0].split("-")[-1])
                    if not fleet.ns <= relay < fleet.n:
                        raise ValueError("명령을 수신한 중계기의 식별값이 다릅니다.")
                    offsets[relay - fleet.ns] = int(receipt["offset_index"])
                nav.step(offsets)
                if tick and tick % 10000 == 0:
                    print(json.dumps(dict(stage="navigation_replay", region=manifest["region"],
                                          simulation_time_s=now)), flush=True)
            checks.complete()
            if checked != len(positions) or operation_samples != len(progress):
                raise ValueError("원 비행의 위치·운용 표본을 모두 검증하지 못했습니다.")
            recording = observer.recording(end_time_s=manifest["simulation_end_s"]) if observer else None
            return dict(recording=recording, verification=dict(
                method="native navigation replay with original deliveries and recorded callback answers",
                positions_exact=True, positions_equal=True, algorithm_unchanged=True,
                altitude_exact=True, operation_samples_exact=True,
                position_samples=checked, operation_samples=operation_samples,
                callback_answers=checks.cursor, original_bundle_unchanged=True,
                policy_executed=False, rf_executed=False, packet_simulation_executed=False,
                wall_s=round(time.monotonic() - started, 3)))
    finally:
        os.chdir(original_cwd)


def _digest(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def backfill_execution(output_root, rid, revision, *, code=None, core=None, retain=None, force=False):
    """Publish only a replay-verified supplemental record, preserving the flight."""
    from result_service.dashboard_contract.validation import validate_bundle
    from .team_capture import write_result
    from .team_correction_record import execution_path, load_execution, write_execution
    from .team_operations import load_operations
    from .team_runtime import execution_cache_lock, file_lock

    root = Path(output_root).resolve()
    target = execution_path(root, rid, revision)
    bundle = root / "bundles" / rid / revision
    with file_lock(target.with_suffix(".lock"), wait=True):
        manifest = validate_bundle(bundle)
        existing = load_execution(bundle, manifest)
        if existing.get("status") == "available" and not force:
            return dict(status="already_recorded", path=str(target), segments=len(existing["segments"]))
        operations = load_operations(root, manifest)
        if operations.get("status") != "available":
            raise ValueError("원래 비행의 항법 확인 응답·배치 기록이 없어 이동을 추정하지 않습니다.")
        if code is None:
            code = root.parent / "team-update" / "versions" / manifest["team_commit"] / "code"
        code = Path(code).resolve()
        if core is None:
            core = json.loads((code.parent / "snapshot.json").read_text(encoding="utf8"))["release_root"]
        originals = {name: _digest(bundle / name) for name in ("manifest.json", "data.sqlite", "scene.json", "READY")}
        with execution_cache_lock(code, manifest["region"]) as acquired:
            if not acquired:
                raise ValueError("같은 지도 캐시를 사용하는 이동 관측이 진행 중입니다.")
            result = replay_navigation(bundle, manifest, operations, code, core)
        if any(_digest(bundle / name) != value for name, value in originals.items()):
            raise ValueError("이동 관측 도중 원 비행 파일이 달라져 기록을 연결하지 않습니다.")
        result["verification"]["original_sha256"] = originals
        if retain is not None:
            write_result(Path(retain), result)
        target = write_execution(root, manifest, result["recording"], result["verification"])
        verified = load_execution(bundle, manifest)
        return dict(status="recorded", path=str(target), segments=len(verified["segments"]),
                    verification=result["verification"])


def main():
    for key in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
        os.environ[key] = "1"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-root", type=Path, required=True)
    parser.add_argument("--pin", nargs=2, required=True, metavar=("RUN", "REVISION"))
    parser.add_argument("--code", type=Path)
    parser.add_argument("--core", type=Path)
    parser.add_argument("--retain", type=Path, help="Save the verified observation for review")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()
    print(json.dumps(backfill_execution(args.output_root, *args.pin, code=args.code, core=args.core,
                                        retain=args.retain, force=args.force), ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
