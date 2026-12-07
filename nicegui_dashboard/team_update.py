"""Durable, bounded regional captures at a pinned team revision."""
import argparse
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import signal
from threading import Event

from result_service.dashboard_contract.validation import confined, read_json, sha256
from .team_baseline_record import load_comparison, nominal_bundle
from .team_runtime import file_lock, map_coverage, prepare_version, research_runtime
from .team_source import WorkerInterrupted, check_worker_exit, source_path, source_status
from .update_resources import worker_capacity


PROJECT = Path(__file__).resolve().parents[1]
REGION = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
SHA = re.compile(r"[0-9a-f]{40}")
SCHEMA = """
CREATE TABLE IF NOT EXISTS batches (
    id INTEGER PRIMARY KEY, sha TEXT NOT NULL, source TEXT NOT NULL, core TEXT NOT NULL,
    python TEXT NOT NULL, added TEXT NOT NULL, quota_gib REAL NOT NULL DEFAULT 4.0,
    workers INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY, batch INTEGER NOT NULL REFERENCES batches(id),
    region TEXT NOT NULL, state TEXT NOT NULL, phase TEXT NOT NULL, message TEXT NOT NULL,
    finished_at TEXT, flights TEXT, UNIQUE(batch,region)
);
CREATE INDEX IF NOT EXISTS job_region ON jobs(region,id);
"""


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class UpdateCancelled(Exception):
    pass


class TeamUpdates:
    def __init__(self, output_root, state_root=None, *, resume=True, max_output_gib=4.0, max_workers=1):
        if type(max_workers) is not int or max_workers not in (1, 2):
            raise ValueError("동시 지역 계산 수는 1 또는 2여야 합니다.")
        self.max_workers = max_workers
        self.quota = float(max_output_gib)
        if not math.isfinite(self.quota) or self.quota <= 0:
            raise ValueError("결과 보관소 용량은 0보다 커야 합니다.")
        self.output_root = Path(output_root).resolve()
        self.state_root = Path(state_root or self.output_root.parent / "team-update").resolve()
        key = hashlib.sha256(os.path.normcase(str(self.output_root)).encode()).hexdigest()[:16]
        self.work = self.state_root / "stores" / key
        self.work.mkdir(parents=True, exist_ok=True)
        self.db = self.work / "updates.sqlite"
        self._coverage = None
        self._worker_stopping = Event()
        with self.connection() as conn:
            conn.executescript(SCHEMA)
            conn.execute("BEGIN IMMEDIATE")
            columns = {r["name"] for r in conn.execute("PRAGMA table_info(batches)")}
            if "quota_gib" not in columns:
                conn.execute("ALTER TABLE batches ADD COLUMN quota_gib REAL NOT NULL DEFAULT 4.0")
            if "workers" not in columns:
                # Existing requests keep their original sequential scheduling.
                conn.execute("ALTER TABLE batches ADD COLUMN workers INTEGER NOT NULL DEFAULT 1")
            pending = self._active(conn)
        if resume and pending:
            self._launch()

    @contextmanager
    def connection(self):
        with closing(sqlite3.connect(self.db, timeout=15)) as conn:
            conn.row_factory = sqlite3.Row
            with conn:
                yield conn

    @staticmethod
    def _active(conn):
        return conn.execute("SELECT 1 FROM jobs WHERE state IN ('running','queued','cancelling') LIMIT 1").fetchone() is not None

    def cancel(self, batch_id):
        with self.connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("UPDATE jobs SET state='cancelled',phase='cancelled',message=?,finished_at=? "
                         "WHERE batch=? AND state='queued'", ("사용자 요청으로 갱신 중단", now(), batch_id))
            conn.execute("UPDATE jobs SET state='cancelling',phase='cancelling',message=? "
                         "WHERE batch=? AND state='running'", ("실행 중인 비행을 중단하는 중", batch_id))

    def _cancel_requested(self, job_id):
        with self.connection() as conn:
            row = conn.execute("SELECT state FROM jobs WHERE id=?", (job_id,)).fetchone()
        return row is not None and row["state"] in ("cancelling", "cancelled")

    def start(self, region, sha):
        return self.start_many([region], sha)

    def resume_demo_regions(self, batch_id, sha):
        """Extend an already requested all-region batch when its demo scenes become runnable."""
        def verify_latest(conn):
            latest = conn.execute("SELECT * FROM batches ORDER BY id DESC LIMIT 1").fetchone()
            if latest is None or latest["id"] != batch_id or latest["sha"] != sha:
                raise ValueError("요청한 전체 실행의 번호 또는 팀 코드 버전이 달라졌습니다.")
            return latest

        with self.connection() as conn:
            batch = verify_latest(conn)
        source = Path(batch["source"])
        source_status(source)
        approved = map_coverage(source, sha, Path(batch["core"]))
        with self.connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            verify_latest(conn)
            rows = conn.execute("SELECT id,region,state FROM jobs WHERE batch=?", (batch_id,)).fetchall()
            if {r["region"] for r in rows} != set(approved):
                raise ValueError("전체 지역 실행에서만 제외됐던 시연 지도를 이어갈 수 있습니다.")
            added = [r["id"] for r in rows if r["state"] == "unavailable"
                     and approved[r["region"]]["eligible"] and approved[r["region"]]["input_mode"] == "dashboard_demo"]
            conn.executemany("UPDATE jobs SET state='queued',phase='queued',message=?,finished_at=NULL "
                             "WHERE id=? AND state='unavailable'", [
                                 ("시연 지도를 확인해 같은 팀 버전으로 실행 대기 중", job) for job in added])
        if added:
            # The old worker queries this same queue after each flight. An extra
            # wake is harmless under its OS lock and covers a concurrent worker exit.
            self._launch()
        return len(added)

    def coverage(self, sha, *, refresh=False):
        path = source_path()
        if not SHA.fullmatch(str(sha)) or source_status(path)["commit"] != sha:
            raise ValueError("팀 코드 버전이 바뀌었습니다. 현재 버전을 확인하세요.")
        core, _ = research_runtime()
        stamp = (path, sha, core)
        if refresh or not self._coverage or self._coverage[0] != stamp:
            self._coverage = (stamp, map_coverage(path, sha, core))
        return self._coverage[1]

    def start_many(self, regions, sha):
        path = source_path()
        version = source_status(path)
        if not SHA.fullmatch(str(sha)) or version["commit"] != sha:
            raise ValueError("팀 코드 버전이 바뀌었습니다. 현재 표시된 버전을 다시 확인하세요.")
        core, python = research_runtime()
        approved = self.coverage(sha, refresh=True)
        regions = list(dict.fromkeys(regions))
        if not regions or any(not isinstance(r, str) or not REGION.fullmatch(r) or r not in approved for r in regions):
            raise ValueError("실행 가능한 지도 목록에서 지역을 선택하세요.")
        return self._enqueue(regions, sha, path, core, python, approved)

    def _enqueue(self, regions, sha, path, core, python, approved=None):
        with self.connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if self._active(conn):
                raise ValueError("이미 지역 갱신이 진행 중입니다. 실행 현황을 확인하세요.")
            bid = conn.execute("INSERT INTO batches(sha,source,core,python,added,quota_gib,workers) VALUES(?,?,?,?,?,?,?)",
                               (sha, str(path), str(core), str(python), now(), self.quota, self.max_workers)).lastrowid
            for region in regions:
                if approved and not approved[region]["eligible"]:
                    conn.execute("INSERT INTO jobs(batch,region,state,phase,message,finished_at) VALUES(?,?,?,?,?,?)",
                                 (bid, region, "unavailable", "unavailable", approved[region]["reason"], now()))
                    continue
                current = next(self._published(conn, region), None)
                if current and current["sha"] == sha:
                    pin = current["flights"]["v21"]
                    bundle = self.output_root / "bundles" / pin["run_id"] / pin["revision"]
                    manifest = read_json(bundle / "manifest.json")
                    try:
                        missing = self._missing(bundle, manifest) if manifest.get("adapter_id") == "team-halfsec" else []
                    except (KeyError, ValueError, TypeError, OSError) as exc:
                        conn.execute("INSERT INTO jobs(batch,region,state,phase,message,finished_at) VALUES(?,?,?,?,?,?)",
                                     (bid, region, "failed", "failed", f"보관된 비교 기록 확인 필요 · {exc}", now()))
                        continue
                    if missing:
                        conn.execute("INSERT INTO jobs(batch,region,state,phase,message,flights) VALUES(?,?,?,?,?,?)",
                                     (bid, region, "queued", "pair_pending", "기존 비행 보완 대기 · " + ", ".join(missing),
                                      json.dumps(current["flights"])))
                    else:
                        conn.execute("INSERT INTO jobs(batch,region,state,phase,message,finished_at,flights) VALUES(?,?,?,?,?,?,?)",
                                     (bid, region, "completed", "reused", "이 버전으로 등록한 기록을 사용합니다.",
                                      current["finished_at"], json.dumps(current["flights"])))
                else:
                    conn.execute("INSERT INTO jobs(batch,region,state,phase,message) VALUES(?,?,?,?,?)",
                                 (bid, region, "queued", "queued", "차례를 기다리는 중"))
            launch = self._active(conn)
        if launch:
            try:
                self._launch()
            except OSError as exc:
                with self.connection() as conn:
                    conn.execute("UPDATE jobs SET state='failed',phase='failed',message=?,finished_at=? WHERE batch=? AND state='queued'",
                                 (f"실행 프로세스를 시작하지 못했습니다. {exc}", now(), bid))
                raise RuntimeError("실행 프로세스를 시작하지 못했습니다. 실행 현황을 확인하세요.") from exc
        return self.batch()

    def retry(self):
        with self.connection() as conn:
            batch = conn.execute("SELECT * FROM batches ORDER BY id DESC LIMIT 1").fetchone()
            if batch:
                regions = [r[0] for r in conn.execute("SELECT region FROM jobs WHERE batch=? AND state='failed' ORDER BY id", (batch["id"],))]
            if not batch or not regions:
                raise ValueError("다시 실행할 실패 지역이 없습니다.")
        return self._enqueue(regions, batch["sha"], batch["source"], batch["core"], batch["python"])

    def _launch(self):
        argv = [sys.executable, "-B", "-m", "nicegui_dashboard.team_update", "--output-root", str(self.output_root),
                "--state-root", str(self.state_root)]
        kwargs = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
        with (self.work / "worker.log").open("ab") as log:
            subprocess.Popen(argv, cwd=PROJECT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                             env=dict(os.environ, PYTHONUTF8="1"), **kwargs)

    @staticmethod
    def _row(row):
        if row is None:
            return None
        data = dict(row)
        if data.get("flights"):
            data["flights"] = json.loads(data["flights"])
        return data

    def status(self, region):
        with self.connection() as conn:
            row = conn.execute("SELECT jobs.*,b.sha FROM jobs JOIN batches b ON b.id=jobs.batch WHERE region=? ORDER BY jobs.id DESC LIMIT 1",
                               (region,)).fetchone()
        return self._row(row) or {"state": "idle", "region": region, "sha": "", "phase": "", "message": "", "flights": None}

    def batch(self):
        with self.connection() as conn:
            batch = conn.execute("SELECT id,sha,workers FROM batches ORDER BY id DESC LIMIT 1").fetchone()
            if not batch:
                return None
            pending = conn.execute("SELECT id,region,flights FROM jobs WHERE batch=? AND state='queued' AND flights IS NOT NULL",
                                   (batch["id"],)).fetchall()
            for item in pending:
                # A repair can also finish while the worker is still flying another region.
                pin = json.loads(item["flights"])["v21"]
                bundle = self.output_root / "bundles" / pin["run_id"] / pin["revision"]
                try:
                    if not (nominal_bundle(bundle) / "READY").is_file():
                        continue
                    manifest = read_json(bundle / "manifest.json")
                    if ((manifest["region"], manifest["team_commit"]) != (item["region"], batch["sha"])
                            or self._missing(bundle, manifest)):
                        continue
                except (KeyError, ValueError, TypeError, OSError):
                    continue  # The recorder will report the validation error on its own job.
                conn.execute("UPDATE jobs SET state='completed',phase='reused',message=?,finished_at=? "
                             "WHERE id=? AND state='queued' AND flights=?",
                             ("등록된 비행에 같은 조건의 비교 결과를 반영했습니다.", now(), item["id"], item["flights"]))
            items = [self._row(r) for r in conn.execute("SELECT region,state,phase,message,finished_at FROM jobs WHERE batch=? ORDER BY id", (batch["id"],))]
        counts = {k: sum(item["state"] == k for item in items) for k in ("queued","running","completed","failed","unavailable","cancelling","cancelled")}
        running_regions = [item["region"] for item in items if item["state"] == "running"]
        return {**dict(batch), **counts, "total": len(items), "items": items,
                "active": bool(counts["queued"] + counts["running"] + counts["cancelling"]),
                "region": next(iter(running_regions), None), "running_regions": running_regions}

    def _published(self, conn, region):
        rows = conn.execute("""SELECT sha,region,flights,finished_at FROM jobs JOIN batches b ON b.id=batch
                               WHERE region=? AND state='completed' AND phase='published' ORDER BY jobs.id DESC""", (region,))
        for raw in rows:
            row = self._row(raw)
            if self._available(row["flights"], region, row["sha"]):
                yield row

    def _available(self, flights, region, commit):
        """Recheck sealed identity and file sizes; full replay hashes were checked at registration."""
        if not isinstance(flights, dict) or "v21" not in flights:
            return False
        for pair in flights.values():
            if not isinstance(pair, dict) or not all(isinstance(pair.get(k), str) and REGION.fullmatch(pair[k])
                                                     for k in ("run_id", "revision")):
                return False
            try:
                root = confined(self.output_root, Path("bundles") / pair["run_id"] / pair["revision"], must_exist=False)
                ready = read_json(confined(root, "READY"), 4096)
                path = confined(root, "manifest.json")
                manifest = read_json(path)
                if not isinstance(ready, dict) or ready.get("manifest_sha256") != sha256(path):
                    return False
                identity = {"run_id": pair["run_id"], "bundle_revision": pair["revision"], "region": region, "team_commit": commit}
                if not isinstance(manifest, dict) or any(manifest.get(k) != v for k, v in identity.items()):
                    return False
                artifacts = manifest.get("artifacts")
                if not isinstance(artifacts, dict) or not {"scene.json","data.sqlite"} <= artifacts.keys():
                    return False
                for name, reference in artifacts.items():
                    if not isinstance(reference, dict) or type(reference.get("size_bytes")) is not int:
                        return False
                    if confined(root, name).stat().st_size != reference["size_bytes"]:
                        return False
            except (OSError, ValueError):
                return False
        return True

    def current(self, region):
        with self.connection() as conn:
            return next(self._published(conn, region), None)

    def history(self, region):
        with self.connection() as conn:
            return list(self._published(conn, region))

    def _set(self, job_id, state, phase, message, flights=None):
        with self.connection() as conn:
            conn.execute("UPDATE jobs SET state=?,phase=?,message=?,finished_at=?,flights=COALESCE(?,flights) WHERE id=? "
                         "AND (state NOT IN ('cancelling','cancelled') OR ?='cancelled')",
                         (state, phase, message, now() if state in ("failed", "completed", "cancelled") else None,
                          json.dumps(flights) if flights else None, job_id, state))

    def _run_recorder(self, job, arguments):
        request_dir = self.work / "attempts" / f"job-{job['id']}"
        request_dir.mkdir(parents=True, exist_ok=True)
        log_path = request_dir / "flight.log"
        if self._cancel_requested(job["id"]):
            raise UpdateCancelled()
        with log_path.open("ab") as out:
            options = {"creationflags":subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session":True}
            result = subprocess.Popen([job["python"], "-B", "-m", *arguments], cwd=PROJECT,
                                    stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                    env=dict(os.environ, PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1", UAV_RESULT_MAX_GIB=str(job["quota_gib"]),
                                             OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1", MKL_NUM_THREADS="1"), **options)
            while result.poll() is None:
                if self._cancel_requested(job["id"]):
                    if os.name == "nt":
                        subprocess.run(["taskkill", "/PID", str(result.pid), "/T", "/F"],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                       creationflags=subprocess.CREATE_NO_WINDOW, check=False)
                    else:
                        os.killpg(result.pid, signal.SIGTERM)
                    result.wait(timeout=15)
                    raise UpdateCancelled()
                try:
                    result.wait(timeout=.5)
                except subprocess.TimeoutExpired:
                    pass
        if self._cancel_requested(job["id"]):
            raise UpdateCancelled()
        if result.returncode:
            check_worker_exit(result.returncode)
            with log_path.open("rb") as log:
                log.seek(max(0, log.seek(0, os.SEEK_END) - 3000))
                lines = log.read().decode("utf-8", errors="replace").strip().splitlines()
            detail = lines[-1][-400:] if lines else f"종료 코드 {result.returncode}"
            failure = request_dir / "failure.json"
            if failure.is_file():
                try:
                    message = read_json(failure).get("message")
                    if isinstance(message, str) and message.strip():
                        detail = message.strip()[:400]
                except (OSError, ValueError, AttributeError):
                    pass
            raise RuntimeError(f"{detail} (실행 기록 {log_path.name}, 작업 {request_dir.name})")

    def _capture(self, job, code):
        result_path = self.work / "attempts" / f"job-{job['id']}" / "result.json"
        self._run_recorder(job, ["nicegui_dashboard.team_runtime_child", "--core", job["core"],
                                 "--code", str(code), "--region", job["region"], "--commit", job["sha"],
                                 "--output-root", str(self.output_root), "--result", str(result_path)])
        raw = json.loads(result_path.read_text(encoding="utf-8"))
        if raw.get("team_commit") != job["sha"] or raw.get("region") != job["region"]:
            raise ValueError("결과의 지도 또는 팀 코드 버전이 선택한 실행과 일치하지 않습니다.")
        flights = {"v21":raw.get("v21")}
        if not self._available(flights, job["region"], job["sha"]):
            raise ValueError("완료 결과의 실행 식별자 또는 READY 표시를 확인하지 못했습니다.")
        return flights

    def _paired_replay(self, bundle):
        """A comparison alone cannot replay the baseline on the region card."""
        pair = load_comparison(bundle)
        if not pair:
            return None
        sibling = nominal_bundle(bundle)
        if not (sibling / "READY").is_file():
            return None
        arm = pair["nominal"]
        baseline_pin = {"run_id":sibling.parent.name, "revision":sibling.name}
        if not self._available({"v21":baseline_pin}, arm["region"], arm["team_commit"]):
            raise ValueError("기본 대형 재생 자료의 완료 표시·실험 조건을 확인할 수 없습니다.")
        restored = read_json(sibling / "manifest.json")
        if any(restored.get(key) != value for key, value in arm.items()):
            raise ValueError("기본 대형 재생과 비교에 쓰인 비행이 다릅니다.")
        return pair

    def _missing(self, bundle, _manifest):
        return [] if self._paired_replay(bundle) else ["기본 대형 재생·비교"]

    @contextmanager
    def _execution_guard(self, job, code):
        from .team_runtime import execution_cache_lock
        # Different region labels may alias the same physical map. The research
        # cache uses a fixed pending filename, so serialize those aliases while
        # allowing independent maps to compute in separate child processes.
        with execution_cache_lock(code, job["region"],
                                  cancelled=lambda: self._cancel_requested(job["id"])) as acquired:
            if not acquired or self._cancel_requested(job["id"]):
                raise UpdateCancelled()
            yield

    def _complete_comparison(self, job):
        flights = json.loads(job["flights"])
        if not self._available(flights, job["region"], job["sha"]):
            raise ValueError("비교할 기존 비행의 팀 버전 또는 지도 기록을 확인할 수 없습니다.")
        pin = flights["v21"]
        bundle = self.output_root / "bundles" / pin["run_id"] / pin["revision"]
        if self._paired_replay(bundle):
            return
        code = prepare_version(job["source"], job["sha"], Path(job["core"]), self.state_root)
        with self._execution_guard(job, code):
            self._run_recorder(job, ["nicegui_dashboard.team_baseline", "--output-root", str(self.output_root),
                                     "--snapshot", str(code.parent / "snapshot.json"), "--with-replay",
                                     "--pin", pin["run_id"], pin["revision"]])
        if not self._paired_replay(bundle):
            raise ValueError("같은 비행의 기본 대형 재생과 비교 자료가 등록되지 않았습니다.")

    def _claim_job(self, batch_id=None, excluding=()):
        with self.connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            clause, values = (" AND jobs.batch=?", (batch_id,)) if batch_id is not None else ("", ())
            if excluding:
                clause += " AND jobs.id NOT IN (" + ",".join("?" for _ in excluding) + ")"
                values += tuple(excluding)
            job = conn.execute("""SELECT jobs.id,jobs.batch,region,sha,source,core,python,quota_gib,flights,workers
                                  FROM jobs JOIN batches b ON b.id=batch
                                  WHERE state='queued'""" + clause + " ORDER BY jobs.id LIMIT 1", values).fetchone()
            if job is None:
                return None
            if job["workers"] not in (1, 2):
                raise ValueError("저장된 동시 지역 계산 설정을 확인할 수 없습니다.")
            conn.execute("UPDATE jobs SET state='running',phase='preparing',message=? WHERE id=?",
                         ("선택한 팀 버전과 연구 자료 준비 중", job["id"]))
            return dict(job)

    def _run_job(self, job):
        """Supervise one independent recorder, never run research code in a thread."""
        interrupted = False
        try:
            if self._worker_stopping.is_set():
                self._set(job["id"], "queued", "queued", "먼저 시작한 실행 중단을 확인해 다음에 이어서 진행합니다.")
                return True
            if self._cancel_requested(job["id"]):
                raise UpdateCancelled()
            if job["flights"]:
                self._set(job["id"], "running", "pairing", "등록된 비행과 같은 조건의 기본 대형을 계산하는 중")
                self._complete_comparison(job)
                self._set(job["id"], "completed", "reused", "기존 팀 비행에 같은 버전의 보완 자료를 반영했습니다.")
            else:
                code = prepare_version(job["source"], job["sha"], Path(job["core"]), self.state_root)
                with self._execution_guard(job, code):
                    self._set(job["id"], "running", "simulating", "팀 시뮬레이터 실행 및 결과 검증 중")
                    flights = self._capture(job, code)
                self._set(job["id"], "completed", "published", "검증한 비행을 지역 카드에 반영했습니다.", flights)
        except UpdateCancelled:
            self._set(job["id"], "cancelled", "cancelled", "사용자 요청으로 갱신 중단")
        except WorkerInterrupted:
            # Notify other supervisory threads before requeueing this attempt.
            # Its existing recorder lock protects orphaned children on resume.
            self._worker_stopping.set()
            self._set(job["id"], "queued", "queued", "PC에서 실행이 중단됐습니다. 대시보드를 다시 열면 이어갑니다.")
            interrupted = True
        except Exception as exc:
            self._set(job["id"], "failed", "failed", str(exc)[:700])
        finally:
            if self._cancel_requested(job["id"]):
                self._set(job["id"], "cancelled", "cancelled", "사용자 요청으로 갱신 중단")
        return interrupted

    def run_worker(self):
        with file_lock(self.work / "worker.lock", wait=True):
            with self.connection() as conn:
                conn.execute("UPDATE jobs SET state='cancelled',phase='cancelled',message=?,finished_at=? WHERE state='cancelling'",
                             ("사용자 요청으로 갱신 중단", now()))
                # A recorder may survive the queue supervisor. Reattach to the
                # same attempt; its lock and result file prevent a duplicate run.
                conn.execute("UPDATE jobs SET state='queued',phase='queued',message=? WHERE state='running'",
                             ("이전 실행 기록을 확인해 이어서 진행합니다.",))
            # The only process owning worker.lock supervises at most two child
            # recorders. Futures are submitted only for free slots: cancelling
            # a batch cannot accidentally start a backlog of queued futures.
            active, stopped = {}, False
            self._worker_stopping = Event()
            with ThreadPoolExecutor(max_workers=2, thread_name_prefix="uav-region-supervisor") as pool:
                while True:
                    while not stopped and not self._worker_stopping.is_set():
                        if any(future.done() for future in active):
                            break
                        batch_id = next(iter(active.values()))["batch"] if active else None
                        limit = next(iter(active.values()))["workers"] if active else 2
                        limit = worker_capacity(limit)
                        if len(active) >= limit:
                            break
                        job = self._claim_job(batch_id, excluding=[job["id"] for job in active.values()])
                        if job is None:
                            break
                        try:
                            future = pool.submit(self._run_job, job)
                        except RuntimeError as exc:
                            self._set(job["id"], "failed", "failed", "지역 계산 감독을 시작하지 못했습니다. " + str(exc)[:500])
                            stopped = True
                            break
                        active[future] = job
                    if not active:
                        return
                    done, _ = wait(active, return_when=FIRST_COMPLETED)
                    for future in done:
                        active.pop(future)
                        if future.result():
                            stopped = True


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output-root", type=Path, required=True)
    parser.add_argument("--state-root", type=Path, required=True)
    parser.add_argument("--resume-demo-batch", type=int, help="Extend exactly this existing full-region batch")
    parser.add_argument("--commit", help="Team commit of the existing batch")
    opts = parser.parse_args()
    if (opts.resume_demo_batch is None) != (opts.commit is None):
        parser.error("--resume-demo-batch and --commit must be provided together")
    updates = TeamUpdates(opts.output_root, opts.state_root, resume=False)
    if opts.resume_demo_batch is None:
        updates.run_worker()
    else:
        print(json.dumps({"resumed": updates.resume_demo_regions(opts.resume_demo_batch, opts.commit)}))
