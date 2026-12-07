"""Exercise bounded queue supervision using isolated fake flights and temp databases.

No research model, actual region, installed result store or network is used.
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from nicegui_dashboard import team_update
from nicegui_dashboard.team_source import WorkerInterrupted
from nicegui_dashboard.team_update import TeamUpdates, UpdateCancelled


@contextmanager
def unlocked(*_args, **_kwargs):
    yield True


class ParallelTeamUpdateTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="dashboard-parallel-queue-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.code = self.root / "code"
        self.code.mkdir()
        self.sha = "a" * 40

    def manager(self, workers=2):
        manager = TeamUpdates(self.root / "results", self.root / "state", resume=False,
                              max_workers=workers)
        self.enterContext(patch.object(manager, "_launch"))
        self.enterContext(patch.object(manager, "_available", return_value=True))
        self.enterContext(patch.object(manager, "_execution_guard", side_effect=unlocked))
        self.enterContext(patch.object(team_update, "prepare_version", return_value=self.code))
        self.enterContext(patch.object(team_update, "worker_capacity", side_effect=lambda requested: requested,
                                      create=True))
        return manager

    def batch(self, manager, regions, *, workers=2, states=None, sha=None):
        with manager.connection() as db:
            bid = db.execute(
                "INSERT INTO batches(sha,source,core,python,added,workers) VALUES(?,?,?,?,?,?)",
                (sha or self.sha, str(self.root / "source"), str(self.root / "core"),
                 sys.executable, "fixture", workers)).lastrowid
            for region in regions:
                state = (states or {}).get(region, "queued")
                db.execute("INSERT INTO jobs(batch,region,state,phase,message) VALUES(?,?,?,?,?)",
                           (bid, region, state, state, "fixture"))
        return bid

    @staticmethod
    def pin(job):
        return {"v21": {"run_id": "team-" + job["region"], "revision": "rev-" + job["sha"][:8]}}

    def launch_thread(self, manager):
        errors = []
        def serve():
            try:
                manager.run_worker()
            except BaseException as exc:
                errors.append(exc)
        thread = threading.Thread(target=serve)
        thread.start()
        return thread, errors

    def finish(self, thread, errors):
        thread.join(timeout=8)
        self.assertFalse(thread.is_alive(), "The queue supervisor must release its worker threads")
        self.assertEqual(errors, [])

    def test_only_two_regions_are_claimed_and_running_at_once(self):
        manager = self.manager()
        self.batch(manager, ["one", "two", "three", "four", "five"])
        both_started, release = threading.Event(), threading.Event()
        mutex = threading.Lock()
        calls, active, peak = [], 0, 0

        def capture(job, code):
            nonlocal active, peak
            self.assertEqual(code, self.code)
            with mutex:
                calls.append(job["region"])
                active += 1
                peak = max(peak, active)
                if active == 2:
                    both_started.set()
            try:
                if not release.wait(5):
                    raise TimeoutError("The parallel test did not release its two fake flights")
                return self.pin(job)
            finally:
                with mutex:
                    active -= 1

        with patch.object(manager, "_capture", side_effect=capture):
            thread, errors = self.launch_thread(manager)
            try:
                self.assertTrue(both_started.wait(5), "Two independent regions must overlap")
                with manager.connection() as db:
                    counts = dict(db.execute("SELECT state,count(*) FROM jobs GROUP BY state"))
                self.assertEqual(counts, {"queued": 3, "running": 2},
                                 "Do not preclaim all waiting regions into an executor backlog")
            finally:
                release.set()
                self.finish(thread, errors)
        self.assertEqual(peak, 2)
        self.assertCountEqual(calls, ["one", "two", "three", "four", "five"])
        self.assertEqual(manager.batch()["completed"], 5)

    def test_failure_keeps_old_result_and_other_region_finishes(self):
        manager = self.manager()
        old_sha = "b" * 40
        old_batch = self.batch(manager, ["one"], workers=1, states={"one": "completed"}, sha=old_sha)
        old_pin = {"v21": {"run_id": "old-one", "revision": "old-revision"}}
        with manager.connection() as db:
            db.execute("UPDATE jobs SET phase='published',flights=?,finished_at='old' WHERE batch=?",
                       (json.dumps(old_pin), old_batch))
        self.batch(manager, ["one", "two"])
        def capture(job, code):
            if job["region"] == "one":
                raise ValueError("intentional failed region")
            return self.pin(job)
        with patch.object(manager, "_capture", side_effect=capture):
            manager.run_worker()
        self.assertEqual(manager.status("one")["state"], "failed")
        self.assertEqual(manager.current("one")["sha"], old_sha)
        self.assertEqual(manager.current("one")["flights"], old_pin)
        self.assertEqual(manager.current("two")["sha"], self.sha)

    def test_cancel_stops_both_active_and_does_not_start_waiting_regions(self):
        manager = self.manager()
        bid = self.batch(manager, ["one", "two", "three", "four"])
        entered, mutex = threading.Event(), threading.Lock()
        calls = []
        def capture(job, code):
            with mutex:
                calls.append(job["region"])
                if len(calls) == 2:
                    entered.set()
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                if manager._cancel_requested(job["id"]):
                    raise UpdateCancelled()
                time.sleep(.005)
            raise TimeoutError("Cancellation did not reach both fake recorders")
        with patch.object(manager, "_capture", side_effect=capture):
            thread, errors = self.launch_thread(manager)
            try:
                self.assertTrue(entered.wait(5))
                manager.cancel(bid)
            finally:
                manager.cancel(bid)
                self.finish(thread, errors)
        self.assertEqual(len(calls), 2)
        self.assertEqual(manager.batch()["cancelled"], 4)
        with manager.connection() as db:
            self.assertFalse(manager._active(db))

    def test_cancel_terminates_both_real_recorder_children(self):
        manager = self.manager()
        bid = self.batch(manager, ["one", "two", "three"])
        # Only the process boundary is real: these children print a marker and
        # sleep. They import no research code and publish no region result.
        children, calls, mutex = [], [], threading.Lock()
        popen = subprocess.Popen
        def spawn(*args, **kwargs):
            process = popen(*args, **kwargs)
            argv = args[0] if args else kwargs.get("args", [])
            if isinstance(argv, list) and "timeit" in argv:
                with mutex:
                    children.append(process)
            return process
        def capture(job, code):
            calls.append(job["region"])
            manager._run_recorder(job, ["timeit", "-n", "1", "-r", "1",
                                       "import time; print('parallel-ready', flush=True); time.sleep(30)"])
            return self.pin(job)
        def ready():
            logs = list((manager.work / "attempts").glob("job-*/flight.log"))
            return len(logs) == 2 and all(b"parallel-ready" in path.read_bytes() for path in logs)

        with patch.object(manager, "_capture", side_effect=capture), \
                patch.object(team_update.subprocess, "Popen", side_effect=spawn):
            thread, errors = self.launch_thread(manager)
            try:
                deadline = time.monotonic() + 8
                while time.monotonic() < deadline and not ready():
                    time.sleep(.01)
                self.assertTrue(ready(), "Both private recorder processes must start before cancellation")
                began = time.monotonic()
                manager.cancel(bid)
            finally:
                manager.cancel(bid)
                thread.join(timeout=8)
                # Clean up only handles created by this test if its assertions
                # expose a process-boundary regression.
                if thread.is_alive():
                    for process in tuple(children):
                        if process.poll() is not None:
                            continue
                        if os.name == "nt":
                            subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                           stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW,
                                           timeout=5, check=False)
                        else:
                            os.killpg(process.pid, signal.SIGTERM)
                    thread.join(timeout=5)
                self.finish(thread, errors)
        self.assertLess(time.monotonic() - began, 8)
        self.assertEqual(len(children), 2)
        self.assertTrue(all(process.poll() is not None for process in children))
        self.assertEqual(len(calls), 2)
        self.assertEqual(manager.batch()["cancelled"], 3)

    def test_interruption_requeues_one_and_stops_claiming_until_resume(self):
        manager = self.manager()
        self.batch(manager, ["one", "two", "three", "four"])
        barrier = threading.Barrier(2)
        calls = []
        def interrupted(job, code):
            calls.append(job["region"])
            barrier.wait(timeout=5)
            if job["region"] == "one":
                raise WorkerInterrupted("fixture child was interrupted")
            time.sleep(.08)  # Let the interrupted future notify the supervisor first.
            return self.pin(job)
        with patch.object(manager, "_capture", side_effect=interrupted):
            manager.run_worker()
        self.assertCountEqual(calls, ["one", "two"])
        self.assertEqual(manager.status("one")["state"], "queued")
        self.assertEqual(manager.status("two")["state"], "completed")
        self.assertEqual(manager.batch()["queued"], 3)
        with patch.object(manager, "_capture", side_effect=lambda job, code: self.pin(job)) as capture:
            manager.run_worker()
        self.assertEqual(capture.call_count, 3)
        self.assertEqual(manager.batch()["completed"], 4)

    def test_previous_running_jobs_resume_and_cancelling_jobs_stay_cancelled(self):
        manager = self.manager()
        self.batch(manager, ["one", "two", "three"],
                   states={"one": "running", "two": "cancelling", "three": "queued"})
        with patch.object(manager, "_capture", side_effect=lambda job, code: self.pin(job)) as capture:
            manager.run_worker()
        self.assertCountEqual([call.args[0]["region"] for call in capture.call_args_list], ["one", "three"])
        self.assertEqual(manager.status("two")["state"], "cancelled")
        self.assertEqual(manager.batch()["completed"], 2)

    def test_pinned_single_worker_batch_remains_sequential(self):
        manager = self.manager(workers=2)
        self.batch(manager, ["one", "two", "three"], workers=1)
        calls = []
        def capture(job, code):
            calls.append(job["region"])
            with manager.connection() as db:
                running = db.execute("SELECT count(*) FROM jobs WHERE state='running'").fetchone()[0]
            self.assertEqual(running, 1)
            return self.pin(job)
        with patch.object(manager, "_capture", side_effect=capture):
            manager.run_worker()
        self.assertEqual(calls, ["one", "two", "three"])
        self.assertEqual(manager.batch()["completed"], 3)

    def test_resource_gate_reduces_a_two_worker_batch_to_one(self):
        manager = self.manager(workers=2)
        self.batch(manager, ["one", "two", "three"], workers=2)
        running_counts = []
        def capture(job, code):
            with manager.connection() as db:
                running_counts.append(db.execute("SELECT count(*) FROM jobs WHERE state='running'").fetchone()[0])
            return self.pin(job)
        with patch.object(team_update, "worker_capacity", return_value=1, create=True) as capacity, \
                patch.object(manager, "_capture", side_effect=capture):
            manager.run_worker()
        capacity.assert_any_call(2)
        self.assertEqual(running_counts, [1, 1, 1])
        self.assertEqual(manager.batch()["completed"], 3)

    def test_worker_limit_is_validated_and_enqueued_with_the_batch(self):
        for invalid in (0, 3, -1, True, 1.5, "2"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                TeamUpdates(self.root / "invalid", resume=False, max_workers=invalid)
        manager = self.manager()
        manager._enqueue(["one", "two"], self.sha, self.root / "source", self.root / "core", Path(sys.executable))
        with manager.connection() as db:
            self.assertEqual(db.execute("SELECT workers FROM batches").fetchone()[0], 2)

    def test_legacy_database_batches_default_to_one_worker(self):
        manager = self.manager()
        with manager.connection() as db:
            db.execute("ALTER TABLE batches DROP COLUMN workers")
            db.execute("INSERT INTO batches(sha,source,core,python,added) VALUES(?,?,?,?,?)",
                       (self.sha, "source", "core", sys.executable, "old"))
        restored = TeamUpdates(manager.output_root, manager.state_root, resume=False, max_workers=2)
        with restored.connection() as db:
            self.assertEqual(db.execute("SELECT workers FROM batches").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
