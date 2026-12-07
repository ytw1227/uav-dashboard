"""Same-flight recall boundaries, causal prefixes and sealed-record validation."""
import ast
from base64 import b64encode
from contextlib import closing
import hashlib
from io import BytesIO
import json
import math
from pathlib import Path
import random
import sqlite3
import struct
import tempfile
import unittest

from nicegui_dashboard.flight_recall import (build_recall_timeline, load_flight_recall,
                                            lookup_recall, _read_records)
from nicegui_dashboard.flight_recall_rules import load_native_rules, UnsupportedRules
from nicegui_dashboard.flight_recall_numeric import binary_average_precision


WORKSPACE = Path(__file__).resolve().parents[3]
PIN = "e7f4517a83949f2a955df3dcaa041e939328364c"
CODE = WORKSPACE/"tmp/nicegui_part3/team-update/versions"/PIN/"code"
BUNDLE = WORKSPACE/"tmp/nicegui_part3/service-data/bundles/team-aa493b5f576c1019972a1aecfb1a/rev-f6d2a8c8c30c61e7eb90d2c4"


@unittest.skipUnless(CODE.is_dir(), "Pinned research source is not available in this checkout")
class CausalRecallTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rules = load_native_rules(CODE)

    def inputs(self, spans=(), alarms=(), *, duration=40., level=1.):
        n = round(duration/self.rules.sample_dt_s)
        network = [not any(a <= k*.5 < b for a,b in spans) for k in range(n)]
        scores = [level if k*.5 in alarms else 0. for k in range(n)]
        return [network,scores,[k*.5 for k in range(n)],[(k+1)*.5 for k in range(n)],[k*.5 for k in range(n)]]

    def evaluate(self, spans=(), alarms=(), **kwargs):
        data = self.inputs(spans,alarms,**kwargs)
        duration = len(data[0])*.5
        timeline,events,official = build_recall_timeline(self.rules,*data,duration,.5)
        return dict(status="available",duration_s=duration,timeline=timeline),events,official

    def test_no_events_is_not_zero_or_hundred(self):
        result,events,official = self.evaluate(alarms=(5.,))
        self.assertEqual(events,[])
        self.assertEqual(result["timeline"][-1]["status"],"no_events")
        self.assertIsNone(result["timeline"][-1]["recall"])
        self.assertEqual(official["alerts"],1)

    def test_ap_ties_all_positive_and_no_positive(self):
        self.assertEqual(binary_average_precision([False,True],[.5,.5]),.5)
        self.assertEqual(binary_average_precision([False,True],[.9,.1]),.5)
        self.assertEqual(binary_average_precision([False,True],[.1,.9]),1.)
        self.assertEqual(binary_average_precision([True,True],[.5,.5]),1.)
        self.assertEqual(binary_average_precision([False,False],[.5,.5]),0.)
        with self.assertRaises(ValueError):
            binary_average_precision([],[])

    def test_final_ap_empty_and_zero_positive_ranking_are_different(self):
        # No label-valid observations in a flight shorter than the native tail.
        data = self.inputs(duration=5.)
        case = self.rules.case(data[0],list(range(10)),data[1],5.)
        empty = self.rules.evaluate(case,.5,with_ap=True)
        self.assertIsNone(empty["average_precision"])
        self.assertEqual((empty["ranking_rows"],empty["ranking_positives"]),(0,0))
        data = self.inputs()
        case = self.rules.case(data[0],list(range(80)),data[1],40.)
        negative = self.rules.evaluate(case,.5,with_ap=True)
        self.assertEqual(negative["average_precision"],0.)
        self.assertEqual((negative["ranking_rows"],negative["ranking_positives"]),(65,0))

    def test_complete_zero_alarms_is_real_zero(self):
        result,events,official = self.evaluate(((10.,12.),(20.,22.)))
        self.assertEqual(result["timeline"][-1]["recall"],0.)
        self.assertEqual((official["events"],official["hits"],official["alerts"]),(2,0,0))

    def test_short_initial_and_continuous_outages(self):
        result,events,official = self.evaluate(((0.,2.),(6.,6.5),(10.,18.)))
        self.assertEqual(official["events"],1)
        self.assertEqual(len(events),1)
        self.assertEqual(lookup_recall(result,6.)["pending"],1)
        self.assertEqual(lookup_recall(result,6.5)["pending"],0)

    def test_qualification_and_confirmation_boundaries(self):
        result,events,_ = self.evaluate(((10.,12.),),(4.,))
        for time_s,pending,finalized in ((9.999,0,0),(10.,1,0),(10.999,1,0),(11.,1,0),
                                         (14.499,1,0),(14.5,0,1)):
            with self.subTest(time_s=time_s):
                row = lookup_recall(result,time_s)
                self.assertEqual((row["pending"],row["finalized"]),(pending,finalized))
        self.assertEqual(events[0]["qualified_at_s"],11.)
        self.assertEqual(events[0]["finalized_at_s"],14.5)
        self.assertEqual(events[0]["lead_s"],6.)

    def test_lead_endpoints_and_threshold_inclusive(self):
        for warning,level,hit in ((7.,.5,True),(3.,.5,False),(3.5,.5,True),(7.5,.5,False),(7.,.499,False)):
            with self.subTest(warning=warning,level=level):
                _,events,official = self.evaluate(((10.,12.),),(warning,),level=level)
                self.assertEqual(events[0]["hit"],hit)
                self.assertEqual(official["hits"],int(hit))

    def test_rising_edge_and_one_to_one(self):
        result,events,official = self.evaluate(((10.,11.),(12.,13.)),(6.,))
        self.assertEqual([e["hit"] for e in events],[True,False])
        self.assertEqual(official["hits"],1)
        _,events,official = self.evaluate(((10.,12.),),(4.,5.,))
        self.assertEqual(official["alerts"],2)
        self.assertEqual(len(events),1)
        self.assertEqual(official["hits"],1)
        data = self.inputs(((10.,12.),))
        data[1][8:15] = [1.]*7
        _,events,official = build_recall_timeline(self.rules,*data,40.,.5)
        self.assertEqual(official["alerts"],1)
        self.assertEqual(events[0]["warning_time_s"],4.)

    def test_terminal_partial_is_pending_and_tail_matches_native(self):
        result,events,official = self.evaluate(((39.5,40.),))
        self.assertEqual((official["events"],len(events)),(0,0))
        self.assertEqual(result["timeline"][-1]["pending"],1)
        self.assertIsNone(result["timeline"][-1]["recall"])
        result,events,official = self.evaluate(((39.,40.),),(32.5,35.))
        self.assertEqual((official["events"],official["hits"],official["alerts"]),(1,1,1))
        self.assertEqual(events[0]["finalized_at_s"],40.)

    def test_rewind_jump_and_reentry_are_pure(self):
        result,_,_ = self.evaluate(((10.,12.),(20.,22.)),(4.,))
        expected = lookup_recall(result,15.)
        for t in (35.,0.,25.,15.,15.,8.,15.):
            lookup_recall(result,t)
        self.assertEqual(lookup_recall(result,15.),expected)
        self.assertEqual(lookup_recall(result,40.5)["status"],"unavailable")

    def test_genuine_prefix_inputs_do_not_publish_future_matching(self):
        data = self.inputs(((10.,12.),(13.,14.),(20.,22.),(30.,30.5)),(6.,8.,15.,25.))
        timeline,_,_ = build_recall_timeline(self.rules,*data,40.,.5)
        full = dict(status="available",duration_s=40.,timeline=timeline)
        for t in [k+.25 for k in range(1,39)]:
            n = math.ceil(t/.5)
            prefix = [values[:n] for values in data]
            earlier,_,_ = build_recall_timeline(self.rules,*prefix,n*.5,.5,complete=False)
            restricted = dict(status="available",duration_s=n*.5,timeline=earlier)
            with self.subTest(t=t):
                self.assertEqual(lookup_recall(full,t),lookup_recall(restricted,t))

    def test_random_ordered_matching_equals_actual_native_function(self):
        rng = random.Random(20261125)
        for _ in range(500):
            spans = [(float(i),float(i+1)) for i in range(3,35,2) if rng.random() < .4]
            alarms = tuple(k*.5 for k in range(1,60) if rng.random() < .12)
            result,events,official = self.evaluate(spans,alarms)
            self.assertEqual((result["timeline"][-1]["finalized"],sum(e["hit"] for e in events)),
                             (official["events"],official["hits"]))

    def test_delayed_observation_and_late_warning(self):
        data = self.inputs(((10.,12.),),(4.,))
        data[3] = [v+5. for v in data[3]]
        timeline,events,_ = build_recall_timeline(self.rules,*data,40.,.5)
        self.assertEqual(events[0]["finalized_at_s"],16.)
        data[2][8] += .1
        with self.assertRaisesRegex(ValueError,"공개 시각"):
            build_recall_timeline(self.rules,*data,40.,.5)

    def test_rules_come_from_snapshot_and_unknown_matching_is_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for file in self.rules.sources:
                (root/file).parent.mkdir(parents=True,exist_ok=True)
                (root/file).write_bytes((CODE/file).read_bytes())
            alerts = root/"final_v1/transformer_upgrade/alerts.py"
            text = alerts.read_text(encoding="utf-8")
            alerts.write_text(text.replace("when + 3., when + 7.","when + 4., when + 8."),encoding="utf-8")
            intervals = root/"final_v1_fast/runner.py"
            intervals.write_text(intervals.read_text(encoding="utf-8").replace("minimum_s=1.","minimum_s=1.5"),encoding="utf-8")
            cases = root/"final_v1/halfsec_joint/run.py"
            cases.write_text(cases.read_text(encoding="utf-8").replace("frame + 14 < n","frame + 16 < n"),encoding="utf-8")
            changed = load_native_rules(root)
            self.assertEqual((changed.lead_min_s,changed.lead_max_s,changed.minimum_outage_s,changed.terminal_frames),(4.,8.,1.5,16))
            alerts.write_text(alerts.read_text(encoding="utf-8").replace("break","continue"),encoding="utf-8")
            with self.assertRaises(UnsupportedRules):
                load_native_rules(root)

    def fixture(self,root, *, missing_score=False,missing_row=False,nominal=False):
        bundle = root/"bundles/team-unit1234/rev-unit1234"
        bundle.mkdir(parents=True)
        dbpath = bundle/"data.sqlite"
        data = self.inputs(((10.,12.),),duration=20.)
        trace = b64encode(struct.pack("<12f",*([-1.]*12))).decode()
        with closing(sqlite3.connect(dbpath)) as db, db:
            db.executescript("CREATE TABLE decisions(time_s REAL,payload TEXT); CREATE TABLE rf_frames(time_s REAL,interval_start_s REAL,interval_end_s REAL,payload TEXT);")
            for k in range(40):
                t = k*.5
                decision = dict(decision_time_s=t,available_at_s=t,fleet_score=0.,support_count=0,pair_f32le=trace)
                if missing_score and k == 8: decision["fleet_score"] = None
                if not (missing_row and k == 8): db.execute("INSERT INTO decisions VALUES(?,?)",(t,json.dumps(decision)))
                frame = dict(interval_start_s=t,interval_end_s=t+.5,available_at_s=t+.5,graph_available_at_s=t,
                             metrics=dict(search_connected=int(data[0][k])))
                db.execute("INSERT INTO rf_frames VALUES(?,?,?,?)",(t+.5,t,t+.5,json.dumps(frame)))
        manifest = dict(run_id="team-unit1234",bundle_revision="rev-unit1234",region="unit",team_commit=PIN,
            model_sha256="a"*64,map_hash="b"*64,mode="nominal" if nominal else "v21_halfsec",
            controller="nominal_no_relocation" if nominal else "halfsec_planned_eight",adapter_id="team-halfsec",
            simulation_end_s=20.,capture_version="3",model_threshold=.5,
            fleet=[dict(id="uav-0",role="search"),dict(id="uav-1",role="search"),dict(id="uav-2",role="relay")],
            clocks=dict(rf_dt_s=.5,decision_dt_s=.5),validation_report=dict(counts=dict(decisions=40)),
            artifacts={"data.sqlite":dict(size_bytes=dbpath.stat().st_size,sha256=hashlib.sha256(dbpath.read_bytes()).hexdigest())})
        (bundle/"manifest.json").write_text(json.dumps(manifest),encoding="utf-8")
        (bundle/"READY").write_text(json.dumps(dict(manifest_sha256=hashlib.sha256((bundle/"manifest.json").read_bytes()).hexdigest())),encoding="utf-8")
        return bundle

    def test_missing_forecast_trace_is_not_zero_alarms(self):
        for kwargs in ({},{"missing_score":True},{"missing_row":True},{"nominal":True}):
            with self.subTest(kwargs=kwargs),tempfile.TemporaryDirectory() as temp:
                bundle = self.fixture(Path(temp),**kwargs)
                result = load_flight_recall(bundle,code_root=CODE)
                if not kwargs:
                    self.assertEqual(result["status"],"available")
                    self.assertEqual(result["timeline"][-1]["recall"],0.)
                    summary = result["forecast_summary"]
                    self.assertEqual(summary["scope"],"selected_applied_flight")
                    self.assertEqual(summary["false_or_late_per_hour"],summary["false_per_h"])
                    self.assertEqual(summary["ranking_rows"],21)
                    self.assertGreater(summary["ranking_positives"],0)
                    self.assertEqual(summary["average_precision_status"],"available")
                elif "nominal" in kwargs:
                    self.assertEqual(result["status"],"not_applicable")
                else:
                    self.assertEqual(result["status"],"unavailable")
                    self.assertEqual(result["timeline"],[])

    @unittest.skipUnless(BUNDLE.is_dir(), "Bundang sealed recording unavailable")
    def test_real_bundang_same_flight_and_each_prefix(self):
        result = load_flight_recall(BUNDLE)
        self.assertEqual(result["status"],"available",result.get("reason"))
        self.assertTrue(result["verification"]["final_equal"])
        self.assertEqual((result["timeline"][-1]["hits"],result["timeline"][-1]["finalized"]),(1,3))
        summary = result["forecast_summary"]
        self.assertEqual((summary["ranking_rows"],summary["ranking_positives"]),(3368,14))
        self.assertEqual(summary["average_precision"],.09107509320826486)
        self.assertEqual(summary["precision"],1/3)
        self.assertEqual(summary["false_or_late_per_hour"],4.163052905464007)
        manifest = json.loads((BUNDLE/"manifest.json").read_text(encoding="utf-8"))
        data = _read_records(BUNDLE,manifest,self.rules)
        for t in (77.75,78.25,1259.75,1260.75,1263.75,1264.25,1266.25,1270.25,1270.75,1290.75,1294.75,1295.25,1500.25):
            n = math.ceil(t/.5)
            prefix,_,_ = build_recall_timeline(self.rules,*[v[:n] for v in data],n*.5,manifest["model_threshold"],complete=False)
            self.assertEqual(lookup_recall(result,t),lookup_recall(dict(status="available",duration_s=n*.5,timeline=prefix),t))

    def test_optional_numpy_executes_identical_native_functions(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest("NumPy comparison runs in the research Python environment")
        ns = dict(np=np,RF_STEP=.5)
        for file,names in (("final_v1_fast/runner.py",("intervals",)),
            ("final_v1/transformer_upgrade/capture.py",("label_network",)),
            ("final_v1/transformer_upgrade/alerts.py",("match","evaluate")),
            ("final_v1/halfsec_joint/run.py",("forecast_cases",))):
            tree = ast.parse((CODE/file).read_text(encoding="utf-8-sig"))
            for name in names:
                node = next(node for node in tree.body if isinstance(node,ast.FunctionDef) and node.name==name)
                exec(compile(ast.Module(body=[node],type_ignores=[]),file,"exec"),ns)
        rng = random.Random(42)
        for _ in range(50):
            data = self.inputs(((10.,12.),(15.,18.)),tuple(k*.5 for k in range(70) if rng.random()<.1))
            frame = [k for k in range(len(data[0])) if rng.random() < .9]
            values = [data[1][k] for k in frame]
            shim = self.rules.case(data[0],frame,values,40.)
            archive = BytesIO()
            np.savez(archive,network=np.asarray(data[0],bool),plan_frames=np.asarray(frame,int),
                     scores=np.asarray(values,np.float32),comparison_scores=np.asarray(values,np.float32))
            archive.seek(0)
            native = ns["forecast_cases"]([dict(archive_path=archive,cuts=ns["intervals"](data[0],.5),duration_s=40.)])[0]
            np.testing.assert_array_equal(shim["scores"]["joint"],native["scores"]["joint"])
            np.testing.assert_array_equal(shim["label"],native["label"])
            self.assertEqual(self.rules.evaluate(shim,.5),ns["evaluate"]([native],"joint",.5))

    def test_optional_sklearn_ap_is_exact_for_ties_and_long_reductions(self):
        try:
            import warnings
            from sklearn.metrics import average_precision_score
        except ImportError:
            self.skipTest("sklearn audit runs in the existing research environment")
        rng = random.Random(20261125)
        for n in (1,2,7,8,9,127,128,129,255,1000,10000):
            for ties in (True,False):
                for positive_rate in (0.,.01,.3,1.):
                    labels = [rng.random()<positive_rate for _ in range(n)]
                    scores = [rng.randint(0,5)/5 if ties else rng.random() for _ in range(n)]
                    with self.subTest(n=n,ties=ties,positive_rate=positive_rate),warnings.catch_warnings():
                        warnings.simplefilter("ignore",UserWarning)
                        self.assertEqual(binary_average_precision(labels,scores),average_precision_score(labels,scores))


if __name__ == "__main__":
    unittest.main()
