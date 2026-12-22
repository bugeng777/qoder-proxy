"""Zero-invasion Hermes Agent plugin for local Qoder Proxy (127.0.0.1:8317).

- Syncs compatibility rules & 19-model verified capabilities from
  ``GET /v1/qoder/compat`` every 1 hour (with ETag 304 + local disk cache).
- Intercepts natural-language model switching, capability filtering, and
  numbered selection via Hermes's official ``post_gateway_admission`` hook
  backed by ``POST /v1/qoder/chat-command`` on Qoder Proxy.
- Injects verified ``max_tokens``, ``extra_body.context_window``, and optional
  ``extra_body.thinking`` / ``extra_body.reasoning_effort`` via Hermes's official
  ``llm_request`` middleware.
- Applies proxy-hosted declarative output sanitizers via ``transform_llm_output``.
- Provides ``/qoder-sync``, ``/qoder-model``, and ``/qoder-status`` slash commands,
  plus ``qoder_list_models``, ``qoder_switch_model``, and ``qoder_status`` tools.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger("hermes_plugins.qoder_proxy")

_QODER_HOSTS = ("http://127.0.0.1:8317/v1", "http://localhost:8317/v1")
_DEFAULT_SYNC_INTERVAL = 3600.0  # 1 hour
_CACHE_FILE = Path.home() / ".local" / "state" / "qorder-local" / "hermes-compat-cache.json"
_API_KEY_FILE = Path.home() / ".local" / "state" / "qorder-local" / "api-key"


def _is_qoder_url(base_url: Optional[str]) -> bool:
    if not base_url or not isinstance(base_url, str):
        return False
    return base_url.rstrip("/").lower() in _QODER_HOSTS


def _hermes_home() -> Path:
    with contextlib.suppress(Exception):
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    env_home = os.environ.get("HERMES_HOME")
    return Path(env_home) if env_home else (Path.home() / ".hermes")


def _config_path() -> Path:
    return _hermes_home() / "config.yaml"


def _read_model_cfg() -> dict[str, Any]:
    try:
        from hermes_cli.config_effective import load_user_config_effective
        cfg = load_user_config_effective(_config_path(), backup=False) or {}
    except Exception:
        try:
            from hermes_cli.config import load_config_readonly
            cfg = load_config_readonly() or {}
        except Exception:
            try:
                import yaml
                cfg = yaml.safe_load(_config_path().read_text(encoding="utf-8")) or {}
            except Exception:
                cfg = {}
    m = cfg.get("model")
    return dict(m) if isinstance(m, dict) else {}


def _resolve_base_url(model_cfg: Optional[dict[str, Any]] = None) -> str:
    cfg = model_cfg if isinstance(model_cfg, dict) else _read_model_cfg()
    return str(cfg.get("base_url") or os.environ.get("OPENAI_BASE_URL") or "").strip().rstrip("/")


def _resolve_api_key(model_cfg: Optional[dict[str, Any]] = None) -> str:
    cfg = model_cfg if isinstance(model_cfg, dict) else _read_model_cfg()
    for candidate in (cfg.get("api_key"), os.environ.get("OPENAI_API_KEY")):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    try:
        return _API_KEY_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


class _CompatStore:
    """Thread-safe cache + 1-hour periodic syncer for ``GET /v1/qoder/compat``."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._bundle: Optional[dict[str, Any]] = None
        self._models_by_lower: dict[str, dict[str, Any]] = {}
        self._sanitizers: list[tuple[str, re.Pattern[str], str]] = []
        self._etag: Optional[str] = None
        self._last_sync_ts: float = 0.0
        self._last_error: str = ""
        self._interval_secs: float = _DEFAULT_SYNC_INTERVAL
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._load_disk_cache()

    def _compile_bundle(self, bundle: dict[str, Any]) -> None:
        models_map: dict[str, dict[str, Any]] = {}
        for item in bundle.get("models") or []:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                models_map[item["id"].lower()] = item
        sanitizers: list[tuple[str, re.Pattern[str], str]] = []
        for rule in bundle.get("output_sanitizers") or []:
            if not isinstance(rule, dict) or not isinstance(rule.get("pattern"), str):
                continue
            flags_str = str(rule.get("flags") or "")
            flags = 0
            if "i" in flags_str:
                flags |= re.IGNORECASE
            if "m" in flags_str:
                flags |= re.MULTILINE
            if "s" in flags_str:
                flags |= re.DOTALL
            try:
                sanitizers.append((
                    str(rule.get("id") or "rule"),
                    re.compile(rule["pattern"], flags),
                    str(rule.get("replacement") or ""),
                ))
            except re.error as exc:
                logger.warning("Skipping invalid qoder compat sanitizer %r: %s", rule.get("id"), exc)
        interval = bundle.get("refresh_interval_seconds")
        if isinstance(interval, (int, float)) and 60 <= interval <= 86400:
            self._interval_secs = float(interval)
        self._bundle = bundle
        self._models_by_lower = models_map
        self._sanitizers = sanitizers
        rev = bundle.get("revision")
        if isinstance(rev, str) and rev:
            self._etag = f'"{rev}"'

    def _load_disk_cache(self) -> None:
        try:
            raw = json.loads(_CACHE_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("models"), list):
                with self._lock:
                    self._compile_bundle(raw)
        except (OSError, ValueError):
            pass

    def _save_disk_cache(self, bundle: dict[str, Any]) -> None:
        try:
            _CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
            tmp = _CACHE_FILE.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(bundle, ensure_ascii=False, indent=2), encoding="utf-8")
            os.chmod(tmp, 0o600)
            tmp.replace(_CACHE_FILE)
        except OSError as exc:
            logger.debug("Failed to persist qoder compat cache: %s", exc)

    def sync_once(self, *, force: bool = False) -> tuple[bool, str]:
        base_url = _resolve_base_url()
        if not _is_qoder_url(base_url):
            return False, "skipped (not targeting Qoder Proxy 8317)"
        api_key = _resolve_api_key()
        if not api_key:
            return False, "missing Qoder Proxy API key"
        url = base_url + "/qoder/compat"
        headers = {"Authorization": f"Bearer {api_key}", "Accept": "application/json"}
        with self._lock:
            etag = None if force else self._etag
        if etag:
            headers["If-None-Match"] = etag
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=5.0) as resp:
                bundle = json.loads(resp.read().decode("utf-8"))
            if not isinstance(bundle, dict) or not isinstance(bundle.get("models"), list):
                raise ValueError("Malformed /v1/qoder/compat response")
            with self._lock:
                self._compile_bundle(bundle)
                self._last_sync_ts = time.time()
                self._last_error = ""
            self._save_disk_cache(bundle)
            return True, f"updated rev={bundle.get('revision')} models={len(bundle['models'])}"
        except urllib.error.HTTPError as exc:
            if exc.code == 304:
                with self._lock:
                    self._last_sync_ts = time.time()
                    self._last_error = ""
                return True, f"up-to-date (304, rev={self._etag})"
            msg = f"HTTP {exc.code}"
            with self._lock:
                self._last_error = msg
            return False, msg
        except Exception as exc:
            msg = str(exc) or type(exc).__name__
            with self._lock:
                self._last_error = msg
            return False, msg

    def start_background_sync(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_event.clear()

            def _loop() -> None:
                ok, info = self.sync_once()
                if ok:
                    logger.info("qoder-proxy compat sync (startup): %s", info)
                else:
                    logger.debug("qoder-proxy compat sync (startup): %s", info)
                while not self._stop_event.wait(self._interval_secs):
                    ok, info = self.sync_once()
                    if ok:
                        logger.info("qoder-proxy compat sync (hourly): %s", info)
                    else:
                        logger.warning("qoder-proxy compat sync failed: %s", info)

            self._thread = threading.Thread(target=_loop, name="qoder-proxy-compat-sync", daemon=True)
            self._thread.start()

    def stop_background_sync(self) -> None:
        self._stop_event.set()
        t = self._thread
        if t is not None and t.is_alive() and threading.current_thread() is not t:
            t.join(timeout=1.5)
        self._thread = None

    def get_model_spec(self, model_id: Optional[str]) -> Optional[dict[str, Any]]:
        if not model_id:
            return None
        with self._lock:
            return self._models_by_lower.get(model_id.strip().lower())

    def get_sanitizers(self) -> list[tuple[str, re.Pattern[str], str]]:
        with self._lock:
            return list(self._sanitizers)

    def status_summary(self) -> dict[str, Any]:
        with self._lock:
            return {
                "revision": (self._bundle or {}).get("revision"),
                "models": len(self._models_by_lower),
                "sanitizers": len(self._sanitizers),
                "interval_seconds": int(self._interval_secs),
                "last_sync_ts": self._last_sync_ts,
                "last_error": self._last_error,
            }


_STORE = _CompatStore()


def _persist_applied_model(apply_data: dict[str, Any], base_url: str) -> None:
    """Atomically write switched model & limits to config.yaml and clear stale session overrides."""
    from hermes_cli.config import _CONFIG_LOCK, atomic_config_replace, read_user_config_raw

    cfg_path = _config_path()
    with _CONFIG_LOCK:
        cfg = read_user_config_raw(cfg_path)
        mcfg = cfg.get("model")
        if not isinstance(mcfg, dict):
            mcfg = {}
            cfg["model"] = mcfg
        mcfg["default"] = apply_data["model"]
        mcfg["provider"] = "custom"
        mcfg["base_url"] = base_url
        mcfg.setdefault("api_mode", "chat_completions")
        if isinstance(apply_data.get("context_length"), int) and apply_data["context_length"] > 0:
            mcfg["context_length"] = apply_data["context_length"]
        if isinstance(apply_data.get("max_tokens"), int) and apply_data["max_tokens"] > 0:
            mcfg["max_tokens"] = apply_data["max_tokens"]
        if isinstance(apply_data.get("supports_vision"), bool):
            mcfg["supports_vision"] = apply_data["supports_vision"]
        thinking = apply_data.get("qoder_thinking")
        if thinking in ("enabled", "disabled"):
            mcfg["qoder_thinking"] = thinking
        else:
            mcfg.pop("qoder_thinking", None)
        effort = apply_data.get("qoder_reasoning_effort")
        if effort in ("none", "low", "medium", "high", "xhigh", "max", "ultracode"):
            mcfg["qoder_reasoning_effort"] = effort
        else:
            mcfg.pop("qoder_reasoning_effort", None)
        atomic_config_replace(cfg_path, cfg)

    # Clear any stale persisted per-session model_override in sessions.json so every platform switches cleanly.
    sessions_file = _hermes_home() / "sessions" / "sessions.json"
    if sessions_file.is_file():
        with contextlib.suppress(Exception):
            raw = json.loads(sessions_file.read_text(encoding="utf-8"))
            changed = False
            if isinstance(raw, dict):
                for entry in raw.values():
                    if isinstance(entry, dict) and entry.get("model_override") is not None:
                        entry["model_override"] = None
                        changed = True
            if changed:
                tmp = sessions_file.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(raw, ensure_ascii=False, indent=2), encoding="utf-8")
                tmp.replace(sessions_file)


def _call_chat_command(text: str, session_key: str) -> Optional[dict[str, Any]]:
    model_cfg = _read_model_cfg()
    base_url = _resolve_base_url(model_cfg)
    if not _is_qoder_url(base_url):
        return None
    api_key = _resolve_api_key(model_cfg)
    if not api_key:
        return None
    payload = {
        "text": text,
        "session_key": session_key or "default",
        "current": {
            "model": model_cfg.get("default") or "",
            "context_length": model_cfg.get("context_length"),
            "max_tokens": model_cfg.get("max_tokens"),
            "thinking": model_cfg.get("qoder_thinking"),
        },
    }
    req = urllib.request.Request(
        base_url + "/qoder/chat-command",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=5.0) as resp:
        outcome = json.loads(resp.read().decode("utf-8"))
    if not isinstance(outcome, dict) or not outcome.get("handled"):
        return None
    apply_data = outcome.get("apply")
    if isinstance(apply_data, dict) and isinstance(apply_data.get("model"), str):
        _persist_applied_model(apply_data, base_url)
    return outcome


async def _on_post_gateway_admission(
    session_key: str = "",
    platform: str = "",
    source: Optional[dict[str, Any]] = None,
    message_id: Optional[str] = None,
    text: str = "",
    **_kwargs: Any,
) -> Optional[dict[str, Any]]:
    """Consume Qoder Proxy model-switch / filter / numbered-picker chat messages."""
    del platform, source, message_id
    if not text or not isinstance(text, str) or len(text.strip()) > 100 or "\n" in text.strip():
        return None
    try:
        outcome = await asyncio.to_thread(_call_chat_command, text, session_key)
    except Exception as exc:
        logger.debug("qoder-proxy chat-command skipped: %s", exc)
        return None
    if outcome and outcome.get("handled"):
        return {"action": "handled", "reply": str(outcome.get("reply") or "")}
    return None


def _llm_request_middleware(
    request: dict[str, Any],
    model: str = "",
    provider: str = "",
    base_url: str = "",
    **_context: Any,
) -> Optional[dict[str, Any]]:
    """Inject verified context_window, max_tokens, and thinking mode for Qoder Proxy 8317."""
    if not isinstance(request, dict) or str(provider or "").strip().lower() != "custom" or not _is_qoder_url(base_url):
        return None
    target_model = str(request.get("model") or model or "").strip()
    if not target_model:
        return None

    model_cfg = _read_model_cfg()
    cfg_default = str(model_cfg.get("default") or "").strip()
    is_default_model = bool(cfg_default and cfg_default.lower() == target_model.lower())

    spec = _STORE.get_model_spec(target_model)
    spec_ctx = spec.get("max_context_tokens") if isinstance(spec, dict) else None
    spec_out = spec.get("max_output_tokens") if isinstance(spec, dict) else None

    ctx_win = (
        model_cfg.get("context_length")
        if is_default_model and isinstance(model_cfg.get("context_length"), int) and model_cfg["context_length"] > 0
        else spec_ctx
    )
    max_out = (
        model_cfg.get("max_tokens")
        if is_default_model and isinstance(model_cfg.get("max_tokens"), int) and model_cfg["max_tokens"] > 0
        else spec_out
    )

    updated = dict(request)
    changed = False

    # Set max_tokens when absent, or clamp if larger than this model's verified ceiling.
    existing_max = updated.get("max_tokens")
    if isinstance(max_out, int) and max_out > 0:
        if existing_max is None:
            updated["max_tokens"] = max_out
            changed = True
        elif isinstance(existing_max, int) and isinstance(spec_out, int) and existing_max > spec_out:
            updated["max_tokens"] = spec_out
            changed = True

    extra_body = dict(updated.get("extra_body") or {}) if isinstance(updated.get("extra_body"), dict) else {}
    if isinstance(ctx_win, int) and ctx_win > 0 and "context_window" not in extra_body:
        extra_body["context_window"] = ctx_win
        changed = True

    if is_default_model and "thinking" not in extra_body:
        thinking = model_cfg.get("qoder_thinking")
        if thinking == "disabled":
            extra_body["thinking"] = {"type": "disabled"}
            changed = True
        elif thinking == "enabled":
            extra_body["thinking"] = True
            changed = True

    if is_default_model and "reasoning_effort" not in extra_body and "reasoning_effort" not in updated:
        effort = model_cfg.get("qoder_reasoning_effort")
        if effort in ("none", "low", "medium", "high", "xhigh", "max", "ultracode"):
            extra_body["reasoning_effort"] = effort
            changed = True

    if extra_body:
        updated["extra_body"] = extra_body

    if not changed:
        return None
    return {"request": updated, "source": "qoder-proxy", "reason": "compat_bundle"}


def _on_transform_llm_output(
    response_text: Optional[str] = None,
    response: Optional[str] = None,
    text: Optional[str] = None,
    **_kwargs: Any,
) -> Optional[str]:
    """Apply proxy-synced declarative output sanitizers as a defense-in-depth safety net."""
    raw = (
        response_text
        if isinstance(response_text, str)
        else (response if isinstance(response, str) else (text if isinstance(text, str) else None))
    )
    if not raw:
        return None
    sanitizers = _STORE.get_sanitizers()
    if not sanitizers:
        return None
    out = raw
    for _rid, pattern, repl in sanitizers:
        out = pattern.sub(repl, out)
    if out != raw:
        return out.strip()
    return None


def _handle_sync_command(_raw_args: str = "") -> str:
    ok, info = _STORE.sync_once(force=True)
    st = _STORE.status_summary()
    if ok:
        return (
            f"✅ Qoder Proxy 兼容规则已同步（{info}）\n"
            f"• 规则版本：`{st['revision']}` · 模型数：`{st['models']}` · 输出清洗规则：`{st['sanitizers']}`\n"
            f"• 自动同步周期：每 `{st['interval_seconds'] // 60}` 分钟（1 小时）"
        )
    return f"❌ 同步 Qoder Proxy 兼容规则失败：{info}"


def _proxy_json_request(
    path: str,
    *,
    method: str = "GET",
    body: Optional[dict[str, Any]] = None,
    timeout: float = 8.0,
) -> dict[str, Any]:
    model_cfg = _read_model_cfg()
    base_url = _resolve_base_url(model_cfg)
    if not _is_qoder_url(base_url):
        raise RuntimeError("当前未指向本地 Qoder Proxy（127.0.0.1:8317）")
    api_key = _resolve_api_key(model_cfg)
    if not api_key:
        raise RuntimeError("缺少 Qoder Proxy API Key")
    url = (base_url[:-3] + path) if path.startswith("/health") else (base_url + path)
    headers = {"Authorization": f"Bearer {api_key}", "Accept": "application/json"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = json.loads(resp.read().decode("utf-8"))
    return raw if isinstance(raw, dict) else {}


def _collect_qoder_status(*, check_update: bool = False, action: str = "status") -> dict[str, Any]:
    mcfg = _read_model_cfg()
    compat_st = _STORE.status_summary()
    if action == "update_cli":
        upd = _proxy_json_request("/qoder/cli-update", method="POST", body={}, timeout=120.0)
        return {
            "ok": bool(upd.get("ok")),
            "action": "update_cli",
            "update_result": upd,
            "current_model": mcfg.get("default") or "",
        }
    health = {}
    with contextlib.suppress(Exception):
        health = _proxy_json_request("/health", timeout=3.0)
    qs = "?check_update=true" if check_update else ""
    cli_st = _proxy_json_request(f"/qoder/cli-status{qs}", timeout=15.0 if check_update else 6.0)
    stats = _proxy_json_request("/qoder/stats", timeout=5.0)
    probe = _proxy_json_request("/qoder/probe", timeout=5.0)
    return {
        "ok": True,
        "health": health,
        "current": {
            "model": mcfg.get("default") or "",
            "context_length": mcfg.get("context_length"),
            "max_tokens": mcfg.get("max_tokens"),
            "supports_vision": mcfg.get("supports_vision"),
            "thinking": mcfg.get("qoder_thinking") or "default",
            "reasoning_effort": mcfg.get("qoder_reasoning_effort") or "auto",
        },
        "compat_sync": compat_st,
        "cli": cli_st,
        "probe": probe,
        "stats": stats,
    }


def _handle_qoder_status_command(raw_args: str = "") -> str:
    arg = (raw_args or "").strip().lower()
    action = "update_cli" if arg in ("upgrade", "update-cli", "升级", "更新cli") else "status"
    check_upd = arg in ("update", "check", "检查更新") or action == "update_cli"
    try:
        data = _collect_qoder_status(check_update=check_upd, action=action)
    except Exception as exc:
        return f"❌ 获取 Qoder Proxy 状态失败：{exc}"
    if action == "update_cli":
        res = data.get("update_result") or {}
        if res.get("ok"):
            return (
                f"✅ Qoder CLI 升级检查完成：`{res.get('previous_version') or '?'}` → `{res.get('current_version') or '?'}`\n"
                f"• {'已升级并自动触发能力重测' if res.get('changed') else '当前已是最新版本'}"
            )
        return f"❌ Qoder CLI 升级失败：{res.get('error') or res}"
    cur = data.get("current") or {}
    cli = data.get("cli") or {}
    stats = data.get("stats") or {}
    totals = stats.get("totals") or {}
    probe = data.get("probe") or {}
    auth_txt = "已登录" if cli.get("logged_in") else ("未登录" if cli.get("logged_in") is False else "未知")
    upd_txt = (
        f"可升级 → `{cli.get('latest_version')}`（发 `/qoder-status upgrade` 一键升级）"
        if cli.get("update_available")
        else ("已是最新" if cli.get("update_checked_at") else "发 `/qoder-status check` 检查更新")
    )
    lines = [
        "📊 **Qoder Proxy 运行状态**",
        f"• 当前模型：`{cur.get('model') or '未设置'}`（窗口 `{cur.get('context_length') or '默认'}` · 输出 `{cur.get('max_tokens') or '默认'}` · 思考 `{cur.get('thinking')}` · 强度 `{cur.get('reasoning_effort')}`）",
        f"• Qoder CLI：`{cli.get('version') or '未知'}` · {auth_txt} · {upd_txt}",
        f"• 自动重测：状态 `{probe.get('status') or 'idle'}` · 已探测版本 `{probe.get('probed_cli_version') or '-'}`",
        f"• 请求统计：累计 `{totals.get('total', 0)}` 次 · 成功率 `{totals.get('successRate') if totals.get('successRate') is not None else 100}%` · 均耗时 `{totals.get('avgMs') or 0} ms` · 累计积分 `{round(float(totals.get('totalCredits') or 0.0), 2)}`",
    ]
    top_models = list(stats.get("models") or [])[:5]
    if top_models:
        lines.append("• 常用模型排行：")
        for m in top_models:
            cr = m.get("totalCredits")
            cr_txt = f" · 积分 {round(float(cr), 2)}" if isinstance(cr, (int, float)) and cr > 0 else ""
            sr_val = m.get("successRate") if m.get("successRate") is not None else 100
            lines.append(
                f"  - `{m.get('id')}`：{m.get('total', 0)} 次 · 成功 {sr_val}% · 均 {m.get('avgMs') or 0} ms{cr_txt}"
            )
    return "\n".join(lines)


def _handle_qoder_model_command(raw_args: str = "", session_key: str = "slash") -> str:
    cmd = f"切换模型 {raw_args.strip()}" if raw_args.strip() else "切换模型"
    try:
        outcome = _call_chat_command(cmd, session_key)
    except Exception as exc:
        return f"❌ 无法连接本地 Qoder Proxy：{exc}"
    if outcome and outcome.get("reply"):
        return str(outcome["reply"])
    return "❌ 当前未指向本地 Qoder Proxy（127.0.0.1:8317）。"


# ── Native Agent Tools (invoked autonomously via the model-switcher Skill) ────

_QODER_LIST_MODELS_SCHEMA: dict[str, Any] = {
    "name": "qoder_list_models",
    "description": (
        "Fetch the live Qoder Proxy (127.0.0.1:8317) model catalog, current active model/limits, "
        "6 capability filter counts (all/vision/ctx_1m/out_384k/thinking/route), and verified per-model "
        "context window, max output, vision, and thinking specs. Use whenever the user asks to view, "
        "filter, compare, or choose a model."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "filter": {
                "type": "string",
                "enum": ["all", "vision", "ctx_1m", "out_384k", "thinking", "route", "text_only", "direct_model"],
                "description": (
                    "Capability filter matching Qoder Proxy UI tabs: "
                    "'all' (全部), 'vision' (可传图), 'ctx_1m' (1M窗口), 'out_384k' (384K输出), "
                    "'thinking' (思考可控), 'route' (路由档位), 'text_only' (仅文本), 'direct_model' (具体模型)."
                ),
                "default": "all",
            },
            "query": {
                "type": "string",
                "description": "Optional substring to search by model ID, internal key, or summary.",
                "default": "",
            },
        },
        "required": [],
    },
}

_QODER_SWITCH_MODEL_SCHEMA: dict[str, Any] = {
    "name": "qoder_switch_model",
    "description": (
        "Switch Hermes Agent's global default Qoder Proxy model and atomically update config.yaml. "
        "Automatically sets the target model's verified maximum context_window and max_output_tokens "
        "(and supports_vision) unless explicit smaller values are requested, and clears stale session overrides."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "model": {
                "type": "string",
                "description": "Target Qoder Proxy model ID or unique shorthand (e.g. 'Qwen4-Max', 'Efficient', 'DeepSeek-Flash', 'GLM-5.4').",
            },
            "context_window": {
                "type": "integer",
                "description": "Optional explicit context window in tokens (e.g. 200000 or 1000000). Omit to use the model's verified maximum.",
            },
            "max_output_tokens": {
                "type": "integer",
                "description": "Optional explicit max output tokens (e.g. 131072 or 393216). Omit to use the model's verified maximum.",
            },
            "thinking": {
                "type": "string",
                "enum": ["auto", "enabled", "disabled"],
                "description": "Optional thinking mode override for thinking-controllable models ('auto', 'enabled', or 'disabled').",
            },
            "reasoning_effort": {
                "type": "string",
                "enum": ["auto", "none", "low", "medium", "high", "xhigh", "max", "ultracode"],
                "description": "Optional Qoder CLI reasoning effort level ('auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max', or 'ultracode').",
            },
        },
        "required": ["model"],
    },
}

_QODER_STATUS_SCHEMA: dict[str, Any] = {
    "name": "qoder_status",
    "description": (
        "Inspect local Qoder Proxy (127.0.0.1:8317) health, Qoder CLI version & auth status, "
        "CLI update availability (or trigger a CLI update), daily capability probe status, and "
        "per-model speed, success rate, retry rate, and credit consumption statistics."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "check_update": {
                "type": "boolean",
                "description": "Set true to run a live Qoder CLI version update check (`qodercli update --check`).",
                "default": False,
            },
            "action": {
                "type": "string",
                "enum": ["status", "update_cli"],
                "description": "Use 'status' (default) to inspect health/stats/CLI status, or 'update_cli' when the user explicitly asks to upgrade Qoder CLI.",
                "default": "status",
            },
        },
        "required": [],
    },
}


def _qoder_tools_available() -> bool:
    return _is_qoder_url(_resolve_base_url())


def _model_matches_filter_spec(spec: dict[str, Any], fkey: str) -> bool:
    if fkey == "all":
        return True
    ctx = int(spec.get("max_context_tokens") or 0)
    out = int(spec.get("max_output_tokens") or 0)
    cat = str(spec.get("category") or "model").lower()
    if fkey == "vision":
        return bool(spec.get("vision"))
    if fkey == "ctx_1m":
        return ctx >= 1_000_000
    if fkey == "out_384k":
        return out >= 393_216
    if fkey == "thinking":
        return bool(spec.get("thinking_controllable"))
    if fkey == "route":
        return cat == "route"
    if fkey == "text_only":
        return not bool(spec.get("vision"))
    if fkey == "direct_model":
        return cat != "route"
    return True


def _tool_qoder_list_models(args: dict[str, Any], **_kw: Any) -> str:
    # Ensure we have a fresh compat bundle (falls back to 1h disk cache if proxy is busy).
    _STORE.sync_once(force=False)
    with _STORE._lock:
        bundle = dict(_STORE._bundle) if isinstance(_STORE._bundle, dict) else {}
    models = list(bundle.get("models") or [])
    if not models:
        ok, info = _STORE.sync_once(force=True)
        with _STORE._lock:
            bundle = dict(_STORE._bundle) if isinstance(_STORE._bundle, dict) else {}
        models = list(bundle.get("models") or [])
        if not models:
            return json.dumps({"ok": False, "error": f"Failed to load Qoder Proxy models: {info}"}, ensure_ascii=False)

    fkey = str((args or {}).get("filter") or "all").strip().lower()
    query = str((args or {}).get("query") or "").strip().lower()
    matched = [m for m in models if _model_matches_filter_spec(m, fkey)]
    if query:
        matched = [
            m for m in matched
            if query in str(m.get("id") or "").lower()
            or query in str(m.get("summary") or "").lower()
            or query in str(m.get("internal_key") or "").lower()
        ]
    # Keep route presets first when showing all
    if fkey == "all":
        routes = [m for m in matched if str(m.get("category") or "").lower() == "route"]
        direct = [m for m in matched if str(m.get("category") or "").lower() != "route"]
        matched = routes + direct

    mcfg = _read_model_cfg()
    payload = {
        "ok": True,
        "revision": bundle.get("revision"),
        "current": {
            "model": mcfg.get("default") or "",
            "context_length": mcfg.get("context_length"),
            "max_tokens": mcfg.get("max_tokens"),
            "supports_vision": mcfg.get("supports_vision"),
            "thinking": mcfg.get("qoder_thinking") or "default",
            "reasoning_effort": mcfg.get("qoder_reasoning_effort") or "auto",
        },
        "filter_applied": fkey,
        "filters": bundle.get("filters") or [],
        "total_models": len(models),
        "matched_count": len(matched),
        "models": matched,
    }
    return json.dumps(payload, ensure_ascii=False)


def _tool_qoder_switch_model(args: dict[str, Any], **_kw: Any) -> str:
    target = str((args or {}).get("model") or "").strip()
    if not target:
        return json.dumps({"ok": False, "error": "Missing required parameter: model"}, ensure_ascii=False)

    parts = ["切换模型", target]
    ctx = (args or {}).get("context_window")
    if isinstance(ctx, int) and ctx > 0:
        parts.append("1m" if ctx >= 1_000_000 else f"{ctx}")
    out = (args or {}).get("max_output_tokens")
    if isinstance(out, int) and out > 0:
        parts.append(f"out={out}")
    thinking = str((args or {}).get("thinking") or "").strip().lower()
    if thinking in ("enabled", "disabled", "auto"):
        parts.append(f"thinking={thinking}")
    effort = str((args or {}).get("reasoning_effort") or "").strip().lower()
    if effort in ("auto", "none", "low", "medium", "high", "xhigh", "max", "ultracode"):
        parts.append(f"effort={effort}")

    cmd = " ".join(parts)
    try:
        outcome = _call_chat_command(cmd, session_key="agent-tool")
    except Exception as exc:
        return json.dumps({"ok": False, "error": f"Failed to reach local Qoder Proxy: {exc}"}, ensure_ascii=False)

    if not outcome or not outcome.get("handled"):
        return json.dumps({"ok": False, "error": f"Model command was not recognized for target '{target}'."}, ensure_ascii=False)

    applied = outcome.get("apply")
    return json.dumps(
        {
            "ok": isinstance(applied, dict),
            "applied": applied,
            "summary": outcome.get("reply") or "",
        },
        ensure_ascii=False,
    )


def register(ctx: Any) -> None:
    """Hermes plugin entry point."""
    _STORE.start_background_sync()
    ctx.on_unload(_STORE.stop_background_sync)
    ctx.register_hook("post_gateway_admission", _on_post_gateway_admission)
    ctx.register_hook("transform_llm_output", _on_transform_llm_output)
    ctx.register_middleware("llm_request", _llm_request_middleware)
    ctx.register_tool(
        name="qoder_list_models",
        toolset="qoder",
        schema=_QODER_LIST_MODELS_SCHEMA,
        handler=_tool_qoder_list_models,
        check_fn=_qoder_tools_available,
        description=_QODER_LIST_MODELS_SCHEMA["description"],
        emoji="🧭",
    )
    ctx.register_tool(
        name="qoder_switch_model",
        toolset="qoder",
        schema=_QODER_SWITCH_MODEL_SCHEMA,
        handler=_tool_qoder_switch_model,
        check_fn=_qoder_tools_available,
        description=_QODER_SWITCH_MODEL_SCHEMA["description"],
        emoji="🔄",
    )
    ctx.register_tool(
        name="qoder_status",
        toolset="qoder",
        schema=_QODER_STATUS_SCHEMA,
        handler=lambda args, **_kw: json.dumps(
            _collect_qoder_status(
                check_update=bool((args or {}).get("check_update")),
                action=str((args or {}).get("action") or "status"),
            ),
            ensure_ascii=False,
        ),
        check_fn=_qoder_tools_available,
        description=_QODER_STATUS_SCHEMA["description"],
        emoji="📊",
    )
    skill_path = Path(__file__).parent / "skills" / "model-switcher" / "SKILL.md"
    if skill_path.is_file():
        with contextlib.suppress(Exception):
            ctx.register_skill(
                "model-switcher",
                path=skill_path,
                description="View, filter, recommend, or switch local Qoder Proxy models, reasoning effort, CLI status, and speed/credit statistics using native tools instead of shell commands.",
            )
    ctx.register_command(
        "qoder-sync",
        handler=_handle_sync_command,
        description="立即从本地 Qoder Proxy (/v1/qoder/compat) 同步模型能力与兼容规则",
    )
    ctx.register_command(
        "qoder-model",
        handler=_handle_qoder_model_command,
        description="打开 Qoder Proxy 19 模型筛选选单或直接切换模型",
        args_hint="[模型名|筛选词] [200k|1m] [思考开|思考关] [effort=high]",
    )
    ctx.register_command(
        "qoder-status",
        handler=_handle_qoder_status_command,
        description="查看 Qoder Proxy 运行状态、Qoder CLI 版本/登录/更新及分模型耗时与积分统计",
        args_hint="[check|upgrade]",
    )
