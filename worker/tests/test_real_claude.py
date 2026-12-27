"""Opt-in smoke test with the installed Claude Code. It uses your subscription:

    REAL_CLAUDE_SMOKE_TEST=1 python -m pytest tests/test_real_claude.py -s
"""

from __future__ import annotations

import os

import pytest
from claude_scheduler_worker.claude_cli import ClaudeCli
from claude_scheduler_worker.executor import Run
from claude_scheduler_worker.redact import Redactor
from claude_scheduler_worker.store import Store
from conftest import fast_config

pytestmark = [pytest.mark.real_claude,
              pytest.mark.skipif(os.environ.get("REAL_CLAUDE_SMOKE_TEST") != "1", reason="set REAL_CLAUDE_SMOKE_TEST=1 to use the real Claude Code")]


async def test_real_claude_writes_a_file(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    config = fast_config(tmp_path, project)
    config.exit_grace_seconds = 60
    store = Store(config.state_dir / "state.db")
    job = {"attempt_id": "a", "attempt_number": 1, "task_id": "t", "lease_token": "l", "title": "Smoke test", "project_name": "smoke",
           "project_path": str(project), "permission_profile": "restricted", "model": "haiku", "max_turns": 5, "timeout_minutes": 5,
           "prompt": "Create the file hello.txt with exactly the text: hello", "git_checkpoint": "off", "git_commit": False,
           "session_mode": "fresh", "global_instructions": "", "project_instructions": "", "timezone": "UTC"}
    store.record_claim(job)
    await Run(config, store, ClaudeCli("claude"), Redactor(), job).execute()
    outcome = store.pending_results()[0]
    print(outcome["kind"], outcome["payload"])
    assert outcome["kind"] == "complete" and (project / "hello.txt").read_text().strip() == "hello"
