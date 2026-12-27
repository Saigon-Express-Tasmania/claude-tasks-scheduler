#!/usr/bin/env bash
# Replaces the installed worker with the version in this checkout and restarts it.
# Configuration, credentials and logs are kept.
#
#   git pull && scripts/update-worker.sh [--force]
set -euo pipefail

LAUNCHER=${HOME:?}/.local/bin/claude-scheduler-worker
[[ $(id -u) != 0 ]] || { echo "Error: do not run this as root." >&2; exit 1; }
[[ -x $LAUNCHER ]] || { echo "Error: the worker is not installed. Run scripts/install-worker.sh." >&2; exit 1; }

code=0
"$LAUNCHER" status || code=$?
if [[ $code == 3 && ${1:-} != --force ]]; then
  echo "Error: a task is running, and restarting would interrupt it. Pause the machine in the dashboard and wait, or use --force." >&2
  exit 1
fi
exec "$(dirname "${BASH_SOURCE[0]}")/install-worker.sh" --update
