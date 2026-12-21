#!/bin/bash
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HERMES_HOME_DIR="${HERMES_HOME:-$HOME/.hermes}"
TARGET_DIR="$HERMES_HOME_DIR/plugins/qoder-proxy"

mkdir -p "$TARGET_DIR"
cp "$SCRIPT_DIR/plugin.yaml" "$TARGET_DIR/plugin.yaml"
cp "$SCRIPT_DIR/__init__.py" "$TARGET_DIR/__init__.py"

echo "Installed qoder-proxy plugin into: $TARGET_DIR"
echo "Make sure 'qoder-proxy' is listed under plugins.enabled in $HERMES_HOME_DIR/config.yaml, then restart Hermes Gateway."
