"""Local SQLite state. It survives crashes, reboots and network outages, and it
is what prevents a task from being executed twice."""

from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from pathlib import Path

MAX_PENDING_LOG_BYTES = 4 * 1024 * 1024

SCHEMA = """
create table if not exists meta (key text primary key, value text not null);
create table if not exists attempts (
  attempt_id text primary key, task_id text not null, lease_token text not null, payload text not null,
  -- claimed: Claude has not been started. launched: it may have changed files.
  -- finished: the outcome is recorded in the outbox.
  state text not null check (state in ('claimed', 'launched', 'finished')),
  pid integer, pid_started text, session_id text, log_path text, updated_at real not null);
create table if not exists outbox (
  attempt_id text primary key, kind text not null check (kind in ('complete', 'fail')), payload text not null, created_at real not null);
create table if not exists log_chunks (
  attempt_id text not null, seq integer not null, kind text not null, content text not null, uploaded integer not null default 0,
  primary key (attempt_id, seq));
create table if not exists commands (command_id text primary key, success integer not null, message text not null, handled_at real not null);
"""


class Store:
    def __init__(self, path: Path):
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(path.parent, 0o700)
        os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))
        self.db = sqlite3.connect(path, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("pragma journal_mode = wal")
        self.db.execute("pragma synchronous = full")
        self.db.executescript(SCHEMA)

    def close(self) -> None:
        self.db.close()

    # --- claiming ---

    def claim_id(self) -> str:
        """The ID for the next claim. It stays the same until a claim is recorded,
        so a claim whose response was lost is repeated rather than doubled."""
        self.db.execute("insert or ignore into meta values ('claim_id', ?)", (str(uuid.uuid4()),))
        return self.db.execute("select value from meta where key = 'claim_id'").fetchone()[0]

    def new_claim_id(self) -> None:
        self.db.execute("delete from meta where key = 'claim_id'")

    def record_claim(self, job: dict) -> None:
        with self._transaction():
            self.db.execute("insert into attempts values (?, ?, ?, ?, 'claimed', null, null, null, null, ?)",
                            (job["attempt_id"], job["task_id"], job["lease_token"], json.dumps(job), time.time()))
            self.new_claim_id()

    # --- the Claude account whose usage limit was reached ---

    def limited_account(self) -> str | None:
        row = self.db.execute("select value from meta where key = 'limited_account'").fetchone()
        return row["value"] if row else None

    def set_limited_account(self, account: str | None) -> None:
        if account is None:
            self.db.execute("delete from meta where key = 'limited_account'")
        else:
            self.db.execute("insert or replace into meta values ('limited_account', ?)", (account,))

    # --- attempts ---

    def mark_launched(self, attempt_id: str, pid: int, pid_started: str, log_path: str) -> None:
        self.db.execute("update attempts set state = 'launched', pid = ?, pid_started = ?, log_path = ?, updated_at = ? where attempt_id = ?",
                        (pid, pid_started, log_path, time.time(), attempt_id))

    def set_launching(self, attempt_id: str) -> None:
        """Recorded before the process starts: from here on a crash is unsafe to repeat."""
        self.db.execute("update attempts set state = 'launched', updated_at = ? where attempt_id = ?", (time.time(), attempt_id))

    def set_session(self, attempt_id: str, session_id: str) -> None:
        self.db.execute("update attempts set session_id = ? where attempt_id = ?", (session_id, attempt_id))

    def unfinished(self) -> list[sqlite3.Row]:
        return self.db.execute("select * from attempts where state <> 'finished'").fetchall()

    def finish(self, attempt_id: str, kind: str, payload: dict) -> None:
        with self._transaction():
            self.db.execute("insert or ignore into outbox values (?, ?, ?, ?)", (attempt_id, kind, json.dumps(payload), time.time()))
            self.db.execute("update attempts set state = 'finished', updated_at = ? where attempt_id = ?", (time.time(), attempt_id))

    def discard(self, attempt_id: str) -> None:
        """The cloud no longer accepts anything about this attempt."""
        with self._transaction():
            self.db.execute("delete from outbox where attempt_id = ?", (attempt_id,))
            self.db.execute("update attempts set state = 'finished', updated_at = ? where attempt_id = ?", (time.time(), attempt_id))
            self.drop_logs(attempt_id)

    # --- results waiting for the network ---

    def pending_results(self) -> list[sqlite3.Row]:
        return self.db.execute("""select o.*, a.lease_token, a.payload as job from outbox o
                                  join attempts a using (attempt_id) order by o.created_at""").fetchall()

    def result_sent(self, attempt_id: str) -> None:
        self.db.execute("delete from outbox where attempt_id = ?", (attempt_id,))

    # --- logs ---

    def add_log(self, attempt_id: str, kind: str, content: str) -> None:
        self.db.execute("""insert into log_chunks (attempt_id, seq, kind, content)
                           select ?, coalesce(max(seq) + 1, 0), ?, ? from log_chunks where attempt_id = ?""",
                        (attempt_id, kind, content, attempt_id))
        # The cloud only keeps the recent part, so during a long outage the
        # oldest waiting output can go. The complete log file is unaffected.
        self.db.execute("""update log_chunks set uploaded = 1, content = '' where attempt_id = ? and kind = 'output' and uploaded = 0
            and seq in (select seq from (select seq, sum(length(content)) over (order by seq desc) as total from log_chunks
                        where attempt_id = ? and kind = 'output' and uploaded = 0) where total > ?)""",
                        (attempt_id, attempt_id, MAX_PENDING_LOG_BYTES))

    def pending_logs(self, max_bytes: int = 400_000) -> tuple[str, str, list[dict]] | None:
        first = self.db.execute("""select l.attempt_id, a.lease_token from log_chunks l join attempts a using (attempt_id)
                                   where l.uploaded = 0 order by a.updated_at, l.seq limit 1""").fetchone()
        if first is None:
            return None
        chunks, size = [], 0
        for row in self.db.execute("select seq, kind, content from log_chunks where attempt_id = ? and uploaded = 0 order by seq limit 50",
                                   (first["attempt_id"],)):
            size += len(row["content"].encode())
            if chunks and size > max_bytes:
                break
            chunks.append(dict(row))
        return first["attempt_id"], first["lease_token"], chunks

    def logs_uploaded(self, attempt_id: str, seqs: list[int]) -> None:
        # Keep the row, without its content, as the record of the upload position.
        self.db.executemany("update log_chunks set uploaded = 1, content = '' where attempt_id = ? and seq = ?",
                            [(attempt_id, seq) for seq in seqs])

    def drop_logs(self, attempt_id: str) -> None:
        self.db.execute("update log_chunks set uploaded = 1, content = '' where attempt_id = ? and uploaded = 0", (attempt_id,))

    # --- remote commands ---

    def command_result(self, command_id: str) -> tuple[bool, str] | None:
        row = self.db.execute("select success, message from commands where command_id = ?", (command_id,)).fetchone()
        return (bool(row["success"]), row["message"]) if row else None

    def command_handled(self, command_id: str, success: bool, message: str) -> None:
        self.db.execute("insert or replace into commands values (?, ?, ?, ?)", (command_id, int(success), message, time.time()))

    # --- maintenance ---

    def prune(self, days: int = 30) -> None:
        cutoff = time.time() - days * 86400
        with self._transaction():
            self.db.execute("delete from commands where handled_at < ?", (cutoff,))
            self.db.execute("""delete from attempts where state = 'finished' and updated_at < ?
                               and attempt_id not in (select attempt_id from outbox)""", (cutoff,))
            self.db.execute("delete from log_chunks where attempt_id not in (select attempt_id from attempts)")

    def _transaction(self) -> "_Transaction":
        return _Transaction(self.db)


class _Transaction:
    def __init__(self, db: sqlite3.Connection):
        self.db = db

    def __enter__(self) -> None:
        self.db.execute("begin immediate")

    def __exit__(self, kind, *_) -> None:
        self.db.execute("commit" if kind is None else "rollback")
