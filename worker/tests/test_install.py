"""The install scripts in a throwaway home directory, for both systems on either of them.
Only the tools of the system are replaced; the stand-ins start and stop the installed worker for real."""

from __future__ import annotations

import os
import plistlib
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
PLIST = "Library/LaunchAgents/com.claude-scheduler.worker.plist"

SYSTEMCTL = """#!/bin/sh
echo "$*" >> "$HOME/systemctl.log"
stop() { [ -f "$HOME/service.pid" ] && kill "$(cat "$HOME/service.pid")" 2>/dev/null; rm -f "$HOME/service.pid"; }
case "$*" in
  *is-active*) kill -0 "$(cat "$HOME/service.pid")" 2>/dev/null ;;
  *restart*) stop; sleep 0.5; "$HOME/.local/bin/claude-scheduler-worker" run >> "$HOME/service.log" 2>&1 & echo $! > "$HOME/service.pid" ;;
  *disable*) stop ;;
esac
"""
# launchd: "bootstrap" runs what the plist says, "bootout" stops it.
LAUNCHCTL = """#!{python}
import os, pathlib, plistlib, signal, subprocess, sys
home = pathlib.Path(os.environ["HOME"])
pid, calls = home / "service.pid", home / "launchctl.log"
with calls.open("a") as file:
    print(*sys.argv[1:], file=file)
def alive():
    return pid.exists() and subprocess.run(["ps", "-o", "stat=", "-p", pid.read_text()], capture_output=True, text=True).stdout.strip()[:1] not in ("", "Z")
match sys.argv[1:]:
    case ["print", target] if target.count("/") == 1:
        pass
    case ["print", _]:
        if not pid.exists():
            sys.exit(113)
        print("state = running" if alive() else "state = not running")
    case ["bootstrap", _, plist]:
        job = plistlib.loads(pathlib.Path(plist).read_bytes())
        with open(job["StandardErrorPath"], "a") as log:
            process = subprocess.Popen(job["ProgramArguments"], env=job["EnvironmentVariables"], stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        pid.write_text(str(process.pid))
    case ["bootout", _]:
        if alive():
            os.kill(int(pid.read_text()), signal.SIGTERM)
            while alive():
                pass
        pid.unlink()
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
    def __init__(self, path: Path, system: str):
        self.path, self.bin, self.system = path, path / "shims", system
        self.bin.mkdir(parents=True)
        self.tool("uname", f"#!/bin/sh\necho {system}\n")
        if system == "Darwin":
            self.tool("launchctl", LAUNCHCTL.format(python=sys.executable))
            self.tool("osascript", '#!/bin/sh\necho "$*" >> "$HOME/dialogs.log"\ncat > /dev/null\ncat "$HOME/answer" 2>/dev/null\n')
            self.tool("osacompile", '#!/bin/sh\nmkdir -p "$2" && echo "$4" > "$2/script"\n')
        else:
            self.tool("systemctl", SYSTEMCTL)
            self.tool("loginctl", '#!/bin/sh\necho "$*" >> "$HOME/loginctl.log"\n')
        self.tool("claude", f'#!/bin/sh\nexec "{sys.executable}" "{FAKE_CLAUDE}" "$@"\n')
        self.python(0)

    def tool(self, name: str, text: str) -> None:
        (self.bin / name).write_text(text)
        (self.bin / name).chmod(0o755)

    def python(self, ensurepip: int) -> None:
        self.tool("python3", PYTHON.format(ensurepip=ensurepip, python=sys._base_executable, packages=sysconfig.get_path("purelib")))

    def run(self, script: str, *args: str, answer: str = "", **extra: str) -> subprocess.CompletedProcess:
        env = {"HOME": str(self.path), "PATH": f"{self.bin}:/usr/bin:/bin", "LANG": "C.UTF-8", "CLAUDE_SCHEDULER_START_WAIT": "1", **extra}
        return subprocess.run([SCRIPTS / script, *args], env=env, input=answer, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)

    def exists(self, relative: str) -> bool:
        return (self.path / relative).exists()


@pytest.fixture(params=["Linux", "Darwin"])
def home(tmp_path, request):
    home = Home(tmp_path / "home", request.param)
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
    mac, service = home.system == "Darwin", home.path / "service.log"
    if mac:
        service = home.path / ".local/state/claude-scheduler/worker.log"
        job = plistlib.loads((home.path / PLIST).read_bytes())
        assert job["EnvironmentVariables"]["PATH"].startswith(f"{home.path}/.local/bin:{home.bin}:")
        assert job["KeepAlive"] and job["RunAtLoad"] and f"bootstrap gui/{os.getuid()} {home.path / PLIST}" in (home.path / "launchctl.log").read_text()
        icons = home.run("worker-control.sh", "icons")
        assert icons.returncode == 0, icons.stdout
        for action in ("Start", "Stop"):  # runs the installed copy, not the checkout
            script = (home.path / f"Desktop/{action} Claude worker.app/script").read_text()
            assert f"{home.path}/.local/share/claude-scheduler/current/worker-control.sh" in script and f" {action.lower()} <" in script
    else:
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
        assert time.monotonic() < deadline, service.read_text()
        time.sleep(0.2)
    refused = home.run("update-worker.sh")
    assert refused.returncode == 1 and "Current: Task" in refused.stdout and "a task is running" in refused.stdout
    if mac:  # the icons ask before they interrupt the task
        kept = home.run("worker-control.sh", "stop", FROM_ICON="1")
        assert kept.returncode == 0 and "keeps running" in kept.stdout and owner.status(task) == "running"
        assert "Stop anyway|Keep running" in (home.path / "dialogs.log").read_text()
        (home.path / "answer").write_text("Stop anyway\n")
        assert "The worker is stopped." in home.run("worker-control.sh", "stop", FROM_ICON="1").stdout and not home.exists("service.pid")
        assert owner.status(task) == "interrupted"
        assert "already stopped" in home.run("worker-control.sh", "stop").stdout
        assert "The worker is running." in home.run("worker-control.sh", "start").stdout
    updated = home.run("update-worker.sh", "--force")
    assert updated.returncode == 0, updated.stdout
    assert (config / "credentials.env").exists()

    removed = home.run("uninstall-worker.sh")
    assert removed.returncode == 0, removed.stdout
    assert not home.exists(".local/bin/claude-scheduler-worker") and not home.exists(".config/systemd/user/claude-scheduler.service")
    assert not home.exists(PLIST) and not list(home.path.glob("*/*Claude worker.app")) and not home.exists("service.pid")
    assert not home.exists(".local/share/claude-scheduler") and (config / "credentials.env").exists() and game.exists()
    assert "Kept." in home.run("uninstall-worker.sh", "--purge", answer="no\n").stdout and config.exists()
    assert "Deleted." in home.run("uninstall-worker.sh", "--purge", answer="delete\n").stdout and not config.exists()
    assert home.exists(".local/bin") and game.exists()


def test_installer_names_what_is_missing(home):
    home.python(1)
    result = home.run("install-worker.sh")
    hint = "Install Python with Homebrew" if home.system == "Darwin" else f"sudo apt install python3.{sys.version_info[1]}-venv"
    assert result.returncode == 1 and hint in result.stdout
    home.python(0)
    (home.bin / "claude").unlink()
    result = home.run("install-worker.sh")
    assert result.returncode == 1 and "Claude Code is missing" in result.stdout
    assert not home.exists(".local/share/claude-scheduler")


def test_start_before_setup_says_so(tmp_path):
    result = Home(tmp_path / "home", "Darwin").run("worker-control.sh", "start")
    assert result.returncode == 1 and "not set up yet" in result.stdout
