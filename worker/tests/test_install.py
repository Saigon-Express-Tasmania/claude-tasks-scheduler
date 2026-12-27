"""The install scripts in a throwaway home directory. Only systemctl and loginctl
are replaced; the stand-in starts and stops the installed worker for real."""

from __future__ import annotations

import os
import stat
import subprocess
import sys
import sysconfig
import time
from pathlib import Path

import pytest
from claude_scheduler_worker.config import Credentials, save_credentials

from conftest import FAKE_CLAUDE, REPO

SCRIPTS = REPO / "scripts"

SYSTEMCTL = """#!/bin/sh
echo "$*" >> "$HOME/systemctl.log"
stop() { [ -f "$HOME/service.pid" ] && kill "$(cat "$HOME/service.pid")" 2>/dev/null; rm -f "$HOME/service.pid"; }
case "$*" in
  *is-active*) kill -0 "$(cat "$HOME/service.pid")" 2>/dev/null ;;
  *restart*) stop; sleep 0.5; "$HOME/.local/bin/claude-scheduler-worker" run >> "$HOME/service.log" 2>&1 & echo $! > "$HOME/service.pid" ;;
  *disable*) stop ;;
esac
"""
# Creates the environment without downloading: it borrows the packages of the test environment.
PYTHON = """#!/bin/sh
case "$*" in
  "-c import ensurepip, venv") exit {ensurepip} ;;
  "-m venv "*) "{python}" -m venv --without-pip "$3" && echo "{packages}" > "$("$3/bin/python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')/borrowed.pth"; exit ;;
esac
exec "{python}" "$@"
"""


class Home:
    def __init__(self, path: Path):
        self.path, self.bin = path, path / "shims"
        self.bin.mkdir(parents=True)
        self.tool("systemctl", SYSTEMCTL)
        self.tool("loginctl", '#!/bin/sh\necho "$*" >> "$HOME/loginctl.log"\n')
        self.tool("claude", f'#!/bin/sh\nexec "{sys.executable}" "{FAKE_CLAUDE}" "$@"\n')
        self.python(0)

    def tool(self, name: str, text: str) -> None:
        (self.bin / name).write_text(text)
        (self.bin / name).chmod(0o755)

    def python(self, ensurepip: int) -> None:
        self.tool("python3", PYTHON.format(ensurepip=ensurepip, python=sys._base_executable, packages=sysconfig.get_path("purelib")))

    def run(self, script: str, *args: str, answer: str = "") -> subprocess.CompletedProcess:
        env = {"HOME": str(self.path), "PATH": f"{self.bin}:/usr/bin:/bin", "LANG": "C.UTF-8", "CLAUDE_SCHEDULER_START_WAIT": "1"}
        return subprocess.run([SCRIPTS / script, *args], env=env, input=answer, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)

    def exists(self, relative: str) -> bool:
        return (self.path / relative).exists()


@pytest.fixture
def home(tmp_path):
    home = Home(tmp_path / "home")
    yield home
    if home.exists("service.pid"):
        os.kill(int((home.path / "service.pid").read_text()), 15)


def test_install_update_and_uninstall(home, owner, tmp_path):
    worker_id, session = owner.worker("Studio PC")
    config = home.path / ".config/claude-scheduler"
    game = tmp_path / "game"
    game.mkdir()

    first = home.run("install-worker.sh", "--project", str(game))
    assert first.returncode == 1 and "No credentials yet" in first.stdout  # never invents or skips them
    example = (config / "config.toml").read_text()
    assert "# idle_seconds = 30" in example
    (config / "config.toml").write_text(example.replace("# idle_seconds = 30", "idle_seconds = 1"))
    save_credentials(config, Credentials(owner.stack.url, owner.stack.key, session.email, session.password))
    result = home.run("install-worker.sh", "--project", str(game))
    assert result.returncode == 0, result.stdout
    assert 'Heartbeat accepted. Machine "Studio PC" is active' in result.stdout and str(game) in result.stdout
    assert session.password not in result.stdout
    assert stat.S_IMODE((config / "config.toml").stat().st_mode) == 0o600 and stat.S_IMODE(config.stat().st_mode) == 0o700
    drop_in = (home.path / ".config/systemd/user/claude-scheduler.service.d/path.conf").read_text()
    assert f'Environment="PATH={home.path}/.local/bin:{home.bin}:' in drop_in
    calls = (home.path / "systemctl.log").read_text()
    assert "enable --quiet claude-scheduler.service" in calls and (home.path / "loginctl.log").read_text() == "enable-linger\n"

    # The installed service really executes a task.
    project = owner.project(worker_id, local_path=str(game))
    task = owner.task(project, prompt="FAKE: sleep 30")
    owner.api.rpc("run_task_now", p_task_id=task)
    deadline = time.monotonic() + 45
    while owner.status(task) != "running":
        assert time.monotonic() < deadline, (home.path / "service.log").read_text()
        time.sleep(0.2)
    refused = home.run("update-worker.sh")
    assert refused.returncode == 1 and "Current: Task" in refused.stdout and "a task is running" in refused.stdout
    updated = home.run("update-worker.sh", "--force")
    assert updated.returncode == 0, updated.stdout
    assert (config / "credentials.env").exists()

    removed = home.run("uninstall-worker.sh")
    assert removed.returncode == 0, removed.stdout
    assert not home.exists(".local/bin/claude-scheduler-worker") and not home.exists(".config/systemd/user/claude-scheduler.service")
    assert not home.exists(".local/share/claude-scheduler") and (config / "credentials.env").exists() and game.exists()
    assert "Kept." in home.run("uninstall-worker.sh", "--purge", answer="no\n").stdout and config.exists()
    assert "Deleted." in home.run("uninstall-worker.sh", "--purge", answer="delete\n").stdout and not config.exists()
    assert home.exists(".local/bin") and game.exists()


def test_installer_names_what_is_missing(home):
    home.python(1)
    result = home.run("install-worker.sh")
    assert result.returncode == 1 and f"sudo apt install python3.{sys.version_info[1]}-venv" in result.stdout
    home.python(0)
    (home.bin / "claude").unlink()
    result = home.run("install-worker.sh")
    assert result.returncode == 1 and "Claude Code is missing" in result.stdout
    assert not home.exists(".local/share/claude-scheduler")
