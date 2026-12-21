# Qoder Proxy Plugin for Hermes Agent

Zero-invasion plugin that connects Hermes Agent to local Qoder Proxy (`http://127.0.0.1:8317/v1`) without modifying any Hermes core source files, so `hermes update` / `git pull` always stays conflict-free.

## Features

- **Hourly Compatibility Sync (`GET /v1/qoder/compat`)**: Automatically syncs verified model capabilities, 6 filter tabs, and declarative output sanitizers every 1 hour (`ETag` / `304 Not Modified` + local cache).
- **Interactive Chat Model Switcher (`POST /v1/qoder/chat-command`)**: Send `我要切换模型`, `切换模型 Qwen4-Max`, `384K输出`, `思考可控`, or numbered replies (`7`, `7 200k 思考关`) in any Hermes chat client (WeChat, QQ, Mobile App, Telegram, etc.).
- **Automatic Per-Model Limits (`llm_request` middleware)**: Injects each model's verified `max_tokens`, `extra_body.context_window`, and optional `extra_body.thinking` on every turn (Gateway, CLI, Subagents, Cron).
- **Slash Commands**: `/qoder-sync` (force immediate refresh) and `/qoder-model` (open 19-model menu or switch directly).

## Install Into Any Fresh Hermes Agent

### Option A — Local One-Click Injection (Offline, Auto-Configures `config.yaml` + `.env`)

From the `qoder-proxy` repo (or click **「一键接入 Hermes」** in the macOS `Q` menu bar):

```bash
./scripts/local-api.sh setup-hermes
# Or specify a custom Hermes state directory:
./scripts/local-api.sh setup-hermes --hermes-home /path/to/hermes/state
```

### Option B — Official Hermes CLI Install from GitHub

```bash
hermes plugins install bugeng777/qoder-proxy/hermes-plugin
# Later update plugin code with:
hermes plugins update qoder-proxy
```
