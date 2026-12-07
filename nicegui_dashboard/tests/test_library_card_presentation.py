"""Render the real card component for archive/team editions, without a server."""
from copy import deepcopy
from types import SimpleNamespace
import unittest

from nicegui import ui

from nicegui_dashboard.library_view import Flight, LibraryView, MapCard, MODES, SORTS


class LibraryCardPresentationTests(unittest.TestCase):
    def setUp(self):
        self.root = ui.column()
        self.addCleanup(self.root.delete)
        self.cards = [MapCard(f"region-{i:02}", f"지역 {i:02}", "서울", "구", {
            mode: Flight(f"{mode}-{i}", "revision", {}, {"pdr": .8 + i / 1000,
                "persistent_onsets": i if mode == "v21" else 49-i})
            for mode in MODES
        }, {"events": 4, "hits": i % 5, "recall": (i % 5) / 4}) for i in range(50)]
        self.view = LibraryView.__new__(LibraryView)
        self.view.cards = self.cards[:]
        self.view.archived = self.cards[:]
        self.view.by_flight = {f.key: card for card in self.cards for f in card.flights.values()}
        self.view.selected = self.cards[0].flights["v21"].key
        for name, value in (("mode", "v21"), ("metric", ""), ("sort", ""),
                            ("province", ""), ("district", ""), ("search", "")):
            setattr(self.view, name, SimpleNamespace(value=value))
        with self.root:
            self.view.count = ui.label()
            self.view.summary = ui.column()
            self.view.listing = ui.column()

    def card_text(self):
        return [element.text for element in self.view.listing.descendants()
                if isinstance(element, ui.label)]

    def assert_no_evaluation_rows(self):
        rendered = self.card_text()
        self.assertEqual(len(self.view.buttons), 50)
        self.assertTrue(all(card.label in rendered for card in self.cards))
        self.assertFalse(any("탐지율" in value or "평가 대상 단절" in value
                             or "미산출" in value or "건" in value for value in rendered))

    def test_all_archive_and_team_cards_omit_recall_and_keep_source_evidence(self):
        original = deepcopy([card.evaluation for card in self.cards])
        self.view._render()
        self.assert_no_evaluation_rows()
        records = {card.region: {"sha": "a" * 40, "metrics": {"pdr": .9},
                   "evaluation": {"events": 7, "hits": 3, "recall": 3/7}}
                   for card in self.cards}
        self.view.show_team_results(records)
        self.assert_no_evaluation_rows()
        self.assertEqual(self.card_text().count("적용 모델 · aaaaaaa"), 50)
        self.assertTrue(all(card.recall == 3/7 for card in self.view.cards))
        self.view.mode.value = "nominal"
        self.view._render()
        self.assert_no_evaluation_rows()
        self.assertEqual([card.evaluation for card in self.view.archived], original)

    def test_retired_client_sort_resets_to_default_without_hiding_cards(self):
        for value in ("recall_desc", "recall_asc", "pdr_desc", "pdr_asc", "unknown_sort", None):
            with self.subTest(value=value):
                self.view.sort.value = value
                self.assertEqual(self.view._render(), self.cards)
                self.assertEqual(self.view.sort.value, "")
                self.assert_no_evaluation_rows()

    def test_outage_sort_control_and_pdr_filter_readouts_work_in_both_modes(self):
        with self.root:
            control = LibraryView._select("지도 정렬", SORTS, "", lambda: None, "sort")
        self.assertEqual(set(control.options), {"", "outages_asc", "outages_desc"})
        original = deepcopy([card.flights for card in self.cards])
        self.view.metric.value = "pdr"
        for mode in MODES:
            self.view.mode.value = mode
            first_asc, first_desc = (self.cards[0], self.cards[-1]) if mode == "v21" else (self.cards[-1], self.cards[0])
            for order, first in (("outages_asc", first_asc), ("outages_desc", first_desc)):
                self.view.sort.value = order
                self.assertEqual(self.view._render()[0], first)
                self.assertEqual(len(self.view.buttons), 50)
                rendered = self.card_text()
                self.assertEqual(sum("PDR" in line for line in rendered), 50)
                self.assertEqual(sum("수색망 단절" in line for line in rendered), 50)
                for card in self.cards:
                    expected = int(card.flights[mode].metrics["persistent_onsets"])
                    self.assertEqual(str(self.view.buttons[card.region]._props.get("data-outage-count")), str(expected))
                self.assertFalse(any("탐지율" in line for line in rendered))
        self.assertEqual([card.flights for card in self.cards], original)


if __name__ == "__main__":
    unittest.main()
