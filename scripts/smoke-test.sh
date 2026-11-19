#!/usr/bin/env bash
# Starts a throwaway headless GNOME Shell with only this extension enabled,
# enables it, disables it, enables it again, and prints the extension state and
# every log line from the extension or from JS errors.
# Usage: scripts/smoke-test.sh [seconds]   (needs ~600 MB of free memory)
# BANANA_SMOKE_SCRIPT=file runs a bash snippet inside the test session after
# the settings changes. It can call `ev 'js code'` (runs in the Shell through
# the test-only helper extension in scripts/smoke-helper and prints the
# JSON result) and launch apps on $WAYLAND_DISPLAY.
# BANANA_SMOKE_EXTRA="uuid uuid" also enables these extensions, copied from
# ~/.local/share/gnome-shell/extensions (or /usr/share/gnome-shell/extensions).
# BANANA_SMOKE_DCONF=file loads a `dconf dump /` style file before start.
# Inside BANANA_SMOKE_SCRIPT, `shot file.png` saves a screenshot.
# BANANA_SMOKE_X11=1 starts the Shell with Xwayland (for X11 apps).
# BANANA_SMOKE_MONITORS="1920x1080 1280x720" sets the virtual monitors
# (default: one 1920x1080).
# BANANA_SMOKE_SET="key value;key value" changes extension settings one by
# one (a second apart) after the enable/disable cycle, e.g.
#   BANANA_SMOKE_SET="autohide-mode 'always';autohide-mode 'never'" scripts/smoke-test.sh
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
HELPER="$XDG_DATA_HOME/gnome-shell/extensions/smoke-helper@banana-top-bar"
mkdir -p "$HELPER" && cp "$ROOT"/scripts/smoke-helper/* "$HELPER/"
export BANANA_SMOKE_TEST=1 EXT
EXTRA_LIST=""
for extra in ${BANANA_SMOKE_EXTRA:-}; do
    src="$HOME/.local/share/gnome-shell/extensions/$extra"
    [ -d "$src" ] || src="/usr/share/gnome-shell/extensions/$extra"
    [ -d "$src" ] || { echo "extra extension $extra not found"; continue; }
    if [[ "$src" == "$HOME"* ]]; then
        mkdir -p "$XDG_DATA_HOME/gnome-shell/extensions/$extra"
        (cd "$src" && tar --exclude=.git -cf - .) | tar -xf - -C "$XDG_DATA_HOME/gnome-shell/extensions/$extra"
    fi
    EXTRA_LIST="$EXTRA_LIST, \"$extra\""
done
export EXTRA_LIST

dbus-run-session -- bash -c '
    [ -n "${BANANA_SMOKE_DCONF:-}" ] && dconf load / < "$BANANA_SMOKE_DCONF"
    gsettings set org.gnome.shell disable-user-extensions false
    gsettings set org.gnome.shell enabled-extensions "[\"'"$UUID"'\", \"smoke-helper@banana-top-bar\"$EXTRA_LIST]"
    WD=banana-smoke-$$
    X11FLAG=--no-x11; [ "${BANANA_SMOKE_X11:-}" = 1 ] && X11FLAG=
    MONS=; for m in ${BANANA_SMOKE_MONITORS:-1920x1080}; do MONS="$MONS --virtual-monitor $m"; done
    gnome-shell --headless --wayland $X11FLAG $MONS \
        --wayland-display "$WD" > "'"$TMP"'/shell.log" 2>&1 &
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
    # The Shell starts in the overview; leave it so the session looks normal.
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.freedesktop.DBus.Properties.Set org.gnome.Shell OverviewActive "<false>" >/dev/null 2>&1
    sleep 1
    IFS=";" read -ra sets <<< "${BANANA_SMOKE_SET:-}"
    for kv in "${sets[@]}"; do
        [ -n "$kv" ] || continue
        eval "gsettings --schemadir \"'"$EXT"'/schemas\" set org.gnome.shell.extensions.banana-top-bar $kv"
        sleep 1; echo "after set $kv: $(state)"
    done
    shot() { ev "const f = Gio.File.new_for_path(\"$1\"); const s = f.replace(null, false, 0, null); const sh = new Shell.Screenshot(); await new Promise((ok, ko) => sh.screenshot(false, s, (o, r) => { try { o.screenshot_finish(r); ok(); } catch (e) { ko(e); } })); s.close(null); return \"saved\";"; }
    ev() { gdbus call --session --dest org.banana.SmokeTest --object-path /org/banana/SmokeTest \
        --method org.banana.SmokeTest.Eval "$1" 2>&1 | sed -e "s/^(.//" -e "s/.,)\$//"; }
    if [ -n "${BANANA_SMOKE_SCRIPT:-}" ]; then
        export WAYLAND_DISPLAY="$WD" GDK_BACKEND=wayland
        . "$BANANA_SMOKE_SCRIPT"
    fi
    sleep '"$SECS"'
    echo "at the end:    $(state)"
    kill $pid; wait $pid 2>/dev/null
' 2>>"$TMP/dbus.log"
echo "--- log lines from the extension and JS errors ---"
grep -E "Banana|JS ERROR|JS WARNING|Error|Exception|$UUID|Gjs-CRITICAL|Stack trace|^#[0-9]" "$TMP/shell.log" | grep -vE "libinput|Could not|xwayland|Xwayland" | head -150
