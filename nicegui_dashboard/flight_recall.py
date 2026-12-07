"""Causal event recall for the same immutable flight shown on the map.

This module reads existing records only. It never invokes a model or simulator.
The unrelated warm-reference regional evaluation is intentionally not read.
"""
from base64 import b64decode
from bisect import bisect_right
from contextlib import closing
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import sqlite3
import struct
import zlib

from .flight_recall_rules import load_native_rules
from .flight_recall_numeric import AP_ADAPTER_VERSION


EVALUATION_VERSION = "same-flight-native-final-ap-1"


def _json(value):
    return json.loads(zlib.decompress(value) if isinstance(value, bytes) else value)


def _finite(value):
    return type(value) in (float, int) and math.isfinite(value)


def _identity(manifest):
    return dict(run_id=manifest.get("run_id"), revision=manifest.get("bundle_revision"),
                region=manifest.get("region"), team_commit=manifest.get("team_commit"),
                model_sha256=manifest.get("model_sha256"), map_hash=manifest.get("map_hash"))


def _unavailable(manifest, reason, status="unavailable"):
    return dict(schema_version=1, status=status, identity=_identity(manifest),
                duration_s=manifest.get("simulation_end_s"), timeline=[], criteria={}, reason=reason)


def build_recall_timeline(rules, network, scores, score_available, observed_at, graph_available,
                          duration_s, threshold, *, complete=True):
    """Evaluate ordered, complete native inputs and return only state changes.

    Missing score means a *recorded absence of a forecast call*, not missing
    telemetry; the bundle adapter verifies that distinction before calling here.
    RF values describe intervals and qualify only once their complete duration
    is published. Pending onsets can be announced by the earlier graph channel.

    The official algorithm processes alarms chronologically and picks the first
    unmatched onset. Its fixed translated windows have ordered lower and upper
    bounds, so equivalent onset-order processing consumes the earliest eligible
    unused alarm. An earlier onset qualifies/rejects before any later onset;
    future onsets or warnings therefore cannot revise a finalized assignment.
    """
    n = len(network)
    if (not n or any(len(v) != n for v in (scores, score_available, observed_at, graph_available))
            or not math.isclose(n * rules.sample_dt_s, duration_s)):
        raise ValueError("비행과 평가 원본의 시간 범위가 다릅니다.")
    if (any(not _finite(v) for v in (*observed_at, *graph_available, *score_available))
            or any(a > b for a,b in zip(observed_at, observed_at[1:]))
            or any(a > b for a,b in zip(graph_available, graph_available[1:]))
            or any(a > b for a,b in zip(score_available, score_available[1:]))):
        raise ValueError("원본 자료의 공개 시각이 순서대로 기록되지 않았습니다.")
    dt = rules.sample_dt_s
    for k in range(n):
        if (type(network[k]) is not bool or observed_at[k] < (k+1)*dt
                or graph_available[k] < k*dt or graph_available[k] > observed_at[k]
                or score_available[k] != k*dt):
            raise ValueError("원본 관측·판단의 실제 공개 시각을 확인할 수 없습니다.")
        if scores[k] is not None and (not _finite(scores[k]) or not 0 <= scores[k] <= 1):
            raise ValueError("전체망 모델의 원본 판단값이 올바르지 않습니다.")
    frames = [k for k,value in enumerate(scores) if value is not None]
    native = rules.case(network, frames, [scores[k] for k in frames], duration_s)
    official = rules.evaluate(native, threshold)
    native_scores = native["scores"]["joint"]
    above = native_scores >= threshold
    warnings = [float(t) for k,t in enumerate(native["times"]) if above[k] and (not k or not above[k-1])]
    # Raw outage spans include sub-minimum observations so they can be pending
    # before qualification, and disappear once a short outage is rejected.
    spans = []
    first = None
    for k, connected in enumerate([*network, True]):
        if not connected and first is None:
            first = k
        elif connected and first is not None:
            spans.append((first,k))
            first = None
    qualified = {round(float(a),6): (float(a),float(b)) for a,b in rules.cuts(network) if a > 0}
    transitions = {}
    def change(when, kind, event):
        if when <= duration_s:
            transitions.setdefault(float(when), []).append((kind,event))
    for start,stop in spans:
        if start == 0:
            continue  # Native evaluation excludes an initially disconnected run.
        onset = start*dt
        event = dict(start_s=onset, end_s=stop*dt if stop < n else None,
                     qualified_at_s=None, finalized_at_s=None, hit=False,
                     warning_time_s=None, lead_s=None)
        change(graph_available[start], "pending", event)
        if round(onset,6) in qualified:
            required = next((k for k in range(start,stop)
                             if (k+1-start)*dt >= rules.minimum_outage_s-rules.outage_tolerance_s),None)
            if required is None:
                raise ValueError("공식 적격 사건과 단절 지속시간이 다릅니다.")
            known = max(onset+rules.minimum_outage_s, observed_at[required])
            event["qualified_at_s"] = known
            # Official forecast_cases accepts an alarm only when its entire
            # terminal_frames horizon plus one RF sample has been observed.
            # Until the latest possible pre-onset alarm is stable, termination
            # could still remove it from the official result. Keep the event
            # pending rather than consulting the sealed flight's future end.
            maturity = onset-rules.lead_min_s+(rules.terminal_frames+1)*dt
            if complete:
                maturity = min(duration_s,maturity)
            finalized_at = max(known,maturity)
            event["finalized_at_s"] = finalized_at
            change(finalized_at, "qualify", event)
        elif stop < n:
            change(graph_available[stop], "reject", event)
        # An insufficient terminal span remains pending, never a forced miss.
    hits = finalized = pending = 0
    used = set()
    event_log = []
    timeline = []
    latest = None
    def snapshot(when):
        row = dict(time_s=float(when), hits=hits, finalized=finalized, misses=finalized-hits,
                   pending=pending, recall=hits/finalized if finalized else None,
                   status="available" if finalized else "pending" if pending else "no_events")
        if latest is not None:
            row["latest_event"] = {key:latest[key] for key in ("start_s","hit","warning_time_s","lead_s")}
        return row
    timeline.append(snapshot(0.))
    for when, actions in sorted(transitions.items()):
        # The same timestamp can contain a recovery, onset and qualification.
        # Pending before qualification makes zero-length pending states invisible.
        for kind,event in sorted(actions, key=lambda value:(value[0] != "pending",value[1]["start_s"])):
            if kind == "pending":
                pending += 1
            elif kind == "reject":
                pending -= 1
            else:
                pending -= 1
                onset = event["start_s"]
                for index, warning in enumerate(warnings):
                    if index not in used and rules.lead_min_s <= onset-warning < rules.lead_max_s:
                        # Native availability is the exact judgment timestamp;
                        # never credit a retrospective or late-published warning.
                        if warning > when:
                            continue
                        used.add(index)
                        event.update(hit=True, warning_time_s=warning, lead_s=onset-warning)
                        break
                finalized += 1
                hits += int(event["hit"])
                latest = event
                event_log.append(dict(event))
        row = snapshot(when)
        if timeline[-1]["time_s"] == when:
            timeline[-1] = row
        elif {k:v for k,v in row.items() if k != "time_s"} != {k:v for k,v in timeline[-1].items() if k != "time_s"}:
            timeline.append(row)
    # Validate against the actual same-flight native evaluator, never warmref.
    # Partial publication may leave events pending; no equality is asserted then.
    fully_published = all(v <= duration_s for v in observed_at)
    if complete and fully_published and (finalized != official["events"] or hits != official["hits"]):
        raise ValueError("현재 비행의 종료 집계가 동일 원본의 공식 평가와 다릅니다.")
    return timeline, event_log, official


def _snapshot_root(bundle, manifest, code_root):
    if code_root is not None:
        return Path(code_root).resolve()
    version = bundle.parents[3] / "team-update" / "versions" / manifest["team_commit"]
    snapshot = json.loads((version/"snapshot.json").read_text(encoding="utf-8-sig"))
    if snapshot.get("sha") != manifest["team_commit"]:
        raise ValueError("공식 평가 소스와 선택한 비행의 버전이 다릅니다.")
    return version/"code"


def _read_records(bundle, manifest, rules):
    duration = manifest["simulation_end_s"]
    dt = rules.sample_dt_s
    count = round(duration/dt)
    if (manifest.get("capture_version") != "3" or manifest.get("clocks",{}).get("rf_dt_s") != dt
            or manifest.get("clocks",{}).get("decision_dt_s") != dt
            or manifest.get("validation_report",{}).get("counts",{}).get("decisions") != count):
        raise ValueError("원본 예측 호출 유무를 확인할 수 있는 완전한 기록이 없습니다.")
    data_path = bundle/"data.sqlite"
    artifact = manifest["artifacts"]["data.sqlite"]
    if data_path.stat().st_size != artifact["size_bytes"]:
        raise ValueError("현재 비행의 원본 자료 크기가 검사값과 다릅니다.")
    with data_path.open("rb") as stream:
        digest = hashlib.file_digest(stream,"sha256").hexdigest()
    if digest != artifact["sha256"]:
        raise ValueError("현재 비행의 원본 자료가 검사값과 다릅니다.")
    with closing(sqlite3.connect(data_path.as_uri()+"?mode=ro&immutable=1",uri=True)) as db:
        decisions = [(t,_json(payload)) for t,payload in db.execute("SELECT time_s,payload FROM decisions ORDER BY time_s")]
        radio = [(t,start,end,_json(payload)) for t,start,end,payload in db.execute(
            "SELECT time_s,interval_start_s,interval_end_s,payload FROM rf_frames ORDER BY time_s")]
    if len(decisions) != count or len(radio) != count:
        raise ValueError("원본 판단 또는 전체망 관측 기록에 누락된 시각이 있습니다.")
    scores, score_available, network, observed_at, graph_available = [], [], [], [], []
    nr = sum(v["role"] == "relay" for v in manifest["fleet"])
    n = len(manifest["fleet"])
    forecast_calls = 0
    for k, ((time_s,decision),(rf_time,start,end,frame)) in enumerate(zip(decisions,radio,strict=True)):
        when = k*dt
        if (time_s != when or decision.get("decision_time_s") != when or start != when
                or end != when+dt or rf_time != end or frame.get("interval_start_s") != start
                or frame.get("interval_end_s") != end
                or "fleet_score" not in decision or "support_count" not in decision):
            raise ValueError("원본 판단·관측의 시각 또는 점수 기록이 불완전합니다.")
        score = decision["fleet_score"]
        trace = decision.get("pair_f32le")
        support = decision["support_count"]
        if type(support) is not int or support < 0:
            raise ValueError("원본 예측 호출의 관측 마스크를 확인할 수 없습니다.")
        if trace is not None:
            raw = b64decode(trace, validate=True)
            values = [value[0] for value in struct.iter_unpack("<f",raw)]
            if (len(values) != nr*n*4 or not all(math.isfinite(v) for v in values) or score is None):
                raise ValueError("원본 예측 호출이 있으나 공식 평가용 점수 기록이 누락되었습니다.")
            blocks = [values[i:i+4] for i in range(0,len(values),4)]
            if (any(not (all(v == -1. for v in block) or all(0 <= v <= 1 for v in block)) for block in blocks)
                    or sum(all(v >= 0 for v in block) for block in blocks) != support):
                raise ValueError("원본 예측 호출의 관측 마스크와 저장된 예측값이 다릅니다.")
            forecast_calls += 1
        elif score is not None or support != 0:
            raise ValueError("원본 전체망 점수에 대응하는 예측 호출 기록이 없습니다.")
        connected = frame.get("metrics",{}).get("search_connected")
        if connected not in (0,1) or type(connected) not in (bool,int):
            raise ValueError("원본 전체 수색망 연결 기록이 없습니다.")
        scores.append(score)
        score_available.append(decision.get("available_at_s"))
        network.append(bool(connected))
        observed_at.append(frame.get("available_at_s"))
        graph_available.append(frame.get("graph_available_at_s"))
    if not forecast_calls:
        raise ValueError("원본 예측 호출 기록이 없어 경보 0건과 자료 누락을 구분할 수 없습니다.")
    return network,scores,score_available,observed_at,graph_available


def load_flight_recall(bundle, manifest=None, *, code_root=None):
    """Read one pinned flight; all unsupported/missing data has an explicit state."""
    bundle = Path(bundle).resolve()
    try:
        sealed = json.loads((bundle/"manifest.json").read_text(encoding="utf-8-sig"))
        if manifest is not None and manifest != sealed:
            return _unavailable(manifest,"화면과 원본 비행의 버전이 다릅니다.")
        manifest = sealed
        if manifest.get("mode") == "nominal" or manifest.get("controller") == "nominal_no_relocation":
            return _unavailable(manifest,"이 비행에는 예측·탐지 정책이 적용되지 않았습니다.","not_applicable")
        if manifest.get("adapter_id") != "team-halfsec":
            return _unavailable(manifest,"이 비행의 공식 전체망 평가 규칙이 연결되지 않았습니다.")
        ready = json.loads((bundle/"READY").read_text(encoding="utf-8-sig"))
        manifest_hash = hashlib.sha256((bundle/"manifest.json").read_bytes()).hexdigest()
        if ready.get("manifest_sha256") != manifest_hash:
            raise ValueError("선택한 비행의 완료 표시와 원본 버전이 다릅니다.")
        code = _snapshot_root(bundle,manifest,code_root)
        rules = load_native_rules(code)
        # Source hashes participate in the cache: a source update never reuses
        # an evaluation from a different rule definition.
        source_hashes = tuple(sorted(rules.sources.items()))
        stat = (bundle/"data.sqlite").stat()
        return _cached_load(str(bundle),manifest_hash,stat.st_size,stat.st_mtime_ns,
                            str(code),source_hashes,EVALUATION_VERSION,AP_ADAPTER_VERSION)
    except (OSError,ValueError,KeyError,TypeError,AttributeError,SyntaxError,struct.error,sqlite3.Error,zlib.error) as error:
        return _unavailable(manifest or {},str(error))


@lru_cache(maxsize=16)
def _cached_load(bundle_str,manifest_hash,data_size,data_mtime,code_root,source_hashes,
                 evaluation_version,ap_adapter_version):
    bundle = Path(bundle_str)
    manifest = json.loads((bundle/"manifest.json").read_text(encoding="utf-8-sig"))
    try:
        rules = load_native_rules(code_root)
        if tuple(sorted(rules.sources.items())) != source_hashes:
            raise ValueError("공식 평가 소스가 읽는 동안 변경되었습니다.")
        threshold = manifest.get("model_threshold")
        if not _finite(threshold) or not 0 <= threshold <= 1:
            raise ValueError("이 비행에 실제 적용한 경보 기준이 없습니다.")
        records = _read_records(bundle,manifest,rules)
        timeline, events, official = build_recall_timeline(rules,*records,manifest["simulation_end_s"],threshold)
        # Final forecast performance concerns this same applied flight. It is
        # separate from the causal replay state, and never reads warm-reference
        # regional_evaluation.json or calls a model to manufacture new scores.
        network,scores,*_ = records
        frames = [k for k,score in enumerate(scores) if score is not None]
        case = rules.case(network,frames,[scores[k] for k in frames],manifest["simulation_end_s"])
        final = rules.evaluate(case,threshold,with_ap=True)
        if any(final.get(key) != value for key,value in official.items()):
            raise ValueError("AP 보강 평가가 현재 비행의 기존 공식 사건 집계와 다릅니다.")
        official = final
        summary = dict(official,false_or_late_per_hour=official["false_per_h"],
                       scope="selected_applied_flight",time_scope="flight_final",
                       evaluation_version=evaluation_version,ap_adapter_version=ap_adapter_version,
                       average_precision_status="available" if official["ranking_rows"] else "no_eligible_observations",
                       average_precision_reason=None if official["ranking_rows"] else "no_eligible_observations")
        identity = _identity(manifest)
        identity.update(manifest_sha256=manifest_hash,data_sha256=manifest["artifacts"]["data.sqlite"]["sha256"])
        return dict(schema_version=1,status="available",identity=identity,duration_s=manifest["simulation_end_s"],
                    criteria=dict(minimum_outage_s=rules.minimum_outage_s,lead_min_s=rules.lead_min_s,
                        lead_max_s=rules.lead_max_s,window_bounds="[)",threshold=threshold,scope="search_network",
                        threshold_bounds=">=",alarm_grouping="rising_edge",matching="one_to_one_earliest",
                        terminal_exclusion_s=rules.terminal_frames*rules.sample_dt_s,
                        initial_outage="excluded",incomplete_terminal_outage="pending_if_below_minimum",
                        confirmation=("최소 단절 지속시간과 경보의 공식 종료 경계가 관측·공개된 뒤 확정합니다. "
                                      "시작부터 단절된 구간은 제외합니다."),
                        confirmation_delay_s=max(rules.minimum_outage_s,
                            (rules.terminal_frames+1)*rules.sample_dt_s-rules.lead_min_s),
                        score="native_blended_fleet_score"),timeline=timeline,events=events,
                    forecast_summary=summary,
                    verification=dict(method="same_flight_pinned_native_evaluate",official_summary=official,
                                      evaluation_version=evaluation_version,ap_adapter_version=ap_adapter_version,
                                      final_equal=timeline[-1]["finalized"] == official["events"] and timeline[-1]["hits"] == official["hits"],
                                      sources=rules.sources))
    except (OSError,ValueError,KeyError,TypeError,AttributeError,SyntaxError,struct.error,sqlite3.Error,zlib.error) as error:
        return _unavailable(manifest,str(error))


def lookup_recall(payload, time_s):
    """Pure, rewind-safe lookup; no counters depend on visited frames."""
    if (payload.get("status") != "available" or not _finite(time_s)
            or not 0 <= time_s <= payload["duration_s"]):
        return dict(status="unavailable",recall=None,hits=None,finalized=None,misses=None,pending=None)
    rows = payload["timeline"]
    index = bisect_right(rows,time_s,key=lambda row:row["time_s"])-1
    return dict(rows[index],time_s=float(time_s))
