"""Runs one claimed task: checks, Git snapshot, Claude Code, tests, result."""

from __future__ import annotations

import asyncio
import logging
import os
import shlex
import signal
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from . import gitops
from .claude_cli import (IMPORTANT, NO_SESSION, OUTPUT, ClaudeCli, ClaudeMissing, ProfileUnavailable, StreamParser, Verdict,
                         child_environment, compose_prompt, judge)
from .config import Config
from .metrics import process_start_time
from .paths import PathNotAllowed, resolve_project
from .redact import Redactor
from .store import Store

log = logging.getLogger(__name__)
MAX_LINE = 32 * 1024 * 1024


class TaskLog:
    """The complete log stays in local files. A redacted, shortened version is
    queued in SQLite for upload."""

    def __init__(self, config: Config, store: Store, job: dict):
        self._store, self._attempt, self._limit = store, job["attempt_id"], config.log_chunk_bytes
        directory = config.state_dir / "logs" / job["task_id"]
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = directory / f"{job['attempt_number']:03d}-{job['attempt_id']}.log"
        self._readable = open(os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8", errors="replace")
        self._raw = open(os.open(self.path.with_suffix(".jsonl"), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "ab")
        self._buffer: list[str] = []
        self._size = 0
        self.redact = Redactor()

    def raw(self, line: bytes) -> None:
        self._raw.write(line + b"\n")

    def write(self, kind: str, text: str) -> None:
        stamp = time.strftime("%H:%M:%S", time.gmtime())
        self._readable.write(f"{stamp} {text}\n")
        self._readable.flush()
        text = f"{stamp} {self.redact(text)}\n"
        if kind == IMPORTANT:
            self.flush()
            self._emit(IMPORTANT, text)
            return
        self._buffer.append(text)
        self._size += len(text.encode())
        if self._size >= self._limit:
            self.flush()

    def flush(self) -> None:
        """Move buffered output into the upload queue."""
        if self._buffer:
            self._emit(OUTPUT, "".join(self._buffer))
            self._buffer, self._size = [], 0

    def _emit(self, kind: str, text: str) -> None:
        data = text.encode()
        for start in range(0, len(data), self._limit):
            self._store.add_log(self._attempt, kind, data[start:start + self._limit].decode(errors="ignore"))

    def close(self) -> None:
        self.flush()
        self._raw.close()
        self._readable.close()


@dataclass
class ProcessEnd:
    exit_code: int | None
    reason: str  # exited, timeout, aborted, lingering


async def _read_lines(stream: asyncio.StreamReader, handle: Callable[[bytes], None]) -> None:
    """stream-json lines can be far longer than asyncio's own line limit."""
    pending = bytearray()
    while data := await stream.read(65536):
        *lines, rest = data.split(b"\n")
        for line in lines:
            pending += line
            handle(bytes(pending[:MAX_LINE]))
            pending.clear()
        if len(pending) < MAX_LINE:
            pending += rest
    if pending:
        handle(bytes(pending))


async def _feed(stream: asyncio.StreamWriter, data: bytes) -> None:
    try:
        stream.write(data)
        await stream.drain()
    except (BrokenPipeError, ConnectionResetError):
        pass
    finally:
        stream.close()


def signal_group(pgid: int, signum: int) -> bool:
    try:
        os.killpg(pgid, signum)
        return True
    except (ProcessLookupError, PermissionError):
        return False


async def stop_group(pgid: int, grace: float) -> None:
    """Ask the whole process group to stop, then force it after a bounded time."""
    if not signal_group(pgid, signal.SIGTERM):
        return
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline:
        await asyncio.sleep(0.1)
        if not signal_group(pgid, 0):
            return
    signal_group(pgid, signal.SIGKILL)


class Run:
    def __init__(self, config: Config, store: Store, claude: ClaudeCli, redact: Redactor, job: dict):
        self.config, self.store, self.claude, self.job = config, store, claude, job
        self.attempt_id: str = job["attempt_id"]
        self.parser = StreamParser(config.tool_output_chars)
        self.log = TaskLog(config, store, job)
        self.log.redact = redact
        self.abort_reason: str | None = None
        self._abort = asyncio.Event()
        self._result_seen = asyncio.Event()
        self._stderr = ""
        self._git: dict | None = None
        self._tests: dict | None = None
        self._exit_code: int | None = None
        self._account: str | None = None
        self._started = time.monotonic()

    def abort(self, reason: str) -> None:
        """cancelled, shutdown, stale or revoked. The first reason wins."""
        if self.abort_reason is None:
            self.abort_reason = reason
            self._abort.set()

    @property
    def progress(self) -> str:
        return self.log.redact(self.parser.progress)

    async def execute(self) -> None:
        """Always records an outcome locally, whatever happens."""
        try:
            verdict = await self._execute()
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log.exception("Task %s failed inside the worker", self.job["task_id"])
            verdict = Verdict("interrupted" if self.parser.events else "permanent", f"Worker error: {type(error).__name__}: {error}")
        self._record(verdict)

    async def _execute(self) -> Verdict:
        job, write = self.job, self.log.write
        write(IMPORTANT, f"Attempt {job['attempt_number']} of \"{job['title']}\" in {job['project_name']}")
        try:
            path, allowed = resolve_project(self.config, job["project_path"])
        except PathNotAllowed as error:
            return Verdict("permission_required", str(error))
        self.log.redact = self.log.redact.with_project(path)
        if job["permission_profile"] == "trusted" and not allowed.allow_trusted:
            return Verdict("permission_required", "The trusted profile is not enabled for this directory on this machine. "
                                                  f"Set allow_trusted = true for it in {self.config.config_dir / 'config.toml'}.")
        tests = job.get("test_command")
        if tests and not allowed.allows_test(tests):
            return Verdict("permission_required", f"The test command {tests!r} is not in this machine's allowlist. "
                                                  f"Add it to test_commands in {self.config.config_dir / 'config.toml'}.")
        try:
            await self.claude.detect()
            logged_in, self._account = await self.claude.login()
            if logged_in is False:
                return Verdict("authentication_required", "Claude Code is not logged in on this machine. Run `claude auth login` there.")
            self._git = await gitops.prepare(path, job["git_checkpoint"], job["git_commit"], job["title"], job["task_id"])
            if self._git and self._git.get("task_branch"):
                write(IMPORTANT, f"Working on Git branch {self._git['task_branch']}")
            verdict = await self._run_claude(path)
        except ClaudeMissing as error:
            return Verdict("permanent", str(error))
        except ProfileUnavailable as error:
            return Verdict("permission_required", str(error))
        except gitops.GitError as error:
            return Verdict("permanent", f"Git checkpoint failed: {error}")

        if verdict.failure_class is None and tests:
            verdict = await self._run_tests(path, tests, verdict)
        if self._git is not None:
            succeeded = verdict.failure_class is None and not self._abort.is_set()
            self._git = await gitops.finish(path, self._git, job["git_commit"] and succeeded, job["title"], job["task_id"])
        return verdict

    async def _run_claude(self, path: Path) -> Verdict:
        job = self.job
        resume = job.get("retry_session_id") or job.get("resume_session_id")
        own = bool(job.get("retry_session_id"))
        for resume in (resume, None):
            args, notices = self.claude.arguments(job, self.config, resume)
            for notice in notices:
                self.log.write(IMPORTANT, notice)
            prompt = compose_prompt(job, str(path), resuming_own_attempt=own and resume is not None)
            end = await self._process(args, path, job["timeout_minutes"] * 60, stdin=prompt.encode(), claude=True)
            self._exit_code = end.exit_code
            if end.reason == "timeout":
                return Verdict("permanent", f"Stopped after the time limit of {job['timeout_minutes']} minutes.")
            verdict = judge(self.parser, end.exit_code, self._stderr)
            missing = verdict.failure_class and NO_SESSION.search(f"{verdict.reason}\n{self._stderr}")
            if not (resume and missing) or self._abort.is_set():
                return verdict
            if job["session_mode"] == "resume" and not own:
                return Verdict("permanent", f"The Claude session {resume} does not exist on this machine.")
            # Nothing ran yet, so starting over in a new session is safe.
            self.log.write(IMPORTANT, "The earlier Claude session no longer exists. Starting a new session.")
            self.parser = StreamParser(self.config.tool_output_chars)
            self._result_seen.clear()
            self._stderr = ""
        return verdict

    async def _run_tests(self, path: Path, command: str, verdict: Verdict) -> Verdict:
        self.log.write(IMPORTANT, f"Running tests: {command}")
        self.parser.progress = "Running tests"
        started = time.monotonic()
        tail: list[str] = []

        def output(line: bytes) -> None:
            text = line.decode(errors="replace").rstrip()
            tail.append(text)
            del tail[:-60]
            self.log.write(OUTPUT, text)

        try:
            end = await self._process(shlex.split(command), path, self.config.test_timeout_minutes * 60, output=output)
            code, reason = end.exit_code, end.reason
        except (OSError, ValueError) as error:
            code, reason = None, "exited"
            output(str(error).encode())
        passed = reason == "exited" and code == 0
        self._tests = {"command": command, "passed": passed, "exit_code": code, "duration_ms": round((time.monotonic() - started) * 1000),
                       "output_tail": self.log.redact("\n".join(tail))[-4000:]}
        self.log.write(IMPORTANT, "Tests passed" if passed else f"Tests did not pass ({reason}, exit code {code})")
        if passed:
            return verdict
        if reason == "aborted":
            return Verdict("interrupted", "Stopped before the tests had finished.", verdict.summary)
        detail = "timed out" if reason == "timeout" else f"failed with exit code {code}"
        return Verdict("validation_failed", f"Claude reported success, but `{command}` {detail}.", verdict.summary)

    async def _process(self, args: list[str], cwd: Path, timeout: float, stdin: bytes | None = None,
                       output: Callable[[bytes], None] | None = None, claude: bool = False) -> ProcessEnd:
        if self._abort.is_set():
            return ProcessEnd(None, "aborted")
        if claude:
            # Written before the process exists: after this point a crash of the
            # worker must be treated as "Claude may have changed files".
            self.store.set_launching(self.attempt_id)
        process = await asyncio.create_subprocess_exec(
            *args, cwd=cwd, env=child_environment(), start_new_session=True,
            stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        self.store.mark_launched(self.attempt_id, process.pid, process_start_time(process.pid) or "", str(self.log.path))
        on_stdout, on_stderr = (self._claude_stdout, self._claude_stderr) if claude else (output, output)
        readers = [asyncio.create_task(_read_lines(process.stdout, on_stdout)), asyncio.create_task(_read_lines(process.stderr, on_stderr))]
        if stdin is not None:
            readers.append(asyncio.create_task(_feed(process.stdin, stdin)))
        ended, aborted = asyncio.create_task(process.wait()), asyncio.create_task(self._abort.wait())
        result = asyncio.create_task(self._result_seen.wait())
        reason, deadline = "exited", time.monotonic() + timeout
        try:
            waiting = {ended, aborted, result} if claude else {ended, aborted}
            while True:
                done, _ = await asyncio.wait(waiting, timeout=max(0, deadline - time.monotonic()), return_when=asyncio.FIRST_COMPLETED)
                if ended in done:
                    break
                if aborted in done:
                    reason = "aborted"
                    break
                if result in done:
                    # The answer is in. Allow background work to end, within limits.
                    waiting = {ended, aborted}
                    deadline = min(deadline, time.monotonic() + self.config.exit_grace_seconds)
                    continue
                reason = "lingering" if claude and self._result_seen.is_set() else "timeout"
                break
        finally:
            # Also stops helpers, such as development servers, left in the group.
            await stop_group(process.pid, self.config.cancel_grace_seconds if reason != "exited" else 3)
            await ended
            await asyncio.wait(readers, timeout=5)
            for task in (*readers, aborted, result):
                task.cancel()
        return ProcessEnd(process.returncode, reason)

    def _claude_stdout(self, line: bytes) -> None:
        self.log.raw(line)
        before = self.parser.session_id
        for kind, text in self.parser.feed(line.decode(errors="replace")):
            self.log.write(kind, text)
        if self.parser.session_id and self.parser.session_id != before:
            self.store.set_session(self.attempt_id, self.parser.session_id)
        if self.parser.result is not None:
            self._result_seen.set()

    def _claude_stderr(self, line: bytes) -> None:
        text = line.decode(errors="replace").rstrip()
        if text:
            self._stderr = f"{self._stderr}\n{text}"[-8000:]
            self.log.write(OUTPUT, f"stderr: {text}")

    def _record(self, verdict: Verdict) -> None:
        redact, result = self.log.redact, self.parser.result or {}
        if self.abort_reason in ("stale", "revoked"):
            self.log.write(IMPORTANT, "Stopped: this machine no longer holds the task.")
            self.log.close()
            self.store.discard(self.attempt_id)
            return
        payload = {
            "claude_session_id": self.parser.session_id, "exit_code": self._exit_code, "model": self.parser.model,
            "duration_ms": round((time.monotonic() - self._started) * 1000), "num_turns": result.get("num_turns"),
            "cost_usd": result.get("total_cost_usd"), "result_summary": redact(verdict.summary)[:20000] or None,
            "git_info": self._git, "test_result": self._tests,
        }
        # A cancellation that came too late does not undo a finished task.
        if self.abort_reason and verdict.failure_class is not None:
            if self.abort_reason == "cancelled":
                verdict = Verdict("interrupted", "Cancelled by the owner.")
                payload["cancelled"] = True
            else:
                launched = self.parser.events > 0 or self._exit_code is not None
                verdict = Verdict("interrupted" if launched else "transient", "The worker was stopped while this task was running."
                                  if launched else "The worker was stopped before Claude started.")
        if verdict.failure_class is None:
            self.log.write(IMPORTANT, "Task completed")
            kind = "complete"
        else:
            kind = "fail"
            payload |= {"failure_class": verdict.failure_class, "failure_reason": redact(verdict.reason)[:4000],
                        "retry_at": verdict.retry_at.isoformat() if verdict.retry_at else None}
            if verdict.failure_class == "rate_limited":
                self.store.set_limited_account(self._account)
            if verdict.questions:
                payload["questions"] = [
                    {**q, "question": redact(q["question"]), "header": redact(q["header"]),
                     "options": [{key: redact(text) for key, text in option.items()} for option in q["options"]]}
                    for q in verdict.questions]
                for question in verdict.questions:
                    self.log.write(IMPORTANT, f"Question for the owner: {question['question']}")
            else:
                self.log.write(IMPORTANT, f"Task not completed ({verdict.failure_class}): {verdict.reason}")
        self.log.close()
        self.store.finish(self.attempt_id, kind, payload)
