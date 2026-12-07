"""Audit a copied viewer using only its own sources and sealed result readers.

Run with the viewer package directory as the sole argument. No simulation,
Git process, network request, or writes to the supplied package are allowed.
"""
import argparse
from collections import Counter
from contextlib import ExitStack, closing
import importlib
import json
from pathlib import Path
import sqlite3
import sys
import time
from unittest.mock import patch


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--skip-recall", action="store_true")
    args = parser.parse_args()
    package = args.package.resolve()
    root = package / "data" / "results"
    sys.path.insert(0, str(package))
    counts, errors, records = Counter(), [], []
    started = time.monotonic()
    process_attempts = []

    def forbidden(*values, **kwargs):
        process_attempts.append(str(values[:1]))
        raise AssertionError("The viewer attempted to invoke an external program")

    import builtins
    original_import = builtins.__import__

    def imports(name, *values, **kwargs):
        if name.split(".")[0] in {"numpy", "torch", "sklearn", "lightgbm", "fast_halfsec", "final_v1"}:
            raise AssertionError("The viewer attempted to import the research runtime: " + name)
        return original_import(name, *values, **kwargs)

    with ExitStack() as stack:
        for operation in ("run", "Popen", "check_output"):
            stack.enter_context(patch("subprocess." + operation, side_effect=forbidden))
        stack.enter_context(patch("builtins.__import__", side_effect=imports))
        ReadOnlyRuns = importlib.import_module("nicegui_dashboard.read_only_runs").ReadOnlyRuns
        model = importlib.import_module("nicegui_dashboard.team_model")
        regional = importlib.import_module("nicegui_dashboard.team_model_metrics")
        baseline = importlib.import_module("nicegui_dashboard.team_baseline_record")
        operations = importlib.import_module("nicegui_dashboard.team_operations")
        corrections = importlib.import_module("nicegui_dashboard.team_correction_record")
        recall = importlib.import_module("nicegui_dashboard.flight_recall")
        rules_module = importlib.import_module("nicegui_dashboard.flight_recall_rules")
        stack.enter_context(patch.object(model, "_git_bytes", side_effect=forbidden))
        stack.enter_context(patch.dict("os.environ", {"UAV_READ_ONLY": "true"}))
        runs = ReadOnlyRuns(root)
        catalog = json.loads((root / "viewer-catalog.json").read_text(encoding="utf-8"))
        expected_sources = None
        for index, row in enumerate(catalog["records"], 1):
            detail = {"region": row["region"], "checks": {}}
            records.append(detail)
            try:
                if runs.current(row["region"]) != row:
                    raise ValueError("The current pin differs from the exported flight")
                manifests = {}
                for mode in ("v21", "nominal"):
                    pin = row["flights"][mode]
                    bundle = root / "bundles" / pin["run_id"] / pin["revision"]
                    manifest = json.loads((bundle / "manifest.json").read_text(encoding="utf-8"))
                    manifests[mode] = manifest
                    # Both renderers need these native channels. Read-only URI
                    # forbids accidental journal or metadata creation.
                    with closing(sqlite3.connect((bundle / "data.sqlite").as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
                        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                        if not {"positions", "rf_frames", "decisions", "events"} <= tables:
                            raise ValueError(mode + " replay channels missing")
                        for table in ("positions", "rf_frames", "decisions"):
                            minimum, maximum, total = db.execute(
                                f"SELECT MIN(time_s),MAX(time_s),COUNT(*) FROM {table}").fetchone()
                            if minimum is None or maximum is None or not total:
                                raise ValueError(mode + " replay has empty " + table)
                    counts[mode + "_replay"] += 1
                    detail["checks"][mode + "_replay"] = "ready"
                    if mode == "nominal":
                        try:
                            model.model_for_flight(manifest, bundle, allow_git=False)
                            counts["nominal_model_no_git"] += 1
                        except AssertionError as exc:
                            errors.append(dict(region=row["region"], check="nominal_model_no_git", error=str(exc)))
                        continue
                    applied_bundle = bundle
                    pair = baseline.load_comparison(bundle)
                    if (not pair or pair["nominal"]["run_id"] != row["flights"]["nominal"]["run_id"]
                            or pair["applied"]["run_id"] != pin["run_id"]):
                        raise ValueError("The comparison does not match the exported two flights")
                    counts["comparison"] += 1
                    metrics = regional.regional_metrics(bundle, manifest)
                    for group, keys in (("control", regional.CONTROL_KEYS), ("forecast", regional.FORECAST_KEYS)):
                        if any(metrics[group].get(key) is None for key in keys):
                            raise ValueError("Missing current model metrics: " + group)
                    counts["stored_eight_metrics"] += 1
                    profile = model.model_for_flight(manifest, bundle, allow_git=False)
                    if profile["profile"].get("status") != "verified":
                        raise ValueError("Applied model documentation is unverified")
                    counts["applied_model_no_git"] += 1
                    operation = operations.load_operations(root, manifest)
                    if operation["status"] != "available":
                        raise ValueError("Operation roles are missing: " + str(operation.get("status")))
                    counts["operations"] += 1
                    correction = corrections.load_execution(bundle, manifest)
                    counts["correction_" + correction["status"]] += 1
                    detail["checks"].update(comparison="ready", stored_eight_metrics="ready",
                                             operations=operation["status"], correction=correction["status"])
                manifest = manifests["v21"]
                code = recall._snapshot_root(applied_bundle, manifest, None)
                native = rules_module.load_native_rules(code)
                if expected_sources is None:
                    expected_sources = native.sources
                elif native.sources != expected_sources:
                    raise ValueError("Official evaluation sources differ across the same exported commit")
                counts["relative_evaluation_sources"] += 1
                if not args.skip_recall:
                    result = recall.load_flight_recall(applied_bundle)
                    if result.get("status") != "available":
                        raise ValueError("Same-flight recall unavailable: " + str(result.get("reason")))
                    if not result["verification"]["final_equal"]:
                        raise ValueError("Causal recall differs from the official final event count")
                    final = result["forecast_summary"]
                    if result["identity"]["run_id"] != manifest["run_id"]:
                        raise ValueError("Same-flight recall uses another flight")
                    ap = final.get("average_precision")
                    ap_state = final.get("average_precision_status")
                    if ap is None and ap_state != "no_eligible_observations":
                        raise ValueError("Same-flight AP is missing without an explicit empty-ranking state")
                    detail["checks"]["same_flight_recall"] = "ready"
                    detail["checks"]["same_flight_ap"] = ap_state
                    counts["same_flight_recall"] += 1
                    counts["same_flight_ap_" + ap_state] += 1
                    nominal_recall = recall.load_flight_recall(
                        root / "bundles" / row["flights"]["nominal"]["run_id"] / row["flights"]["nominal"]["revision"])
                    if nominal_recall["status"] != "not_applicable":
                        raise ValueError("Nominal flight incorrectly advertises a prediction policy")
            except Exception as exc:
                errors.append(dict(region=row["region"], check="readers", error=f"{type(exc).__name__}: {exc}"))
            if index % 10 == 0:
                print(json.dumps({"checked": index, "errors": len(errors)}, ensure_ascii=True), flush=True)
        report = dict(package=str(package), elapsed_s=round(time.monotonic() - started, 2),
                      imported_from=str(Path(model.__file__).resolve()), counts=dict(counts), errors=errors,
                      external_process_attempts=len(process_attempts), records=records)
    if args.report:
        args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({key: value for key, value in report.items() if key != "records"}, ensure_ascii=True), flush=True)
    return int(bool(errors or process_attempts))


if __name__ == "__main__":
    raise SystemExit(main())
