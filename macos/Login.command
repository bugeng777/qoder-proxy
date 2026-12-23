#!/bin/bash
set -eu
cli="$HOME/.local/bin/qodercli"
if [[ ! -x "$cli" ]]; then cli="$(dirname "$0")/../MacOS/qodercli"; fi
"$cli" login
echo '登录完成后，请在 Qoder Proxy 菜单中重启代理。'
