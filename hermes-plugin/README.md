# Qoder Proxy Plugin for Hermes Agent

Zero-invasion plugin that connects Hermes Agent to local Qoder Proxy (`http://127.0.0.1:8317/v1`) without modifying any Hermes core source files, so `hermes update` / `git pull` always stays conflict-free.

## Features

- **Intent-Driven Skill + Native Tools (`qoder-proxy:model-switcher`)**: Registers a built-in Hermes Skill and three approval-free tools (`qoder_list_models`, `qoder_switch_model`, `qoder_status`) so the agent naturally understands arbitrary requests like *"给我看看支持 384K 输出且能看图的模型"*, *"切到 Qwen4-Max 并开启 high 思考强度"*, or *"看看哪个模型最快、顺便检查 Qoder CLI 更新"* without running shell commands.
- **Hourly Compatibility Sync (`GET /v1/qoder/compat`)**: Automatically syncs verified model capabilities, 6 filter tabs, and declarative output sanitizers every 1 hour (`ETag` / `304 Not Modified` + local cache).
- **Fast Shortcut Commands (`POST /v1/qoder/chat-command`)**: Explicit terse commands (`切换模型 Qwen4-Max`, `/qoder-model`, numbered replies) still execute instantly with zero LLM tokens.
- **Automatic Per-Model Limits (`llm_request` middleware)**: Injects each model's verified `max_tokens`, `extra_body.context_window`, optional `extra_body.thinking`, and 8-level `extra_body.reasoning_effort` (`auto..ultracode`) on every turn (Gateway, CLI, Subagents, Cron).
- **Slash Commands**: `/qoder-sync` (force immediate refresh), `/qoder-model` (open 19-model menu or switch directly), and `/qoder-status [check|upgrade]` (view health, CLI version/update, and per-model latency/credits).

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
