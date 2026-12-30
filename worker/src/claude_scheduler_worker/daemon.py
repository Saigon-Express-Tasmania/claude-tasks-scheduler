"""The long-running worker: polls the cloud, supervises runs, synchronises
results and recovers after interruptions. It only makes outbound requests."""

from __future__ import annotations

import asyncio
import fcntl
import json
import logging
import os
import random
import signal
import threading
import time
from datetime import datetime

from . import __version__
from .api import AccessRevoked, ApiError, LoginRejected, Offline, StaleLease, SupabaseClient
from .claude_cli import ClaudeCli, ClaudeMissing
from .config import Config, Credentials
from .executor import Run, stop_group
from .metrics import MACOS, Metrics, process_start_time
from .notify import Notifier
from .paths import allowed_paths, open_project_folders
from .redact import Redactor
from .store import Store

log = logging.getLogger(__name__)
UNAVAILABLE = (Offline, LoginRejected, AccessRevoked)


class AlreadyRunning(Exception):
    pass


class Daemon:
    def __init__(self, config: Config, credentials: Credentials, client: SupabaseClient | None = None, notifier: Notifier | None = None):
        self.config = config
        self.redact = Redactor(credentials.secrets())
        self.store = Store(config.state_dir / "state.db")
        self.client = client or SupabaseClient(credentials)
        self.claude = ClaudeCli(config.claude_command)
        self.notifier = notifier or Notifier(credentials, self.redact)
        self.metrics = Metrics()
        self.runs: dict[str, tuple[Run, asyncio.Task]] = {}
        self.status = "active"
        self.max_concurrency = 1
        self.connected = False
        self._failures = 0
        self._wake = asyncio.Event()
        self._stopping = asyncio.Event()
        self._sync_lock = asyncio.Lock()
        self._notifications: set[asyncio.Task] = set()

    # --- lifecycle ---------------------------------------------------------------

    async def run(self) -> None:
        self._lock_instance()
        loop = asyncio.get_running_loop()
        for name in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(name, self.stop)
        log.info("Worker %s started with %s", __version__, "full access to every directory" if self.config.full_access
                 else f"{len(self.config.projects)} allowlisted project directories")
        if MACOS:
            # A thread of its own, because it waits for as long as macOS shows a question.
            threading.Thread(target=open_project_folders, args=(self.config,), daemon=True).start()
        await self.recover()
        loops = [asyncio.create_task(self._forever(step)) for step in (self._heartbeat, self._work, self._upload_logs, self._maintain)]
        try:
            await self._stopping.wait()
        finally:
            for task in loops:
                task.cancel()
            await asyncio.gather(*loops, return_exceptions=True)
            await self._shut_down_runs()
            await self.client.close()
            self.store.close()
            self._lock_file.close()
            log.info("Worker stopped")

    def stop(self) -> None:
        self._stopping.set()

    def _lock_instance(self) -> None:
        self._lock_file = open(os.open(self.config.state_dir / "worker.lock", os.O_CREAT | os.O_RDWR, 0o600), "w")
        try:
            fcntl.flock(self._lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise AlreadyRunning("Another worker is already running on this machine") from None

    async def _forever(self, step) -> None:
        """Repeat a step; it returns the delay until the next one."""
        while True:
            try:
                delay = await step()
                self._online()
            except AccessRevoked as error:
                delay = self._refused(error)
            except LoginRejected as error:
                delay = self._backoff(error, "Supabase rejected this worker's credentials")
            except Offline as error:
                delay = self._backoff(error, "Supabase is not reachable")
            except ApiError as error:
                log.error("Request rejected: %s", error)
                delay = self.config.heartbeat_seconds
            except Exception:
                log.exception("Unexpected worker error")
                delay = self.config.heartbeat_seconds
            await self._sleep(delay, wake=step == self._work)

    async def _sleep(self, delay: float, wake: bool) -> None:
        if not wake:
            await asyncio.sleep(delay)
            return
        try:
            await asyncio.wait_for(self._wake.wait(), delay)
        except TimeoutError:
            pass
        self._wake.clear()

    def _online(self) -> None:
        if not self.connected:
            log.info("Connected to Supabase")
        self.connected, self._failures = True, 0

    def _backoff(self, error: Exception, message: str) -> float:
        if self.connected or self._failures == 0:
            log.warning("%s (%s). Running tasks continue; results are kept locally.", message, error)
        self.connected = False
        self._failures += 1
        delay = min(self.config.running_seconds * 2 ** min(self._failures - 1, 10), self.config.backoff_max_seconds)
        return delay * random.uniform(0.8, 1.2)

    def _refused(self, error: Exception) -> float:
        if str(error) == "worker_not_registered":
            log.warning("This account is not registered as a machine yet. Register it in the dashboard under Machines.")
        else:
            log.error("This machine's access was revoked. Stopping its tasks.")
        for run, _ in self.runs.values():
            run.abort("revoked")
        self.connected = False
        return self.config.heartbeat_seconds

    # --- recovery -------------------------------------------------------------------

    async def recover(self) -> None:
        """Account for every execution the previous process left behind. Nothing
        that may have changed files is started again from here."""
        for row in self.store.unfinished():
            job = json.loads(row["payload"])
            if row["pid"] and row["pid_started"] and process_start_time(row["pid"]) == row["pid_started"]:
                log.warning("Stopping a leftover Claude Code process of task %s", row["task_id"])
                await stop_group(row["pid"], self.config.cancel_grace_seconds)
            if row["state"] == "claimed":
                failure, reason = "transient", "The worker stopped before Claude started. Nothing was changed."
            else:
                failure, reason = "interrupted", ("The worker or the machine stopped while Claude was working. "
                                                  "Inspect the project before you retry.")
            self.store.add_log(row["attempt_id"], "important", reason + "\n")
            self.store.finish(row["attempt_id"], "fail", {
                "failure_class": failure, "failure_reason": reason, "claude_session_id": row["session_id"]})
            log.warning("Recovered task %s: %s", row["task_id"], failure)
            self._notify(f"♻️ Worker recovered. \"{job['title']}\" ({job['project_name']}): {reason}")

    async def _shut_down_runs(self) -> None:
        for run, _ in self.runs.values():
            run.abort("shutdown")
        if self.runs:
            await asyncio.gather(*(task for _, task in list(self.runs.values())), return_exceptions=True)
        try:
            async with asyncio.timeout(10):
                await self._send_results()
                await self._send_logs()
        except (TimeoutError, ApiError, *UNAVAILABLE):
            log.info("Results will be sent after the next start")
        try:
            async with asyncio.timeout(5):
                await self.client.rpc("report_worker_stopped")
        except (TimeoutError, ApiError, *UNAVAILABLE):
            log.info("The dashboard shows this machine as offline within three minutes")
        if self._notifications:
            await asyncio.wait(self._notifications, timeout=5)

    # --- heartbeat ---------------------------------------------------------------------

    async def _heartbeat(self) -> float:
        try:
            await self.claude.detect()
        except ClaudeMissing as error:
            log.error("%s", error)
        info = self.metrics.read(self.config.projects[0].path if self.config.projects else self.config.state_dir)
        active = [a for a, _ in self.runs.items()] + [r["attempt_id"] for r in self.store.pending_results()]
        reply = await self.client.rpc("report_worker_heartbeat", p_info=info | {
            "worker_version": __version__, "claude_version": self.claude.version or None,
            "allowed_paths": allowed_paths(self.config),
            "active_attempt_ids": active, "pending_claim_id": self.store.claim_id()})
        self._set_status(reply["status"])
        self.max_concurrency = reply["max_concurrency"]
        if reply["lost_attempts"]:
            self._notify(f"♻️ {reply['lost_attempts']} execution(s) were lost in a restart and need inspection.")
        for run, _ in list(self.runs.values()):
            await self._renew(run)
        await self._check_account()
        return self.config.heartbeat_seconds

    async def _check_account(self) -> None:
        """A usage limit ends early when the owner logs in to another Claude account."""
        limited = self.store.limited_account()
        if limited is None:
            return
        try:
            _, account = await self.claude.login()
        except ClaudeMissing:
            return
        if account is None or account == limited:
            return
        async with self._sync_lock:
            # The limit has to reach the cloud before it can be lifted there.
            if self.store.pending_results() or self.store.limited_account() != limited:
                return
            lifted = await self.client.rpc("report_claude_account_changed")
            self.store.set_limited_account(None)
        log.info("Another Claude account is logged in. The usage limit no longer applies to %s waiting task(s).", lifted["tasks"])
        self._wake.set()

    async def _renew(self, run: Run) -> None:
        try:
            lease = await self.client.rpc("renew_task_lease", p_attempt_id=run.attempt_id, p_lease_token=run.job["lease_token"],
                                          p_lease_seconds=self.config.lease_seconds, p_session_id=run.parser.session_id,
                                          p_progress=run.progress or None)
        except StaleLease as error:
            if run.attempt_id in self.runs:
                log.warning("Task %s was taken away from this machine: %s", run.job["task_id"], error)
                run.abort("stale")
            return
        if lease["cancel_requested"]:
            run.abort("cancelled")

    def _set_status(self, status: str) -> None:
        if status != self.status:
            log.info("Machine is now %s", status)
            if status == "active":
                self._wake.set()
        self.status = status

    # --- commands, results and claiming ---------------------------------------------------

    async def _work(self) -> float:
        await self._handle_commands()
        await self._send_results()
        delay = self.config.running_seconds if self.runs else self.config.idle_seconds
        # Results first: the next task may depend on them.
        if self.status != "active" or len(self.runs) >= self.max_concurrency or self.store.pending_results():
            return delay
        reply = await self.client.rpc("claim_next_task", p_claim_id=self.store.claim_id(), p_lease_seconds=self.config.lease_seconds)
        if reply["task"]:
            self._start(reply["task"])
            return 0 if len(self.runs) < self.max_concurrency else self.config.running_seconds
        if reply["recurring_due"]:
            created = await self.client.rpc("generate_recurring_tasks")
            if created["created"]:
                return 0
        if reply["next_due_at"]:
            wait = (datetime.fromisoformat(reply["next_due_at"]) - datetime.fromisoformat(reply["server_time"])).total_seconds()
            if wait <= 120:
                delay = min(delay, self.config.near_seconds, max(wait, 0) + 0.5)
        return delay

    def _start(self, job: dict) -> None:
        self.store.record_claim(job)
        log.info("Starting \"%s\" (task %s, attempt %s)", job["title"], job["task_id"], job["attempt_number"])
        run = Run(self.config, self.store, self.claude, self.redact, job)
        self.runs[run.attempt_id] = (run, asyncio.create_task(self._supervise(run)))

    async def _supervise(self, run: Run) -> None:
        try:
            await run.execute()
        finally:
            self.runs.pop(run.attempt_id, None)
            self._wake.set()

    async def _handle_commands(self) -> None:
        for command in await self.client.rpc("claim_worker_commands"):
            handled = self.store.command_result(command["id"])
            if handled is None:
                handled = self._apply(command)
                self.store.command_handled(command["id"], *handled)
                log.info("Command %s: %s", command["command"], handled[1])
            await self.client.rpc("acknowledge_worker_command", p_command_id=command["id"], p_success=handled[0], p_message=handled[1])

    def _apply(self, command: dict) -> tuple[bool, str]:
        match command["command"]:
            case "cancel_task":
                if command["attempt_id"] in self.runs:
                    self.runs[command["attempt_id"]][0].abort("cancelled")
                    return True, "Stopping Claude Code"
                return True, "The task was no longer running"
            case "pause_worker":
                self._set_status("paused")
                return True, "No new tasks will start"
            case "disable_worker":
                self._set_status("disabled")
                return True, "No new tasks will start"
            case "resume_worker":
                self._set_status("active")
                return True, "Accepting tasks"
        return False, "Unknown command"

    async def _send_results(self) -> None:
        async with self._sync_lock:
            for row in self.store.pending_results():
                job, payload = json.loads(row["job"]), json.loads(row["payload"])
                name, key = ("complete_task", "p_result") if row["kind"] == "complete" else ("fail_task", "p_failure")
                try:
                    outcome = await self.client.rpc(name, p_attempt_id=row["attempt_id"], p_lease_token=row["lease_token"], **{key: payload})
                except StaleLease as error:
                    log.warning("The result of task %s was not accepted: %s. It remains in the local log.", job["task_id"], error)
                    self.store.discard(row["attempt_id"])
                    continue
                self.store.result_sent(row["attempt_id"])
                log.info("Task %s is %s", job["task_id"], outcome["task_status"])
                if not outcome.get("already"):
                    self._announce(job, payload, outcome)

    # --- logs and maintenance ------------------------------------------------------------------

    async def _upload_logs(self) -> float:
        for run, _ in self.runs.values():
            run.log.flush()
        await self._send_logs()
        return self.config.log_upload_seconds

    async def _send_logs(self) -> None:
        while batch := self.store.pending_logs():
            attempt_id, token, chunks = batch
            try:
                await self.client.rpc("upload_task_logs", p_attempt_id=attempt_id, p_lease_token=token, p_chunks=chunks)
            except (StaleLease, ApiError) as error:
                log.warning("Log upload for attempt %s was rejected: %s", attempt_id, error)
                self.store.drop_logs(attempt_id)
                continue
            self.store.logs_uploaded(attempt_id, [c["seq"] for c in chunks])

    async def _maintain(self) -> float:
        cutoff = time.time() - self.config.local_log_retention_days * 86400
        for path in (self.config.state_dir / "logs").glob("*/*"):
            if path.is_file() and path.stat().st_mtime < cutoff:
                path.unlink(missing_ok=True)
        self.store.prune()
        deleted = await self.client.rpc("cleanup_task_logs")
        if deleted["deleted_chunks"]:
            log.info("Removed %s expired cloud log chunks", deleted["deleted_chunks"])
        return 6 * 3600

    # --- notifications ----------------------------------------------------------------------------

    def _announce(self, job: dict, payload: dict, outcome: dict) -> None:
        name, status = f"\"{job['title']}\" ({job['project_name']})", outcome["task_status"]
        failure, reason = payload.get("failure_class"), (payload.get("failure_reason") or "")[:500]
        if status == "completed":
            self._notify(f"✅ Completed: {name}\n{(payload.get('result_summary') or '')[:700]}")
        elif failure == "rate_limited":
            self._notify(f"⏳ Usage limit reached during {name}. Trying again at {outcome.get('next_attempt_at')}.")
        elif outcome.get("questions"):  # as many as the dashboard now shows
            asked = "\n".join("\n".join([f"• {q['question']}", *(f"   – {o['label']}" for o in q["options"])]) for q in payload["questions"])
            self._notify(f"❓ Claude has a question: {name}\n{asked[:3000]}\nAnswer under Questions in the dashboard.")
        elif status == "blocked":
            self._notify(f"🔒 Blocked: {name}\n{reason}")
        elif status in ("failed", "skipped", "interrupted"):
            self._notify(f"❌ {status.capitalize()}: {name}\n{reason}")
        if outcome.get("queue_status") == "completed":
            self._notify(f"🏁 Queue completed: {job['queue_name']}")
        elif outcome.get("queue_status") in ("stopped", "paused") and failure != "rate_limited" and status != "completed":
            self._notify(f"⛔ Queue is waiting for you: {job['queue_name']}")

    def _notify(self, text: str) -> None:
        if self.notifier.enabled:
            task = asyncio.create_task(self.notifier.send(text))
            self._notifications.add(task)
            task.add_done_callback(self._notifications.discard)
