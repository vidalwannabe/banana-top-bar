#!/usr/bin/env bash
# Runs the menu backend tests with plain gjs on the session bus. No Shell, no
# windows. Usage: src/menus/backend/tests/run.sh [test-name ...]
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
glib-compile-resources --sourcedir="$HERE/shim" --target="$tmp/shim.gresource" \
    "$HERE/shim/shim.gresource.xml"
exec timeout 120 gjs -m "$HERE/runner.js" "$tmp/shim.gresource" "$@"
