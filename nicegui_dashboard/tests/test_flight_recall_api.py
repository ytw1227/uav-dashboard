"""The current-flight endpoint must read the requested immutable flight only."""
from copy import deepcopy
from unittest import TestCase
from unittest.mock import patch

from nicegui_dashboard.tests import test_team_operations_api as routing


class CurrentFlightRecallRouteTests(TestCase):
    # Reuse the existing sealed-store route fixture, not its operations assertions.
    def setUp(self):
        fixture = routing.OperationsRouteTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        self.manifest, self.fixture = fixture.manifest, fixture.fixture
        self.client, self.url = fixture.client, fixture.url

    def test_pinned_current_flight_is_not_the_reference_evaluation(self):
        before = deepcopy(self.manifest)
        payload = dict(status='available', identity=dict(run_id=self.manifest['run_id'],
                       revision=self.manifest['bundle_revision'],
                       **{key:self.manifest.get(key) for key in ('region','team_commit','map_hash','model_sha256')}),
                       timeline=[dict(time_s=0)])
        with patch('nicegui_dashboard.flight_recall.load_flight_recall', return_value=payload) as load:
            response = self.client.get(self.url.replace('/operations', '/causal-recall'))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), payload)
        root = self.fixture.root / 'bundles' / self.manifest['run_id'] / self.manifest['bundle_revision']
        load.assert_called_once_with(root)
        self.assertEqual(self.manifest, before)
        self.assertIn('no-cache', response.headers['cache-control'])

    def test_invalid_current_flight_record_is_explicitly_unavailable(self):
        with patch('nicegui_dashboard.flight_recall.load_flight_recall', side_effect=ValueError('missing telemetry')):
            with self.assertLogs('nicegui_dashboard.team_replay_data', level='WARNING'):
                response = self.client.get(self.url.replace('/operations', '/causal-recall'))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['status'], 'unavailable')
        self.assertEqual(response.json()['identity']['run_id'], self.manifest['run_id'])
        self.assertNotIn('recall', response.json())

    def test_missing_revision_cannot_return_a_different_flights_result(self):
        with patch('nicegui_dashboard.flight_recall.load_flight_recall') as load:
            response = self.client.get(self.url.replace('/operations', '/causal-recall')
                                       .replace(self.manifest['bundle_revision'], 'revision-does-not-exist'))
        self.assertEqual(response.status_code, 404)
        load.assert_not_called()
