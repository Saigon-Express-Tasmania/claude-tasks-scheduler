"""Optional Git protection. Never discards changes, cleans, resets or pushes."""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path

MAX_FILES = 200


class GitError(Exception):
    pass


async def _git(path: Path, *args: str, timeout: float = 120) -> str:
    process = await asyncio.create_subprocess_exec(
        "git", "-C", str(path), *args, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C.UTF-8"})
    try:
        out, err = await asyncio.wait_for(process.communicate(), timeout)
    except TimeoutError:
        process.kill()
        await process.wait()
        raise GitError(f"git {args[0]} timed out") from None
    if process.returncode:
        raise GitError(f"git {args[0]}: {err.decode(errors='replace').strip()[:500]}")
    return out.decode(errors="replace")


async def _try(path: Path, *args: str) -> str | None:
    try:
        return (await _git(path, *args)).strip()
    except (GitError, OSError):
        return None


async def snapshot(path: Path) -> dict | None:
    """Branch, commit and dirty files, or None outside a Git work tree."""
    if await _try(path, "rev-parse", "--is-inside-work-tree") != "true":
        return None
    status = await _git(path, "status", "--porcelain", "--untracked-files=normal")
    return {"branch": await _try(path, "symbolic-ref", "--short", "-q", "HEAD"),
            "commit": await _try(path, "rev-parse", "-q", "--verify", "HEAD"),
            "dirty_files": len(status.splitlines())}


async def prepare(path: Path, mode: str, commit: bool, title: str, task_id: str) -> dict | None:
    """Record the starting point and, in branch mode, move to the task's branch.
    Uncommitted changes are carried along."""
    if mode == "off":
        return None
    before = await snapshot(path)
    if before is None:
        if mode == "branch":
            raise GitError("A task branch was requested, but the project is not a Git repository")
        return None
    info: dict = {"before": before}
    if mode == "branch":
        if before["commit"] is None:
            raise GitError("A task branch was requested, but the repository has no commits yet")
        slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:40].strip("-") or "task"
        branch = f"scheduler/{slug}-{task_id[:8]}"
        if before["branch"] != branch:
            exists = await _try(path, "rev-parse", "-q", "--verify", f"refs/heads/{branch}") is not None
            await _git(path, "switch", branch) if exists else await _git(path, "switch", "-c", branch)
        info["task_branch"] = branch
        if commit and before["dirty_files"]:
            # On the task branch only, so the task's own commit stays separate
            # from work that was already in progress.
            await _git(path, "add", "-A")
            await _git(path, "commit", "-m", "Checkpoint: changes present before the scheduled task")
            info["checkpoint_commit"] = await _try(path, "rev-parse", "HEAD")
    return info


async def finish(path: Path, info: dict, commit: bool, title: str, task_id: str) -> dict:
    """Record what changed and optionally commit it. Problems are reported, not raised."""
    try:
        base = info.get("checkpoint_commit") or info["before"]["commit"]
        if commit:
            if info["before"]["dirty_files"] and not info.get("checkpoint_commit"):
                info["commit_skipped"] = "The project had uncommitted changes before this task, so they were not mixed into a commit."
            elif await _try(path, "status", "--porcelain"):
                await _git(path, "add", "-A")
                await _git(path, "commit", "-m", title[:200], "-m", f"Claude Scheduler task {task_id}")
                info["task_commit"] = await _try(path, "rev-parse", "HEAD")
        info["after"] = await snapshot(path)
        changed = (await _git(path, "diff", "--name-only", base)).splitlines() if base else []
        changed += (await _git(path, "ls-files", "--others", "--exclude-standard")).splitlines()
        info["changed_count"] = len(changed)
        info["changed_files"] = changed[:MAX_FILES]
        if base:
            info["diff_stat"] = (await _git(path, "diff", "--shortstat", base)).strip()
    except (GitError, OSError) as error:
        info["error"] = str(error)[:500]
    return info
