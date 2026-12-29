#!/usr/bin/env bash
# Stops and removes the worker. Your projects are never touched.
#
#   scripts/uninstall-worker.sh            keeps configuration, credentials and logs
#   scripts/uninstall-worker.sh --purge    also deletes those, after asking
set -euo pipefail

SERVICE=claude-scheduler.service
UNITS=${HOME:?}/.config/systemd/user
CONFIG=$HOME/.config/claude-scheduler
STATE=$HOME/.local/state/claude-scheduler
[[ $(id -u) != 0 ]] || { echo "Error: do not run this as root." >&2; exit 1; }

if [[ $(uname -s) == Darwin ]]; then
  "$(dirname "${BASH_SOURCE[0]}")/worker-control.sh" stop --force
  rm -f "$HOME/Library/LaunchAgents/com.claude-scheduler.worker.plist"
  for folder in Applications Desktop; do rm -rf "$HOME/$folder/Start Claude worker.app" "$HOME/$folder/Stop Claude worker.app"; done
else
  systemctl --user disable --now "$SERVICE" 2> /dev/null || true
  rm -f "${UNITS:?}/${SERVICE:?}" "${UNITS:?}/${SERVICE:?}.d/path.conf"
  rmdir "${UNITS:?}/${SERVICE:?}.d" 2> /dev/null || true
  systemctl --user daemon-reload
fi
rm -rf "${HOME:?}/.local/share/claude-scheduler"
rm -f "${HOME:?}/.local/bin/claude-scheduler-worker"
echo "The worker is removed."

if [[ ${1:-} == --purge ]]; then
  echo "This permanently deletes the credentials, the allowlist and all local logs:"
  printf '  %s\n' "$CONFIG" "$STATE"
  read -r -p "Type 'delete' to continue: " answer
  if [[ $answer == delete ]]; then rm -rf "${CONFIG:?}" "${STATE:?}"; echo "Deleted."; else echo "Kept."; fi
else
  echo "Kept: $CONFIG and $STATE. Delete them with --purge."
fi
echo "Now revoke this machine in the dashboard and delete its user in Supabase under Authentication > Users."
[[ $(uname -s) == Darwin ]] || echo "If nothing else needs it: loginctl disable-linger"
