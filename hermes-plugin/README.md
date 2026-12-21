# Qoder Proxy Plugin for Hermes Agent

Zero-invasion plugin that connects Hermes Agent to local Qoder Proxy (`http://127.0.0.1:8317/v1`) without modifying any Hermes core source files, so `hermes update` / `git pull` always stays conflict-free.

## Features

- **Hourly Compatibility Sync (`GET /v1/qoder/compat`)**: Automatically syncs verified model capabilities, filter tabs, and declarative output sanitizers every 1 hour (`ETag` / `304 Not Modified` + local cache).
- **Interactive Chat Model Switcher (`POST /v1/qoder/chat-command`)**: Send `我要切换模型`, `切换模型 Qwen4-Max`, `384K输出`, `思考可控`, or numbered replies (`7`, `7 200k 思考关`) in any Hermes chat client (WeChat, QQ, Mobile App, Telegram, etc.).
- **Automatic Per-Model Limits (`llm_request` middleware)**: Injects each model's verified `max_tokens`, `extra_body.context_window`, and optional `extra_body.thinking` on every turn (Gateway, CLI, Subagents, Cron).
- **Slash Commands**: `/qoder-sync` (force immediate refresh) and `/qoder-model` (open 19-model menu or switch directly).

## Install

```bash
HERMES_HOME=/path/to/hermes/state ./hermes-plugin/install.sh
```

Then add `qoder-proxy` under `plugins.enabled` in `$HERMES_HOME/config.yaml` and restart Hermes Gateway.
