#!/usr/bin/env bash
# Starts or stops the worker and shows the result as a desktop message.
#
#   scripts/worker-control.sh start | stop
#   scripts/worker-control.sh icons     put "Start" and "Stop" icons on the desktop
set -euo pipefail

SERVICE=claude-scheduler
LAUNCHER=${HOME:?}/.local/bin/claude-scheduler-worker
TITLE="Claude Scheduler"

say() { # icon, text
  echo "$2"
  notify-send --app-name="$TITLE" --icon="$1" "$TITLE" "$2" 2> /dev/null || true
}

confirm_interruption() {
  local question="The worker is busy. Stopping it interrupts every running task, and you have to retry those later. Stop anyway?"
  if [[ -t 0 ]]; then
    read -r -p "$question [y/N] " answer && [[ $answer == [yY]* ]]
  else
    zenity --question --title="$TITLE" --text="$question" --ok-label="Stop anyway" --cancel-label="Keep running" --default-cancel 2> /dev/null
  fi
}

icon() { # file, name, action, icon
  local file=$DESKTOP/$1.desktop
  printf '[Desktop Entry]\nType=Application\nName=%s\nExec="%s" %s\nIcon=%s\nTerminal=false\n' "$2" "$SELF" "$3" "$4" > "$file"
  chmod 755 "$file"
  # Ubuntu only starts desktop icons that are marked as trusted.
  gio set "$file" metadata::trusted true || echo "Right-click the icon and choose Allow Launching."
  echo "Created $file"
}

case ${1:-} in
  start)
    systemctl --user start "$SERVICE" || true
    sleep 2
    if systemctl --user --quiet is-active "$SERVICE"; then say media-playback-start "The worker is running."
    else say dialog-error "The worker did not start. See: journalctl --user -u $SERVICE -n 50"; exit 1; fi ;;
  stop)
    if ! systemctl --user --quiet is-active "$SERVICE"; then
      systemctl --user stop "$SERVICE" # also ends waiting for an automatic restart
      say media-playback-stop "The worker is already stopped."
      exit
    fi
    code=0; "$LAUNCHER" status > /dev/null || code=$?
    if [[ $code == 3 ]] && ! confirm_interruption; then say dialog-information "The worker keeps running."; exit; fi
    if systemctl --user stop "$SERVICE"; then say media-playback-stop "The worker is stopped. No tasks start until you start it again."
    else say dialog-error "The worker could not be stopped."; exit 1; fi ;;
  icons)
    SELF=$(realpath "${BASH_SOURCE[0]}")
    DESKTOP=$(xdg-user-dir DESKTOP)
    icon claude-scheduler-start "Start Claude worker" start media-playback-start
    icon claude-scheduler-stop "Stop Claude worker" stop media-playback-stop ;;
  *) echo "Usage: $0 start | stop | icons" >&2; exit 2 ;;
esac
