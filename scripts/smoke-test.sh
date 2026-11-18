#!/usr/bin/env bash
# Starts a throwaway headless GNOME Shell with only this extension enabled,
# enables it, disables it, enables it again, and prints the extension state and
# every log line from the extension or from JS errors.
# Usage: scripts/smoke-test.sh [seconds]   (needs ~600 MB of free memory)
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UUID="$(sed -n 's/.*"uuid": *"\([^"]*\)".*/\1/p' "$ROOT/metadata.json")"
SECS="${1:-12}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export XDG_DATA_HOME="$TMP/data" XDG_CONFIG_HOME="$TMP/config" XDG_CACHE_HOME="$TMP/cache" XDG_STATE_HOME="$TMP/state"
EXT="$XDG_DATA_HOME/gnome-shell/extensions/$UUID"
mkdir -p "$EXT" "$XDG_CONFIG_HOME"
(cd "$ROOT" && tar --exclude=.git --exclude=.work -cf - .) | tar -xf - -C "$EXT"
glib-compile-schemas "$EXT/schemas"

dbus-run-session -- bash -c '
    gsettings set org.gnome.shell disable-user-extensions false
    gsettings set org.gnome.shell enabled-extensions "[\"'"$UUID"'\"]"
    gnome-shell --headless --wayland --no-x11 --virtual-monitor 1920x1080 \
        --wayland-display banana-smoke-$$ > "'"$TMP"'/shell.log" 2>&1 &
    pid=$!
    call() { gdbus call --session --dest org.gnome.Shell.Extensions \
        --object-path /org/gnome/Shell/Extensions \
        --method org.gnome.Shell.Extensions.$1 "'"$UUID"'" 2>&1; }
    state() { call GetExtensionInfo | grep -oE "'"'"'(state|error)'"'"': <[^>]*>" | tr "\n" " "; echo; }
    for i in $(seq 1 30); do gdbus introspect --session --dest org.gnome.Shell.Extensions \
        --object-path /org/gnome/Shell/Extensions >/dev/null 2>&1 && break; sleep 0.5; done
    sleep 3
    echo "after start:   $(state)"
    call DisableExtension >/dev/null; sleep 1; echo "after disable: $(state)"
    call EnableExtension >/dev/null; sleep 1; echo "after enable:  $(state)"
    sleep '"$SECS"'
    echo "at the end:    $(state)"
    kill $pid; wait $pid 2>/dev/null
' 2>>"$TMP/dbus.log"
echo "--- log lines from the extension and JS errors ---"
grep -E "Banana|JS ERROR|JS WARNING|Error|Exception|$UUID|Gjs-CRITICAL|Stack trace|^#[0-9]" "$TMP/shell.log" | grep -vE "libinput|Could not|xwayland|Xwayland" | head -150
