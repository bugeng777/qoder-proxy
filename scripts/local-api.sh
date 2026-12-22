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
    daemon_bin="$state/qorder-proxyd"
    cargo_bin="$(command -v cargo || true)"
    if [ -z "$cargo_bin" ] && [ -x "$HOME/.cargo/bin/cargo" ]; then
      cargo_bin="$HOME/.cargo/bin/cargo"
    fi
    if [ "${QODER_BACKEND_ENGINE:-rust}" != "node" ] && [ -f "$root/rust/Cargo.toml" ]; then
      needs_rust_build=0
      if [ ! -x "$daemon_bin" ] || [ "$root/rust/Cargo.toml" -nt "$daemon_bin" ]; then
        needs_rust_build=1
      else
        for rs in "$root"/rust/src/*.rs; do
          if [ "$rs" -nt "$daemon_bin" ]; then
            needs_rust_build=1
            break
          fi
        done
      fi
      if [ "$needs_rust_build" = "1" ] && [ -n "$cargo_bin" ]; then
        (
          cd "$root/rust"
          PATH="$(dirname "$cargo_bin"):$PATH" "$cargo_bin" build --release --offline 2>/dev/null \
            || PATH="$(dirname "$cargo_bin"):$PATH" "$cargo_bin" build --release
        )
        cp -f "$root/rust/target/release/qorder-proxyd" "$daemon_bin.tmp.$$"
        chmod 700 "$daemon_bin.tmp.$$"
        codesign --force --sign - "$daemon_bin.tmp.$$" 2>/dev/null || true
        mv -f "$daemon_bin.tmp.$$" "$daemon_bin"
      fi
    fi
    if [ "${QODER_BACKEND_ENGINE:-rust}" != "node" ] && [ -x "$daemon_bin" ]; then
      launchctl submit -l "$label" -o "$state/server.log" -e "$state/error.log" -- /bin/bash -c 'cd "$1" && exec "$2" --repo-root "$3" --state-dir "$4"' local "$state/work" "$daemon_bin" "$root" "$state"
    else
      launchctl submit -l "$label" -o "$state/server.log" -e "$state/error.log" -- /bin/bash -c 'cd "$1" && exec "$2" "$3"' local "$state/work" "$(command -v node)" "$root/clean/local.js"
    fi
    ;;
  stop) launchctl remove "$label" ;;
  status) curl -fsS http://127.0.0.1:8317/health ;;
  copy-key) tr -d '\n' < "$state/api-key" | pbcopy ;;
  setup-hermes) shift; exec "$(command -v node)" "$root/scripts/setup-hermes.js" "$@" ;;
  probe-models) shift; exec "$(command -v node)" "$root/scripts/probe-models.js" "$@" ;;
  *) echo 'start | stop | status | copy-key | setup-hermes | probe-models'; exit 1 ;;
esac
