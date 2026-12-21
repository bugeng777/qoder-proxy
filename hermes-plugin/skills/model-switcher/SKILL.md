---
name: model-switcher
description: View, filter, recommend, or switch local Qoder Proxy (127.0.0.1:8317) models and parameters (context window, max output, thinking mode) whenever the user expresses any intent to inspect available models, compare capabilities, or switch models.
---

# Qoder Proxy Model Switcher

Use this skill whenever the user expresses **any** intent to:
- View, list, search, filter, or compare available models (e.g. "把模型列表给我", "有哪些支持看图/1M/384K/思考可控的模型", "哪个模型省额度/速度快/最强")
- Switch the active model or adjust context window / max output / thinking mode (e.g. "换个能看图且输出长的模型", "切到 Qwen4-Max", "把思考关掉", "换个省额度的模型")

## Mandatory Rules

1. **NEVER** use `terminal`, `execute_code`, or `hermes config set` to inspect `config.yaml`, query `127.0.0.1:8317`, or edit model settings.
2. Always use the dedicated plugin tools directly (zero approval prompts, instant response; if deferred behind `tool_call`, call them via `tool_call(name=..., arguments=...)`):
   - **`qoder_list_models`**: fetches the live 19-model catalog, current active config, and the 6 capability filter counts (`全部`, `可传图`, `1M窗口`, `384K输出`, `思考可控`, `路由档位`).
   - **`qoder_switch_model`**: atomically switches the global default model, sets verified maximum context window & max output by default (or validates/clamps optional overrides), syncs `supports_vision`, and clears stale session overrides.

## How to Present Models & Switch

- **Inspect / Filter / Recommend**:
  - Call `qoder_list_models(filter=..., query=...)` with the matching filter (`all`, `vision`, `ctx_1m`, `out_384k`, `thinking`, `route`, `text_only`, or `direct_model`).
  - Always show the **current model + active context/output/thinking**, the **6 capability filter dimensions**, and clearly call out models that do **not** have 1M input / 384K output / vision / controllable thinking (for example: `Efficient` is 200K/128K, `Qwen3.8-Max`/`Qwen3.8-Flash`/`MiMo-V2.6-Pro` max out at 128K output, `GLM-5.4` is text-only).
  - Present a numbered list so the user can pick easily by name or recommendation.
- **Switch Model**:
  - Call `qoder_switch_model(model=...)`.
  - Leave `context_window` and `max_output_tokens` unset unless the user explicitly asks for a smaller limit — by default the tool automatically configures that model's **verified maximum** context window and output tokens.
  - Only pass `thinking` (`"enabled"`, `"disabled"`, or `"auto"`) when the user explicitly requests changing thinking mode.
  - Report back the exact new model, applied context window & max output, vision & thinking capability, and any clamping warnings returned by the tool.
