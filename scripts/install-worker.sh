#!/usr/bin/env bash
# Installs the worker for the current user. Needs no root access and opens no ports.
#
#   scripts/install-worker.sh [--project DIR]...   install, or repair an installation
#   scripts/install-worker.sh --update             only replace the program (see update-worker.sh)
set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
APP=${HOME:?}/.local/share/claude-scheduler
LAUNCHER=$HOME/.local/bin/claude-scheduler-worker
CONFIG=$HOME/.config/claude-scheduler
UNITS=$HOME/.config/systemd/user
SERVICE=claude-scheduler.service
PLIST=$HOME/Library/LaunchAgents/com.claude-scheduler.worker.plist   # macOS
STATE=$HOME/.local/state/claude-scheduler
SYSTEM=$(uname -s)

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }

UPDATE=no
PROJECTS=()
while (($#)); do
  case $1 in
    --project) [[ -n ${2:-} ]] || fail "--project needs a directory"; PROJECTS+=("$2"); shift 2 ;;
    --update) UPDATE=yes; shift ;;
    -h | --help) sed -n '2,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) fail "Unknown option: $1" ;;
  esac
done

say "Checking this machine"
[[ $SYSTEM == Linux || $SYSTEM == Darwin ]] || fail "The worker needs Linux with systemd, or macOS."
[[ $(id -u) != 0 ]] || fail "Do not run this as root or with sudo. Use the account that runs Claude Code."
if [[ $SYSTEM == Darwin ]]; then
  launchctl print "gui/$(id -u)" > /dev/null 2>&1 || fail "Log in to this account on the Mac's own screen first. The worker belongs to that session."
  git --version > /dev/null 2>&1 || fail "Git is missing. Run: xcode-select --install"
else
  command -v systemctl > /dev/null || fail "systemd is required."
  systemctl --user show-environment > /dev/null 2>&1 || fail "Your systemd user session is not available. Log in to this account directly (not with su or sudo) and try again."
  command -v git > /dev/null || fail "Git is missing. Run: sudo apt install git"
fi

PYTHON=
for candidate in python3 python3.14 python3.13 python3.12; do
  if command -v "$candidate" > /dev/null && "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 12))'; then PYTHON=$(command -v "$candidate"); break; fi
done
[[ -n $PYTHON ]] || fail "Python 3.12 or newer is required (Ubuntu 24.04 or later includes it; on macOS, install it with Homebrew or from python.org)."
if ! "$PYTHON" -c 'import ensurepip, venv' 2> /dev/null; then
  [[ $SYSTEM == Linux ]] || fail "Python cannot create virtual environments. Install Python with Homebrew or from python.org."
  fail "Python cannot create virtual environments. Run: sudo apt install $("$PYTHON" -c 'import sys; print("python%d.%d-venv" % sys.version_info[:2])')"
fi
echo "Python: $("$PYTHON" --version) ($PYTHON)"

# A fresh Claude Code install may not be on this shell's PATH yet.
[[ :$PATH: == *":$HOME/.local/bin:"* ]] || PATH=$HOME/.local/bin:$PATH
command -v claude > /dev/null || fail "Claude Code is missing. Install it as described on https://code.claude.com/docs/en/setup, run 'claude' once and log in."
echo "Claude Code: $(claude --version) ($(command -v claude))"
claude auth status > /dev/null 2>&1 || echo "Warning: Claude Code is not logged in. Run 'claude auth login' before the first task."

say "Installing the worker in $APP"
mkdir -p "$APP" "$(dirname "$LAUNCHER")"
# Built next to the current version and swapped in only when complete.
rm -rf "${APP:?}/next"
mkdir -p "$APP/next/src"
"$PYTHON" -m venv "$APP/next/venv"
"$APP/next/venv/bin/python" -m pip install --quiet --disable-pip-version-check -r "$REPO/worker/requirements.txt"
tar -C "$REPO/worker/src" --exclude=__pycache__ -cf - claude_scheduler_worker | tar -C "$APP/next/src" -xf -
"$APP/next/venv/bin/python" - "$APP/current/src" << 'PY'
import pathlib, sys, sysconfig
pathlib.Path(sysconfig.get_path("purelib"), "claude-scheduler.pth").write_text(sys.argv[1] + "\n")
PY
# A copy, because macOS restricts what a desktop icon may read in Documents, where a checkout may be.
install -m 755 "$REPO/scripts/worker-control.sh" "$APP/next/worker-control.sh"
rm -rf "${APP:?}/previous"
[[ ! -d $APP/current ]] || mv "$APP/current" "$APP/previous"
mv "$APP/next" "$APP/current"
printf '#!/bin/sh\nexec "%s" -m claude_scheduler_worker "$@"\n' "$APP/current/venv/bin/python" > "$LAUNCHER"
chmod 755 "$LAUNCHER"
echo "Worker $("$LAUNCHER" --version)"

if [[ $UPDATE == no ]]; then
  say "Credentials"
  mkdir -p "$CONFIG"
  chmod 700 "$CONFIG"
  [[ -f $CONFIG/config.toml ]] || install -m 600 "$REPO/worker/config.example.toml" "$CONFIG/config.toml"
  if [[ -f $CONFIG/credentials.env ]]; then
    echo "Keeping $CONFIG/credentials.env. Change it with: claude-scheduler-worker configure"
  elif [[ -t 0 ]]; then
    "$LAUNCHER" configure
  else
    fail "No credentials yet. Run in a terminal: $LAUNCHER configure. Then start this script again."
  fi

  say "Project directories"
  # The bash 3.2 of macOS treats an empty array as unset.
  for project in ${PROJECTS[@]+"${PROJECTS[@]}"}; do "$LAUNCHER" add-project "$project"; done
  if [[ -t 0 && ${#PROJECTS[@]} == 0 && -z $("$LAUNCHER" projects) ]]; then
    echo "The worker only opens directories that you allow here, on this machine."
    while read -r -e -p "Project directory (empty to finish): " project && [[ -n $project ]]; do
      "$LAUNCHER" add-project "${project/#\~/$HOME}" || true
    done
  fi
  "$LAUNCHER" projects
fi

say "Starting the service"
if [[ $SYSTEM == Darwin ]]; then
  mkdir -p "$(dirname "$PLIST")" "$STATE"
  chmod 700 "$STATE"
  # A LaunchAgent, not a daemon: it runs as you, in the session that can read Claude's login from the keychain.
  # launchd does not read your shell profile, but Claude Code needs the same tools as you.
  "$PYTHON" - "$PLIST" "$LAUNCHER" "$STATE/worker.log" << 'PY'
import os, plistlib, sys
plist, launcher, log = sys.argv[1:]
with open(plist, "wb") as file:
    plistlib.dump({
        "Label": "com.claude-scheduler.worker",
        "ProgramArguments": [launcher, "run"],
        "EnvironmentVariables": {"HOME": os.environ["HOME"], "PATH": os.environ["PATH"], "LANG": "en_US.UTF-8"},
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 10,
        "ExitTimeOut": 60,  # on stop the worker ends Claude Code itself and records what happened
        "ProcessType": "Interactive",  # builds and tests run at full speed
        "StandardOutPath": log,
        "StandardErrorPath": log,
    }, file)
PY
  "$APP/current/worker-control.sh" restart --force || fail "The service did not start. See: $STATE/worker.log"

  say "Verifying the connection"
  sleep "${CLAUDE_SCHEDULER_START_WAIT:-3}"
  "$APP/current/worker-control.sh" running || { tail -n 15 "$STATE/worker.log" || true; fail "The service did not stay running."; }
  "$LAUNCHER" check || fail "The worker is installed, but the points marked PROBLEM need attention. Verify again with: claude-scheduler-worker check"
  cat << EOF

The worker is running and starts when you log in to this Mac.
  Desktop icons:  $REPO/scripts/worker-control.sh icons
  Logs:           tail -f $STATE/worker.log
If macOS asks whether Python may access a folder with your projects, choose Allow.
Make sure that the Mac does not sleep while you are away (docs/WORKER_SETUP.md).
EOF
  exit
fi

mkdir -p "$UNITS"
install -m 644 "$REPO/systemd/$SERVICE" "$UNITS/$SERVICE"
# Services do not read your shell profile, but Claude Code needs the same tools as you.
mkdir -p "$UNITS/$SERVICE.d"
escaped=${PATH//\\/\\\\}; escaped=${escaped//\"/\\\"}; escaped=${escaped//%/%%}
printf '[Service]\nEnvironment="PATH=%s"\n' "$escaped" > "$UNITS/$SERVICE.d/path.conf"
systemctl --user daemon-reload
systemctl --user enable --quiet "$SERVICE"
systemctl --user restart "$SERVICE"
# Start at boot and keep running after logout.
loginctl enable-linger || echo "Warning: the service will stop when you log out. Run: sudo loginctl enable-linger $(id -un)"

say "Verifying the connection"
sleep "${CLAUDE_SCHEDULER_START_WAIT:-3}"
if ! systemctl --user --quiet is-active "$SERVICE"; then
  systemctl --user status "$SERVICE" --no-pager --lines 15 || true
  fail "The service did not stay running."
fi
"$LAUNCHER" check || fail "The worker is installed, but the points marked PROBLEM need attention. Verify again with: claude-scheduler-worker check"
cat << EOF

The worker is running and starts with this computer.
  Status:   systemctl --user status claude-scheduler
  Logs:     journalctl --user -u claude-scheduler -f
Make sure that the computer does not suspend while you are away (docs/WORKER_SETUP.md).
EOF
