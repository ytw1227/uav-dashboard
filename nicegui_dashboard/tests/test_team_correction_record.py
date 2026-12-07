from copy import deepcopy
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from nicegui_dashboard.team_correction_record import (SOURCE, execution_stamp, load_execution,
                                                      payload_digest, store_execution, write_execution)


class CorrectionRecordTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bundle = self.root / 'bundles/team-12345678/rev-12345678'
        self.bundle.mkdir(parents=True)
        self.manifest = dict(run_id='team-12345678', bundle_revision='rev-12345678',
                             team_commit='a'*40, map_hash='b'*64, model_sha256='c'*64,
                             simulation_end_s=5., artifacts={'data.sqlite': {'sha256': 'd'*64}},
                             fleet=[{'id': 'uav-3', 'role': 'relay'}])
        (self.bundle / 'manifest.json').write_text(json.dumps(self.manifest), encoding='utf-8')
        request = dict(id='request-1', type='intervention', start_s=1., related_uav_ids=['uav-3'],
                       source_detail={'published_s': 1.2, 'old_offset': [20., 0.], 'new_offset': [0., 0.]})
        receipt = dict(id='receipt-1', type='applied_command', start_s=1.3, related_uav_ids=['uav-3'],
                       offset_index=0, offset_xy_m=[0., 0.], source_command_s=1.2)
        with closing(sqlite3.connect(self.bundle / 'data.sqlite')) as db:
            db.execute('CREATE TABLE events(start_s REAL,event_id TEXT,type TEXT,payload TEXT)')
            for event in [request, receipt]:
                db.execute('INSERT INTO events VALUES(?,?,?,?)',
                           (event['start_s'], event['id'], event['type'], json.dumps(event)))
            db.commit()
        self.recording = dict(schema_version=1, source=SOURCE, segments=[
            dict(id='leg-1', drone_id='uav-3', received_s=1.3, offset_index=0, start_s=2., end_s=2.1,
                 points=[dict(time_s=2., x=0., y=0., z=50.), dict(time_s=2.1, x=.1, y=0., z=50.)],
                 proof={'actual_end_node': 2, 'reference_end_node': 1})])
        self.proof = {'positions_equal': True, 'algorithm_unchanged': True}

    def publish(self, recording=None, verification=None):
        return write_execution(self.root, self.manifest, recording or self.recording,
                               verification if verification is not None else self.proof)

    def test_old_flight_has_no_invented_execution(self):
        data = load_execution(self.bundle, self.manifest)
        self.assertEqual(data['status'], 'not_recorded')
        self.assertEqual(data['segments'], [])
        self.assertIsNone(execution_stamp(self.bundle))

    def test_next_capture_embeds_verified_execution_without_a_hash_cycle(self):
        store_execution(self.bundle, self.manifest, {'_correction_execution_recording': self.recording}, {})
        self.assertIn('correction_execution.json', self.manifest['artifacts'])
        (self.bundle / 'manifest.json').write_text(json.dumps(self.manifest), encoding='utf-8')
        data = load_execution(self.bundle, self.manifest)
        self.assertEqual(data['status'], 'available')
        self.assertEqual(data['segments'][0]['command_id'], 'request-1')
        self.assertNotIn('manifest_sha256', data['identity'])

    def test_verified_zero_offset_return_is_valid_and_pinned_to_original_command(self):
        before = (self.bundle / 'manifest.json').read_bytes()
        self.publish()
        segment = load_execution(self.bundle, self.manifest)['segments'][0]
        self.assertEqual((segment['command_s'], segment['command_id'], segment['receipt_id']),
                         (1., 'request-1', 'receipt-1'))
        self.assertEqual((self.bundle / 'manifest.json').read_bytes(), before)
        self.assertIsNotNone(execution_stamp(self.bundle))

    def test_capture_without_source_position_parity_is_not_attached(self):
        with self.assertRaises(ValueError):
            self.publish(verification={'algorithm_unchanged': True})

    def test_motion_not_linked_to_actual_receipt_is_rejected(self):
        recording = deepcopy(self.recording)
        recording['segments'][0]['received_s'] = 1.1
        with self.assertRaises(ValueError):
            self.publish(recording)

    def test_same_reference_and_actual_execution_is_not_a_correction_segment(self):
        recording = deepcopy(self.recording)
        recording['segments'][0]['proof']['reference_end_node'] = 2
        with self.assertRaises(ValueError):
            self.publish(recording)

    def test_rebroadcast_links_to_the_latest_original_request(self):
        with closing(sqlite3.connect(self.bundle / 'data.sqlite')) as db:
            raw = json.loads(db.execute("SELECT payload FROM events WHERE type='applied_command'").fetchone()[0])
            raw['source_command_s'] = 1.25
            db.execute("UPDATE events SET payload=? WHERE type='applied_command'", (json.dumps(raw),))
            db.commit()
        self.publish()
        self.assertEqual(load_execution(self.bundle, self.manifest)['segments'][0]['command_s'], 1.)

    def test_pre_receipt_or_reversed_position_time_is_rejected(self):
        for key, value in [('start_s', 1.2), ('points', [dict(time_s=2.1, x=0., y=0., z=50.),
                                                      dict(time_s=2., x=.1, y=0., z=50.)])]:
            recording = deepcopy(self.recording)
            recording['segments'][0][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.publish(recording)

    def test_another_revision_or_changed_bundle_cannot_supply_execution(self):
        self.publish()
        changed = {**self.manifest, 'team_commit': 'e'*40}
        with self.assertRaises(ValueError):
            load_execution(self.bundle, changed)
        (self.bundle / 'manifest.json').write_text('{}', encoding='utf-8')
        with self.assertRaises(ValueError):
            load_execution(self.bundle, self.manifest)

    def test_coordinate_tampering_is_rejected(self):
        path = self.publish()
        data = json.loads(path.read_text(encoding='utf-8'))
        data['segments'][0]['points'][0]['x'] = 500
        path.write_text(json.dumps(data), encoding='utf-8')
        with self.assertRaises(ValueError):
            load_execution(self.bundle, self.manifest)


if __name__ == '__main__':
    unittest.main()
