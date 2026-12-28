"""Command line of the worker."""

from __future__ import annotations

import argparse
import asyncio
import fcntl
import getpass
import json
import logging
import os
import sys
from pathlib import Path

from . import __version__
from .api import AccessRevoked, ApiError, LoginRejected, Offline, SupabaseClient
from .claude_cli import ClaudeCli, ClaudeMissing
from .config import (DEFAULT_CONFIG_DIR, AllowedProject, Config, ConfigError, Credentials, add_project, load_config, load_credentials,
                     save_credentials, set_full_access)
from .daemon import AlreadyRunning, Daemon
from .metrics import MACOS, Metrics, running_as_root
from .notify import Notifier
from .paths import allowed_paths, PathNotAllowed, resolve_project
from .redact import Redactor
from .store import Store

RESTART = "~/.local/share/claude-scheduler/current/worker-control.sh restart" if MACOS else "systemctl --user restart claude-scheduler"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="claude-scheduler-worker", description="Runs scheduled Claude Code tasks on this machine.")
    parser.add_argument("--version", action="version", version=__version__)
    parser.add_argument("--config-dir", type=Path, default=DEFAULT_CONFIG_DIR, help="default: %(default)s")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("run", help="run the worker in the foreground (used by systemd and launchd)")
    commands.add_parser("configure", help="enter or replace the Supabase and Telegram credentials")
    add = commands.add_parser("add-project", help="allow a project directory on this machine")
    add.add_argument("path", type=Path)
    add.add_argument("--trusted", action="store_true", help="allow the trusted profile (--dangerously-skip-permissions) here")
    add.add_argument("--test-command", action="append", default=[], metavar="COMMAND", help="allow this exact test command (repeatable)")
    full = commands.add_parser("full-access", help="allow every directory, test command and permission profile on this machine")
    full.add_argument("state", choices=["on", "off"])
    commands.add_parser("projects", help="list the allowlisted directories")
    commands.add_parser("status", help="show whether the worker and its tasks are running (exit code 3 while a task runs)")
    commands.add_parser("check", help="verify credentials, Claude Code, projects and the heartbeat")
    commands.add_parser("test-notification", help="send a Telegram test message")
    options = parser.parse_args(argv)

    if running_as_root():
        print("The worker must not run as root. Use a normal (ideally dedicated) user account.", file=sys.stderr)
        return 1
    try:
        return {"run": _run, "configure": _configure, "add-project": _add_project, "full-access": _full_access, "projects": _projects, "status": _status, "check": _check,
                "test-notification": _test_notification}[options.command](options)
    except (ConfigError, AlreadyRunning) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


def _run(options) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s" if os.environ.get("JOURNAL_STREAM")
                        else "%(asctime)s %(levelname)s %(message)s")
    # httpx logs full URLs, and Telegram URLs contain the bot token.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    config, credentials = load_config(options.config_dir), load_credentials(options.config_dir)

    async def start() -> None:
        await Daemon(config, credentials).run()

    asyncio.run(start())
    return 0


def _ask(label: str, current: str = "", secret: bool = False, optional: bool = False) -> str:
    hint = " [keep current]" if current and secret else f" [{current}]" if current else " (optional)" if optional else ""
    while True:
        value = (getpass.getpass if secret else input)(f"{label}{hint}: ").strip() or current
        if value or optional:
            return value


def _configure(options) -> int:
    try:
        old = load_credentials(options.config_dir)
    except ConfigError:
        old = Credentials("", "", "", "")
    print("Use the worker's own account here, never your dashboard login or a secret key.")
    url = _ask("Supabase project URL", old.url).rstrip("/")
    credentials = Credentials(url, _ask("Supabase publishable key", old.key), _ask("Worker email", old.email),
                              _ask("Worker password", old.password, secret=True),
                              _ask("Telegram bot token", old.telegram_token, secret=True, optional=True),
                              _ask("Telegram chat ID", old.telegram_chat_id, optional=True))
    path = save_credentials(options.config_dir, credentials)
    print(f"Saved to {path} (readable only by you).")
    return 0


def _add_project(options) -> int:
    path = options.path.expanduser().resolve()
    config = load_config(options.config_dir)
    if any(p.path == path for p in config.projects):
        print(f"{path} is already registered. Edit {options.config_dir / 'config.toml'} to change its settings.")
        return 0
    entry = AllowedProject(path, options.trusted, tuple(options.test_command))
    config.projects.append(entry)
    try:
        resolve_project(config, str(path))
    except PathNotAllowed as error:
        raise ConfigError(str(error)) from error
    add_project(options.config_dir, path, entry.allow_trusted, list(entry.test_commands))
    print(f"Registered {path}. Restart the worker to apply it: {RESTART}")
    return 0


def _full_access(options) -> int:
    enabled = options.state == "on"
    set_full_access(options.config_dir, enabled)
    print("Full access is on. Tasks may use every directory that this user can write to." if enabled
          else "Full access is off. Only the listed directories are allowed.")
    print(f"Restart the worker to apply it: {RESTART}")
    return 0


def _projects(options) -> int:
    config = load_config(options.config_dir)
    if config.full_access:
        print("Full access is on: every directory, test command and permission profile is allowed.")
        return 0
    for project in config.projects:
        print(f"{project.path}\n  trusted profile: {'allowed' if project.allow_trusted else 'not allowed'}"
              f"\n  test commands:   {', '.join(project.test_commands) or 'none'}")
    return 0


def _is_running(state: Path) -> bool:
    if not (state / "worker.lock").exists():
        return False
    with open(state / "worker.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return False
        except BlockingIOError:
            return True


def _status(options) -> int:
    state = load_config(options.config_dir).state_dir
    if not (state / "state.db").exists():
        print("The worker has not run yet.")
        return 0
    if not _is_running(state):
        print("The worker is not running.")
        return 0
    store = Store(state / "state.db")
    tasks = [json.loads(row["payload"])["title"] for row in store.unfinished()]
    store.close()
    print("The worker is running. " + (f"Current: {', '.join(tasks)}" if tasks else "No task is running."))
    return 3 if tasks else 0


def _check(options) -> int:
    config = load_config(options.config_dir)
    credentials = load_credentials(options.config_dir)
    return asyncio.run(_run_checks(config, credentials))


async def _run_checks(config: Config, credentials: Credentials) -> int:
    problems = 0

    def report(ok: bool, text: str) -> None:
        nonlocal problems
        problems += not ok
        print(f"{'ok     ' if ok else 'PROBLEM'} {text}")

    claude = ClaudeCli(config.claude_command)
    try:
        report(True, f"Claude Code {await claude.detect()}")
        logged_in = await claude.logged_in()
        report(logged_in is not False, {True: "Claude Code is logged in", None: "Claude login state is unknown",
                                        False: "Claude Code is not logged in. Run: claude auth login"}[logged_in])
    except ClaudeMissing as error:
        report(False, str(error))

    client = SupabaseClient(credentials)
    try:
        # Without active_attempt_ids, so a check never touches running tasks.
        info = Metrics().read(config.state_dir.parent if config.state_dir.parent.exists() else Path.home())
        reply = await client.rpc("report_worker_heartbeat", p_info=info | {
            "worker_version": __version__, "claude_version": claude.version or None, "allowed_paths": allowed_paths(config)})
        report(True, f"Heartbeat accepted. Machine \"{reply['name']}\" is {reply['status']}")
        report(config.full_access or bool(config.projects), "Full access: every directory is allowed" if config.full_access
               else f"{len(config.projects)} allowlisted project directories")
        for project in await client.select("projects", select="name,local_path,test_command,default_permission_profile", status="eq.active"):
            try:
                _, entry = resolve_project(config, project["local_path"])
                missing = []
                if project["default_permission_profile"] == "trusted" and not entry.allow_trusted:
                    missing.append("allow_trusted is off")
                if project["test_command"] and not entry.allows_test(project["test_command"]):
                    missing.append(f"test command {project['test_command']!r} is not allowlisted")
                report(not missing, f"Project \"{project['name']}\": {'; '.join(missing) or project['local_path']}")
            except PathNotAllowed as error:
                report(False, f"Project \"{project['name']}\": {error}")
        if not _is_running(config.state_dir):
            await client.rpc("report_worker_stopped")  # this check alone must not look like a running worker
    except AccessRevoked as error:
        report(False, "This account is not registered as a machine. Register it in the dashboard under Machines."
               if str(error) == "worker_not_registered" else "This machine's access was revoked")
    except LoginRejected as error:
        report(False, str(error))
    except (Offline, ApiError) as error:
        report(False, f"Supabase: {error}")
    finally:
        await client.close()
    print("Everything is ready." if not problems else f"{problems} problem(s) found.")
    return 1 if problems else 0


def _test_notification(options) -> int:
    credentials = load_credentials(options.config_dir)
    notifier = Notifier(credentials, Redactor(credentials.secrets()))
    if not notifier.enabled:
        raise ConfigError("Telegram is not configured. Run: claude-scheduler-worker configure")
    sent = asyncio.run(notifier.send("Claude Scheduler: notifications work."))
    print("Sent." if sent else "Telegram did not accept the message.")
    return 0 if sent else 1
