#!/bin/bash
set -eu
umask 077
state="$HOME/.local/state/qorder-local"
label=local.qorder.openapi
root="$(cd "$(dirname "$0")/.." && pwd)"
case "${1:-start}" in
  start)
    mkdir -p "$state/work"
    panel_file="$root/macos/Preferences.swift"
    source_file="$root/macos/QorderStatus.swift"
    bundle="$state/QorderStatus.app"
    helper="$bundle/Contents/MacOS/QorderStatus"
    if [ "$panel_file" -nt "$helper" ] || [ ! -x "$helper" ] || [ "$root/macos/Info.plist" -nt "$helper" ] || [ "$source_file" -nt "$helper" ]; then
      mkdir -p "$bundle/Contents/MacOS"
      cp "$root/macos/Info.plist" "$bundle/Contents/"
      swiftc -parse-as-library -O "$source_file" "$panel_file" -o "$helper.tmp.$$"
      mv -f "$helper.tmp.$$" "$helper"
      codesign --force --sign - "$bundle"
    fi
    if [ ! -e "$state/api-key" ]; then
      (set -C; openssl rand -hex 32 > "$state/api-key")
    fi
    chmod 600 "$state/api-key"
    launchctl submit -l "$label" -o "$state/server.log" -e "$state/error.log" -- /bin/bash -c 'cd "$1" && exec "$2" "$3"' local "$state/work" "$(command -v node)" "$root/clean/local.js"
    ;;
  stop) launchctl remove "$label" ;;
  status) curl -fsS http://127.0.0.1:8317/health ;;
  copy-key) tr -d '\n' < "$state/api-key" | pbcopy ;;
  setup-hermes) shift; exec "$(command -v node)" "$root/scripts/setup-hermes.js" "$@" ;;
  probe-models) shift; exec "$(command -v node)" "$root/scripts/probe-models.js" "$@" ;;
  *) echo 'start | stop | status | copy-key | setup-hermes | probe-models'; exit 1 ;;
esac
