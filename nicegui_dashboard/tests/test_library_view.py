import unittest
from copy import deepcopy
from dataclasses import replace

from nicegui_dashboard.__main__ import CODECS
from nicegui_dashboard.library_view import filter_cards, geography, map_cards
from nicegui_dashboard.portable import PortableDashboard
from nicegui_dashboard.tests.shared_data import shared_files


class LibraryParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.catalogs = {}
        for source, path in shared_files().items():
            with PortableDashboard(path, codec_dir=CODECS) as archive:
                cls.catalogs[source] = archive.catalog
        cls.s = map_cards(cls.catalogs["S"], geography("S"))
        # Preserve the original 70-region metric fixtures independently of the
        # current presentation subset (covered in test_region_selection).
        cls.b = map_cards(cls.catalogs["B"], geography("B", include_excluded=True))

    def test_map_and_flight_counts(self):
        for cards, n in ((self.s, 1), (self.b, 70)):
            self.assertEqual(len(cards), n)
            self.assertEqual(sum(len(c.flights) for c in cards), 2*n)
            self.assertEqual(len({c.region for c in cards}), n)

    def test_geography_search_and_empty_result(self):
        for term in (" 상암 ", "SANGAM"):
            result = filter_cards(self.b, search=term, province="서울특별시", district="마포구")
            self.assertEqual([c.region for c in result.visible], ["sangam_dmc"])
        self.assertFalse(filter_cards(self.b, search="no-map-with-this-id").visible)

    def test_threshold_and_sort(self):
        for mode, hit in (("v21", 14), ("nominal", 35)):
            result = filter_cards(self.b, mode=mode, metric="pdr")
            self.assertEqual(result.valid, 70)
            self.assertEqual(len(result.visible), hit)
            self.assertEqual(result.counts, {"nominal": 35, "v21": 14})
            self.assertEqual(len(result.above)-len(result.below), 21)
        self.assertEqual(filter_cards(self.b, order="recall_desc").visible,
                         filter_cards(self.b).visible)
        for retired in ("pdr_asc", "pdr_desc"):
            self.assertEqual(filter_cards(self.b, order=retired).visible, filter_cards(self.b).visible)
        bundang = next(card for card in self.b if card.region == "bundang")
        self.assertEqual(bundang.outage_count("nominal"), 21)
        self.assertEqual(bundang.outage_count("v21"), 8)
        self.assertEqual(bundang.flights["nominal"].metrics["outage_events"], 24)
        self.assertEqual(self.s[0].recall, 16/31)

    def altered_record(self, change):
        # Copy only rows being changed. Each fixture starts with the same real pair.
        catalog = dict(self.catalogs["S"], runs=deepcopy(self.catalogs["S"]["runs"]))
        change(catalog["runs"])
        return map_cards(catalog, geography("S"))

    def test_outage_sort_ties_zero_missing_and_different_flight_modes(self):
        def card(region, label, applied, nominal):
            template = self.s[0]
            flights = {key: replace(flight, metrics={"persistent_onsets": applied if key == "v21" else nominal})
                       for key, flight in template.flights.items()}
            return replace(template, region=region, label=label, flights=flights)
        examples = [card("b", "가", 2, 5), card("c", "나", 2, 1), card("a", "가", 2, 5),
                    card("d", "다", 0, 9), card("e", "라", None, None)]
        expected_orders = {"v21": {"asc": "dabce", "desc": "abcde"},
                           "nominal": {"asc": "cabde", "desc": "dabce"}}
        original = deepcopy([card.flights for card in examples])
        for mode, orders in expected_orders.items():
            for order, expected in orders.items():
                with self.subTest(mode=mode, order=order):
                    result = filter_cards(examples, mode=mode, order=f"outages_{order}")
                    self.assertEqual([c.region for c in result.visible], list(expected))
            for retired in ("recall_asc", "recall_desc", "pdr_asc", "pdr_desc"):
                with self.subTest(mode=mode, retired=retired):
                    self.assertEqual(filter_cards(examples, mode=mode, order=retired).visible, examples)
        self.assertEqual([card.flights for card in examples], original)

    def test_outage_count_uses_only_the_main_summary_definition(self):
        template = self.s[0]
        for value, expected in ((0, 0), (3, 3), (3.0, 3), (None, None), (-1, None),
                                (.5, None), (True, None), (float("nan"), None),
                                (float("inf"), None), ("3", None)):
            with self.subTest(value=value):
                metrics = {"persistent_onsets": value, "outage_events": 99, "persistent_outage_count": 77}
                card = replace(template, flights={"v21": replace(template.flights["v21"], metrics=metrics)})
                actual = card.outage_count("v21")
                self.assertEqual(actual, expected)
                if expected is not None:
                    self.assertIs(type(actual), int)
                self.assertIsNone(card.outage_count("nominal"))
        missing = replace(template, flights={"v21": replace(template.flights["v21"],
            metrics={"outage_events": 99, "persistent_outage_count": 77})})
        self.assertIsNone(missing.outage_count("v21"))

    def test_mismatch_never_creates_a_comparison(self):
        for key, value in (("paired_v21_revision", "wrong"), ("seed", 0), ("map_hash", "wrong")):
            with self.subTest(key=key):
                def mismatched(rows):
                    next(r for r in rows if r["metadata"]["mode"] == "nominal")["metadata"][key] = value
                records = self.altered_record(mismatched)
                self.assertEqual(len(records[0].flights), 1)
                result = filter_cards(records, metric="pdr")
                self.assertEqual(result.valid, 0)
                self.assertEqual(result.missing, ["상암 DMC"])

    def test_exact_boundary_missing_and_duplicate(self):
        def boundary(rows):
            for r in rows:
                r["metrics"]["pdr"] = .95
            rows.extend((rows[0], dict(rows[0], artifact_kind="evaluation_parent")))
        cards = self.altered_record(boundary)
        self.assertEqual(len(cards), 1)
        self.assertEqual(filter_cards(cards, metric="pdr").counts, {"v21": 1, "nominal": 1})
        def missing(rows):
            rows[0]["metrics"]["pdr"] = None
        result = filter_cards(self.altered_record(missing), metric="pdr")
        self.assertEqual(result.missing, ["상암 DMC"])
        self.assertEqual(result.visible, [])

    def test_new_applied_flight_filters_without_claiming_a_paired_comparison(self):
        card = self.s[0]
        applied = replace(card.flights["v21"], metrics={"pdr": .94})
        updated = replace(card, flights={**card.flights, "v21": applied}, evaluation={}, team_sha="a" * 40)
        result = filter_cards([updated], mode="v21", metric="pdr")
        self.assertEqual(result.visible, [updated])
        self.assertEqual(result.counts, {"v21": 0, "nominal": 0})
        self.assertEqual(result.valid, 0)
        self.assertIsNone(updated.recall)

    def test_team_comparison_filters_use_measured_baseline(self):
        card = self.s[0]
        flights = {mode: replace(flight, metrics={"pdr": .90 if mode == "nominal" else .98})
                   for mode, flight in card.flights.items()}
        updated = replace(card, flights=flights, team_sha="a" * 40, team_comparison=True)
        base = filter_cards([updated], mode="nominal", metric="pdr")
        applied = filter_cards([updated], mode="v21", metric="pdr")
        self.assertEqual(base.visible, [updated])
        self.assertEqual(applied.visible, [])
        self.assertEqual(applied.counts, {"nominal": 1, "v21": 0})
        self.assertEqual(applied.above, [updated.label])


if __name__ == "__main__":
    unittest.main()
