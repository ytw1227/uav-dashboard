"""Read the sealed research evaluator without importing its simulation/model runtime.

Only the small, pure NumPy evaluation functions are compiled. Research imports,
checkpoint loading, inference and the flight runner are never executed. The
adapter deliberately refuses an unrecognised matching algorithm: its causal
ordering proof applies to translated, ordered, half-open warning windows only.
"""
import ast
from dataclasses import dataclass
import hashlib
import math
from pathlib import Path

from .flight_recall_numeric import binary_average_precision, numeric


class UnsupportedRules(ValueError):
    pass


def _function(tree, name):
    matches = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name]
    if len(matches) != 1 or matches[0].decorator_list:
        raise UnsupportedRules(f"공식 평가 함수 {name}의 형식을 확인할 수 없습니다.")
    return matches[0]


def _shape(node):
    return ast.dump(node, include_attributes=False)


def _number(node):
    if not isinstance(node, ast.Constant) or type(node.value) not in (int, float):
        raise UnsupportedRules("공식 평가의 시간 규칙이 지원되는 형식과 다릅니다.")
    return float(node.value)


@dataclass(frozen=True)
class NativeRules:
    sample_dt_s: float
    minimum_outage_s: float
    outage_tolerance_s: float
    lead_min_s: float
    lead_max_s: float
    terminal_frames: int
    sources: dict
    functions: dict

    def cuts(self, network):
        return self.functions["intervals"](network, self.sample_dt_s)

    def case(self, network, frames, scores, duration_s):
        """Run the actual pinned forecast_cases with the recorded native scores."""
        np = numeric
        archive = dict(network=np.asarray(network, bool),
                       plan_frames=np.asarray(frames, np.int32), scores=np.asarray(scores, np.float32),
                       comparison_scores=np.asarray(scores, np.float32))
        row = dict(archive_path=archive, cuts=self.cuts(network), duration_s=duration_s)
        return self.functions["forecast_cases"]([row])[0]

    def evaluate(self, case, threshold, *, with_ap=False):
        if with_ap and not any(math.isfinite(score) and label >= 0 for score,label in
                               zip(case["scores"]["joint"],case["label"],strict=True)):
            # The native sklearn call is undefined for an empty ranking set.
            # Preserve its event evaluation and explicitly leave AP uncomputed.
            stats = self.functions["evaluate"]([case], "joint", threshold, with_ap=False)
            stats.update(average_precision=None,ranking_rows=0,ranking_positives=0)
            return stats
        return self.functions["evaluate"]([case], "joint", threshold, with_ap=with_ap)


def load_native_rules(code_root):
    """Extract both rule values and executable official functions from one snapshot."""
    np = numeric
    code_root = Path(code_root)
    files = {
        "alerts": "final_v1/transformer_upgrade/alerts.py",
        "cases": "final_v1/halfsec_joint/run.py",
        "labels": "final_v1/transformer_upgrade/capture.py",
        "intervals": "final_v1_fast/runner.py",
        "mission": "final_v1/halfsec_joint/mission.py",
        "model": "final_v1/halfsec_joint/model.py",
    }
    raw = {key: (code_root / path).read_bytes() for key, path in files.items()}
    trees = {key: ast.parse(data.decode("utf-8-sig")) for key, data in raw.items()}
    match = _function(trees["alerts"], "match")
    search = [n for n in ast.walk(match) if isinstance(n, ast.Call)
              and isinstance(n.func, ast.Attribute) and n.func.attr == "searchsorted"]
    if len(search) != 1 or len(search[0].args) != 2:
        raise UnsupportedRules("공식 경보 매칭의 시간창을 확인할 수 없습니다.")
    bounds = search[0].args[1]
    if not isinstance(bounds, ast.List) or len(bounds.elts) != 2:
        raise UnsupportedRules("공식 경보 매칭의 시간창을 확인할 수 없습니다.")
    lead = []
    for bound in bounds.elts:
        if (not isinstance(bound, ast.BinOp) or not isinstance(bound.op, ast.Add)
                or not isinstance(bound.left, ast.Name) or bound.left.id != "when"):
            raise UnsupportedRules("공식 경보 매칭의 시간창을 확인할 수 없습니다.")
        lead.append(_number(bound.right))
    low, high = lead
    if not 0 < low < high:
        raise UnsupportedRules("공식 선행 인정 구간이 올바르지 않습니다.")
    # Verify every matching detail (threshold, rising edge, one-to-one, tie
    # ordering and endpoint inclusion), rather than assuming an old window.
    expected = ast.parse(f'''def match(case, variant, threshold):
    active = case['scores'][variant] >= threshold
    warnings = case['times'][active & ~np.r_[False, active[:-1]]]
    onsets = case['onsets']
    matched = np.zeros(len(onsets), dtype=bool)
    leads = []
    for when in warnings:
        low, high = np.searchsorted(onsets, [when + {low!r}, when + {high!r}])
        for index in range(low, high):
            if not matched[index]:
                matched[index] = True
                leads.append(float(onsets[index] - when))
                break
    return len(warnings), leads
''').body[0]
    if _shape(match) != _shape(expected):
        raise UnsupportedRules("공식 일대일 경보 매칭이 인과적 어댑터의 지원 규칙과 다릅니다.")
    cases = _function(trees["cases"], "forecast_cases")
    assigned = {n.targets[0].id: n.value for n in ast.walk(cases)
                if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name)}
    valid = assigned.get("valid")
    times = assigned.get("times")
    if (not isinstance(valid, ast.Compare) or len(valid.ops) != 1 or not isinstance(valid.ops[0], ast.Lt)
            or not isinstance(valid.left, ast.BinOp) or not isinstance(valid.left.op, ast.Add)
            or ast.unparse(valid.left.left) != "frame" or ast.unparse(valid.comparators[0]) != "n"
            or not isinstance(times, ast.BinOp) or not isinstance(times.op, ast.Mult)
            or ast.unparse(times.left) != "np.arange(n)"):
        raise UnsupportedRules("공식 평가의 종료 경계 또는 표본 시각을 확인할 수 없습니다.")
    terminal = _number(valid.left.right)
    dt = _number(times.right)
    if terminal != int(terminal) or dt <= 0:
        raise UnsupportedRules("공식 평가의 종료 경계 또는 표본 시각이 올바르지 않습니다.")
    intervals = _function(trees["intervals"], "intervals")
    defaults = dict(zip([a.arg for a in intervals.args.args][-len(intervals.args.defaults):], intervals.args.defaults))
    minimum = _number(defaults["minimum_s"])
    if minimum <= 0:
        raise UnsupportedRules("공식 최소 단절 지속시간이 올바르지 않습니다.")
    duration_tests = [node for node in ast.walk(intervals) if isinstance(node,ast.Compare)
                      and len(node.ops) == 1 and isinstance(node.ops[0],ast.GtE)]
    if (len(duration_tests) != 1 or not isinstance(duration_tests[0].ops[0],ast.GtE)
            or ast.unparse(duration_tests[0].left) != "(stop - start) * dt"):
        raise UnsupportedRules("공식 단절 사건의 적격 조건이 지원되는 형식과 다릅니다.")
    cutoff = duration_tests[0].comparators[0]
    if (not isinstance(cutoff,ast.BinOp) or not isinstance(cutoff.op,ast.Sub)
            or ast.unparse(cutoff.left) != "minimum_s"):
        raise UnsupportedRules("공식 단절 지속시간 경계를 확인할 수 없습니다.")
    tolerance = _number(cutoff.right)
    imports_ap = any(isinstance(node,ast.ImportFrom) and node.module == "sklearn.metrics"
                     and any(alias.name == "average_precision_score" and alias.asname is None for alias in node.names)
                     for node in trees["alerts"].body)
    if not imports_ap:
        raise UnsupportedRules("공식 AP 평가 함수의 출처를 확인할 수 없습니다.")
    namespace = {"np": np,"average_precision_score":binary_average_precision}
    # label_network reads the official RF_STEP constant, also from this source.
    for statement in trees["labels"].body:
        if isinstance(statement, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "RF_STEP" for t in statement.targets):
            namespace["RF_STEP"] = ast.literal_eval(statement.value)
    functions = [intervals, _function(trees["labels"], "label_network"), match,
                 _function(trees["alerts"], "evaluate"), cases]
    for node in functions:
        exec(compile(ast.Module(body=[node], type_ignores=[]), "<sealed-research-evaluation>", "exec"), namespace)
    # Verify the recorded score is exactly the channel consumed by native
    # forecast_cases; raw fleet logits are a different, unblended channel.
    mission = ast.unparse(trees["mission"])
    model = ast.unparse(trees["model"])
    if ("self.scores.append(float(self.context[0, 0]))" not in mission
            or "context = torch.cat((early[..., None]" not in model
            or "score['joint'][frame[valid]] = arrays['comparison_scores'][valid]" not in ast.unparse(cases)):
        raise UnsupportedRules("원 비행의 전체망 점수와 공식 평가 입력의 대응을 확인할 수 없습니다.")
    sources = {files[key]: hashlib.sha256(data).hexdigest() for key, data in raw.items()}
    return NativeRules(dt, minimum, tolerance, low, high, int(terminal), sources,
                       {node.name: namespace[node.name] for node in functions})
