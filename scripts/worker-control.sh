#!/usr/bin/env bash
# Starts or stops the worker and shows the result as a desktop message.
#
#   scripts/worker-control.sh start
#   scripts/worker-control.sh stop | restart [--force]   asks first if a task is running, unless forced
#   scripts/worker-control.sh running                    prints nothing, succeeds if the worker is running
#   scripts/worker-control.sh icons                      put "Start" and "Stop" icons on the desktop
set -euo pipefail

SERVICE=claude-scheduler
LAUNCHER=${HOME:?}/.local/bin/claude-scheduler-worker
TITLE="Claude Scheduler"
STOPPED="The worker is stopped. No tasks start until you start it again"

# --- Linux: systemd -----------------------------------------------------------

LOGS="journalctl --user -u $SERVICE -n 50"
service_running() { systemctl --user --quiet is-active "$SERVICE"; }
service_start() { systemctl --user start "$SERVICE"; }
service_stop() { systemctl --user stop "$SERVICE"; } # also ends waiting for an automatic restart

message() { # kind, text
  local icon=dialog-information
  case $1 in started) icon=media-playback-start ;; stopped) icon=media-playback-stop ;; error) icon=dialog-error ;; esac
  notify-send --app-name="$TITLE" --icon="$icon" "$TITLE" "$2" 2> /dev/null
}
ask() { zenity --question --title="$TITLE" --text="$1" --ok-label="Stop anyway" --cancel-label="Keep running" --default-cancel 2> /dev/null; }

icon() { # file, name, action, icon
  local file=$DESKTOP/$1.desktop
  printf '[Desktop Entry]\nType=Application\nName=%s\nExec="%s" %s\nIcon=%s\nTerminal=false\n' "$2" "$SELF" "$3" "$4" > "$file"
  chmod 755 "$file"
  # Ubuntu only starts desktop icons that are marked as trusted.
  gio set "$file" metadata::trusted true || echo "Right-click the icon and choose Allow Launching."
  echo "Created $file"
}
icons() {
  SELF=$(realpath "${BASH_SOURCE[0]}")
  DESKTOP=$(xdg-user-dir DESKTOP)
  icon claude-scheduler-start "Start Claude worker" start media-playback-start
  icon claude-scheduler-stop "Stop Claude worker" stop media-playback-stop
}

# --- macOS: launchd -----------------------------------------------------------

if [[ $(uname -s) == Darwin ]]; then
  LABEL=com.claude-scheduler.worker
  DOMAIN=gui/$(id -u)
  PLIST=$HOME/Library/LaunchAgents/$LABEL.plist
  LOGS=$HOME/.local/state/claude-scheduler/worker.log
  STOPPED="$STOPPED or log in to this Mac again"

  service_loaded() { launchctl print "$DOMAIN/$LABEL" > /dev/null 2>&1; }
  service_running() {
    local state
    state=$(launchctl print "$DOMAIN/$LABEL" 2> /dev/null) && [[ $state == *"state = running"* ]]
  }
  service_start() {
    [[ -f $PLIST ]] || { say error "The worker is not set up yet. Run scripts/install-worker.sh in Terminal."; exit 1; }
    ! service_running || return 0
    service_stop && launchctl enable "$DOMAIN/$LABEL" && launchctl bootstrap "$DOMAIN" "$PLIST"
  }
  service_stop() { # unloads it, otherwise launchd starts it again
    local tries=0
    ! service_loaded || launchctl bootout "$DOMAIN/$LABEL" 2> /dev/null || true
    # The worker first ends Claude Code and reports the result, for up to a minute.
    while service_loaded; do
      tries=$((tries + 1))
      [[ $tries -le 140 ]] || return 1
      sleep 0.5
    done
  }

  dialog() { # text, buttons separated by |, default button, seconds until it closes. Prints the chosen button.
    osascript - "$1" "$TITLE" "$2" "$3" "$4" 2> /dev/null << 'APPLESCRIPT'
on run {message, heading, choices, preferred, patience}
  set AppleScript's text item delimiters to "|"
  tell current application to activate
  return button returned of (display dialog message with title heading buttons (text items of choices) default button preferred giving up after (patience as integer))
end run
APPLESCRIPT
  }
  # Dialogs, because macOS hides notifications of scripts by default. In a terminal, the printed line is enough.
  message() { [[ -z ${FROM_ICON:-} ]] || dialog "$2" OK OK 10 > /dev/null; }
  ask() { [[ $(dialog "$1" "Stop anyway|Keep running" "Keep running" 300) == "Stop anyway" ]]; } # no answer means no

  icon() { # name, action, symbol, color
    # Only a link goes on the desktop: macOS would ask before an app that is itself there may run its script.
    local app="$HOME/Applications/$1.app" link="$HOME/Desktop/$1.app"
    rm -rf "$app" "$link"
    osacompile -o "$app" -e "do shell script \"FROM_ICON=1 \" & quoted form of \"$SELF\" & \" $2 < /dev/null > /dev/null 2>&1 || true\"" \
      2> >(grep -v "replacing existing signature" >&2)
    # Only decoration, so a failure does not matter.
    osascript -l JavaScript - "$app" "$3" "$4" > /dev/null 2>&1 << 'JAVASCRIPT' || true
ObjC.import("AppKit")
function run([app, symbol, color]) {
  const palette = $.NSImageSymbolConfiguration.configurationWithPaletteColors($([$.NSColor.whiteColor, $.NSColor[color]]))
  const large = $.NSImageSymbolConfiguration.configurationWithPointSizeWeight(300, 0)
  const shape = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription(symbol, "")
    .imageWithSymbolConfiguration(large.configurationByApplyingConfiguration(palette))
  const image = $.NSImage.alloc.initWithSize($.NSMakeSize(512, 512))
  image.lockFocus
  shape.drawInRect($.NSMakeRect(36, 36, 440, 440))
  image.unlockFocus
  $.NSWorkspace.sharedWorkspace.setIconForFileOptions(image, app, 0)
}
JAVASCRIPT
    ln -s "$app" "$link"
    echo "Created $link"
  }
  icons() {
    SELF=$HOME/.local/share/claude-scheduler/current/worker-control.sh
    [[ -x $SELF ]] || { echo "Error: the worker is not installed. Run scripts/install-worker.sh." >&2; exit 1; }
    mkdir -p "$HOME/Applications" "$HOME/Desktop"
    icon "Start Claude worker" start play.circle.fill systemGreenColor
    icon "Stop Claude worker" stop stop.circle.fill systemRedColor
  }
fi

# --- both -----------------------------------------------------------------------

say() { # kind, text
  echo "$2"
  message "$1" "$2" || true
}

confirm_interruption() {
  local question="The worker is busy. Stopping it interrupts every running task, and you have to retry those later. Stop anyway?"
  if [[ -t 0 ]]; then
    read -r -p "$question [y/N] " answer && [[ $answer == [yY]* ]]
  else
    ask "$question"
  fi
}

start() {
  service_start || true
  sleep 2
  if service_running; then say started "The worker is running."
  else say error "The worker did not start. See: $LOGS"; exit 1; fi
}

stop() { # --force
  local code=0
  if [[ ${1:-} != --force ]]; then
    "$LAUNCHER" status > /dev/null || code=$?
    if [[ $code == 3 ]] && ! confirm_interruption; then say info "The worker keeps running."; exit; fi
  fi
  service_stop || { say error "The worker could not be stopped."; exit 1; }
}

case ${1:-} in
  start) start ;;
  stop)
    if service_running; then stop "${2:-}"; say stopped "$STOPPED."
    else service_stop; say stopped "The worker is already stopped."; fi ;;
  restart) stop "${2:-}"; start ;;
  running) service_running ;;
  icons) icons ;;
  *) echo "Usage: $0 start | stop | restart [--force] | running | icons" >&2; exit 2 ;;
esac
