#!/usr/bin/env bash
# Opens a GNOME Shell in a window, with only this extension enabled, to try it
# without touching your session: its settings, extensions and D-Bus session are
# throwaway copies. Close the window (or press Ctrl+C here) to quit.
#
#   scripts/try-nested.sh            # the extension only
#   scripts/try-nested.sh --menus    # also opens a test app with a menu bar
#   BANANA_FAKE_MENUS=1 scripts/try-nested.sh   # fake menus on every window
#
# Needs about 600 MB of free memory.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UUID="$(sed -n 's/.*"uuid": *"\([^"]*\)".*/\1/p' "$ROOT/metadata.json")"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export XDG_DATA_HOME="$TMP/data" XDG_CONFIG_HOME="$TMP/config" XDG_CACHE_HOME="$TMP/cache" XDG_STATE_HOME="$TMP/state"
EXT="$XDG_DATA_HOME/gnome-shell/extensions/$UUID"
mkdir -p "$EXT" "$XDG_CONFIG_HOME"
(cd "$ROOT" && tar --exclude=.git --exclude=.work -cf - .) | tar -xf - -C "$EXT"
glib-compile-schemas "$EXT/schemas"
MENUS="${1:-}"
APP="$ROOT/scripts/menu-test-app.js"

dbus-run-session -- bash -c '
    gsettings set org.gnome.shell disable-user-extensions false
    gsettings set org.gnome.shell enabled-extensions "[\"'"$UUID"'\"]"
    gsettings set org.gnome.shell welcome-dialog-last-shown-version "999"
    WD=banana-nested-$$
    gnome-shell --nested --wayland --wayland-display "$WD" &
    pid=$!
    if [ "'"$MENUS"'" = "--menus" ]; then
        sleep 6
        WAYLAND_DISPLAY="$WD" GDK_BACKEND=wayland gjs -m "'"$APP"'" &
    fi
    wait $pid
' 2>&1 | grep --line-buffered -E "Banana|JS ERROR|Gjs-CRITICAL|activated"
