use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::media::accepts_images;

pub const DEFAULT_THINKING_BUDGET: i64 = 4096;
pub const REASONING_EFFORTS: &[&str] = &[
    "auto",
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultracode",
];

#[derive(Debug, Clone)]
pub struct AppError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub error_type: String,
}

impl AppError {
    pub fn new(status: u16, code: &str, message: &str, error_type: &str) -> Self {
        Self {
            status,
            code: code.to_string(),
            message: message.to_string(),
            error_type: error_type.to_string(),
        }
    }

    pub fn invalid(message: &str) -> Self {
        Self::new(400, "invalid_request", message, "invalid_request_error")
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn parse_semver(version: &str) -> Option<[u32; 3]> {
    let trimmed = version.trim().strip_prefix('v').unwrap_or(version.trim());
    let mut parts = trimmed.split(|c: char| !c.is_ascii_digit());
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts.next()?.parse::<u32>().ok()?;
    Some([major, minor, patch])
}

pub fn cli_version_at_least(version: Option<&str>, minimum: &str) -> bool {
    let Some(v) = version.and_then(parse_semver) else {
        return false;
    };
    let Some(m) = parse_semver(minimum) else {
        return false;
    };
    v >= m
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ModelCapabilities {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub internal_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vision: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_controllable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_windows: Option<Vec<i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_options: Option<Vec<i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelEntry {
    pub id: String,
    #[serde(rename = "cliModel")]
    pub cli_model: String,
    #[serde(rename = "cliVersion", skip_serializing_if = "Option::is_none")]
    pub cli_version: Option<String>,
    #[serde(rename = "probedAt", skip_serializing_if = "Option::is_none")]
    pub probed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<ModelCapabilities>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation: Option<Value>,
}

pub fn default_static_models() -> Vec<ModelEntry> {
    [
        ("qoder-cn", "auto"),
        ("auto", "auto"),
        ("qwen3.7-max", "Qwen3.7-Max"),
        ("glm-5.1", "GLM-5.1"),
        ("glm-5.2", "GLM-5.2"),
        ("kimi-k2.6", "Kimi-K2.6"),
        ("qwen3.6-plus", "Qwen3.6-Plus"),
        ("qwen3.6-flash", "Qwen3.6-Flash"),
        ("deepseek-v4-pro", "DeepSeek-V4-Pro"),
        ("deepseek-v4-flash", "DeepSeek-V4-Flash"),
    ]
    .into_iter()
    .map(|(id, cli_model)| ModelEntry {
        id: id.to_string(),
        cli_model: cli_model.to_string(),
        cli_version: None,
        probed_at: None,
        capabilities: None,
        observation: None,
    })
    .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ModelProfile {
    #[serde(default)]
    pub r#override: bool,
    #[serde(default = "default_true")]
    pub images: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(rename = "reasoningEffort", skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(rename = "thinkingBudget", skip_serializing_if = "Option::is_none")]
    pub thinking_budget: Option<i64>,
    #[serde(rename = "contextWindow", skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,
    #[serde(rename = "maxOutputTokens", skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<i64>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PreferencesConfig {
    #[serde(rename = "defaultModel")]
    pub default_model: String,
    pub concurrency: usize,
    pub timeout: u64,
    #[serde(default)]
    pub profiles: BTreeMap<String, ModelProfile>,
}

impl Default for PreferencesConfig {
    fn default() -> Self {
        Self {
            default_model: "auto".to_string(),
            concurrency: 2,
            timeout: 300,
            profiles: BTreeMap::new(),
        }
    }
}

pub fn atomic_write_json<T: Serialize>(path: &Path, data: &T) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp.{}", Uuid::new_v4()));
    let payload = format!("{}\n", serde_json::to_string_pretty(data)?);
    let write_res = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| std::io::Write::write_all(&mut f, payload.as_bytes()));
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

pub fn validate_preferences(
    raw: &PreferencesConfig,
    current_default: Option<&str>,
    models: &[ModelEntry],
) -> Result<PreferencesConfig, AppError> {
    let valid_name = |s: &str| -> bool {
        !s.is_empty()
            && s.len() <= 128
            && s != "__proto__"
            && s.chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
    };
    if !valid_name(&raw.default_model) {
        return Err(AppError::invalid("默认模型无效"));
    }
    if current_default.is_some_and(|cur| cur != raw.default_model)
        && !models.iter().any(|m| m.id == raw.default_model)
    {
        return Err(AppError::invalid("请重新选择可用模型"));
    }
    if raw.concurrency == 0 || raw.concurrency > 16 {
        return Err(AppError::invalid("并发数 需为 1 到 16 之间的整数"));
    }
    if raw.timeout == 0 || raw.timeout > 3600 {
        return Err(AppError::invalid("超时秒数 需为 1 到 3600 之间的整数"));
    }

    let mut clean_profiles = BTreeMap::new();
    for (id, p) in &raw.profiles {
        if !valid_name(id) {
            return Err(AppError::invalid("模型名无效"));
        }
        validate_token_options(
            p.thinking.as_deref(),
            p.reasoning_effort.as_deref(),
            p.thinking_budget,
            p.context_window,
            p.max_output_tokens,
        )?;
        clean_profiles.insert(id.clone(), p.clone());
    }

    Ok(PreferencesConfig {
        default_model: raw.default_model.clone(),
        concurrency: raw.concurrency,
        timeout: raw.timeout,
        profiles: clean_profiles,
    })
}

pub fn validate_token_options(
    thinking: Option<&str>,
    effort: Option<&str>,
    budget: Option<i64>,
    window: Option<i64>,
    max_out: Option<i64>,
) -> Result<(), AppError> {
    for (v, title) in [
        (budget, "思考预算"),
        (window, "上下文窗口"),
        (max_out, "最大输出"),
    ] {
        if let Some(n) = v {
            if n <= 0 || n > 2_147_483_647 {
                return Err(AppError::invalid(&format!(
                    "{title} 需为 1 到 2147483647 之间的整数"
                )));
            }
        }
    }
    if let Some(t) = thinking {
        if !matches!(t, "enabled" | "disabled" | "auto" | "adaptive") {
            return Err(AppError::invalid("无效的思考模式"));
        }
    }
    if let Some(e) = effort {
        if !REASONING_EFFORTS.contains(&e) {
            return Err(AppError::invalid("无效的思考强度"));
        }
    }
    if let Some(b) = budget {
        if thinking.is_some_and(|t| t != "enabled") {
            return Err(AppError::invalid("固定预算仅适用于开启思考"));
        }
        if let Some(m) = max_out {
            if b >= m {
                return Err(AppError::invalid("思考预算必须小于最大输出"));
            }
        }
    }
    if let (Some(w), Some(m)) = (window, max_out) {
        if m > w {
            return Err(AppError::invalid("最大输出不能超过上下文窗口"));
        }
    }
    Ok(())
}

pub fn context_options(route: &ModelEntry) -> Option<Vec<i64>> {
    if !cli_version_at_least(route.cli_version.as_deref(), "1.1.114") {
        return None;
    }
    if let Some(ref cap) = route.capabilities {
        if let Some(ref wins) = cap.context_windows {
            if !wins.is_empty() {
                return Some(wins.clone());
            }
        }
    }
    if matches!(route.id.as_str(), "DeepSeek-Flash" | "DeepSeek-V4-Pro") {
        Some(vec![200_000, 1_000_000])
    } else {
        None
    }
}

#[derive(Debug, Clone)]
pub struct OutputPolicyResult {
    pub options: Option<Vec<i64>>,
    pub maximum: Option<i64>,
    pub value: Option<i64>,
    pub expected: Option<i64>,
    pub mode: &'static str,
    pub preference: Option<String>,
}

pub fn output_policy(model: &ModelEntry, requested: Option<i64>) -> OutputPolicyResult {
    let presets = vec![16384i64, 32768];
    let extended = vec![16384i64, 32768, 65536, 131072, 262144, 393216];
    let known = cli_version_at_least(model.cli_version.as_deref(), "1.1.114");
    let fallback_key = match model.id.as_str() {
        "DeepSeek-Flash" => Some("dfmodel".to_string()),
        "DeepSeek-V4-Pro" => Some("dmodel".to_string()),
        _ => None,
    };
    let key = if known && cfg!(target_os = "macos") {
        model
            .capabilities
            .as_ref()
            .and_then(|c| {
                if c.output_options
                    .as_ref()
                    .is_some_and(|opts| opts.iter().any(|&n| n > 32768))
                {
                    c.internal_key.clone()
                } else {
                    None
                }
            })
            .or(fallback_key)
    } else {
        None
    };

    let options = if key.is_some() {
        Some(
            model
                .capabilities
                .as_ref()
                .and_then(|c| c.output_options.clone())
                .filter(|v| !v.is_empty())
                .unwrap_or(extended),
        )
    } else if known {
        Some(presets.clone())
    } else {
        None
    };

    let maximum = options.as_ref().and_then(|o| o.last().copied());
    let value = match (maximum, requested) {
        (Some(max_v), Some(req)) if req > max_v => Some(max_v),
        (_, req) => req,
    };
    let exact = value.is_some_and(|v| known && presets.contains(&v));
    let preference = if !exact && value.is_some_and(|v| v > 0) {
        key
    } else {
        None
    };
    let obs_fallback = model
        .observation
        .as_ref()
        .and_then(|o| o.get("request_max_tokens"))
        .and_then(Value::as_i64);
    let expected = if exact || preference.is_some() {
        value
    } else {
        obs_fallback
    };
    let mode = if value != requested {
        "capped"
    } else if exact {
        "preset"
    } else if preference.is_some() {
        "model_preference"
    } else if value.is_none() {
        "default"
    } else if options.is_some() {
        "unsupported"
    } else {
        "unknown"
    };

    OutputPolicyResult {
        options,
        maximum,
        value,
        expected,
        mode,
        preference,
    }
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ResolvedOptions {
    pub timeout_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(rename = "thinkingBudget", skip_serializing_if = "Option::is_none")]
    pub thinking_budget: Option<i64>,
    #[serde(rename = "reasoningEffort", skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(rename = "contextWindow", skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,
    #[serde(rename = "maxOutputTokens", skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<i64>,
}

fn first_str(vals: &[Option<&Value>]) -> Option<String> {
    for v in vals.iter().flatten() {
        if let Some(s) = v.as_str() {
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn first_i64(vals: &[Option<&Value>]) -> Option<i64> {
    for v in vals.iter().flatten() {
        if v.is_null() {
            continue;
        }
        if let Some(n) = v.as_i64() {
            return Some(n);
        }
        // Reject non-integer / negative via validation later
        if let Some(f) = v.as_f64() {
            return Some(f as i64);
        }
    }
    None
}

fn provider_opt<'a>(body: &'a Value, key: &str) -> Option<&'a Value> {
    for container in ["providerOptions", "provider_options"] {
        if let Some(c) = body.get(container) {
            for ns in ["qoder-cn-local", "qoder", "openai"] {
                if let Some(v) = c.get(ns).and_then(|n| n.get(key)) {
                    if !v.is_null() {
                        return Some(v);
                    }
                }
            }
        }
    }
    for container in ["options", "modelOptions", "model_options"] {
        if let Some(v) = body.get(container).and_then(|c| c.get(key)) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

pub fn resolve_request(
    config: &PreferencesConfig,
    route: &ModelEntry,
    body: &Value,
    claude_code: bool,
) -> Result<(ResolvedOptions, OutputPolicyResult), AppError> {
    let profile = config.profiles.get(&route.id).cloned().unwrap_or_default();

    let mut client_effort = first_str(&[
        body.get("reasoningEffort"),
        body.get("reasoning_effort"),
        body.get("reasoning").and_then(|r| r.get("effort")),
        body.get("reasoning").and_then(|r| r.get("reasoningEffort")),
        body.get("reasoning").and_then(|r| r.get("reasoning_effort")),
        provider_opt(body, "reasoningEffort"),
        provider_opt(body, "reasoning_effort"),
    ]);
    let client_window = first_i64(&[
        body.get("contextWindow"),
        body.get("context_window"),
        provider_opt(body, "contextWindow"),
        provider_opt(body, "context_window"),
        body.get("context_length"),
    ]);
    let client_max_out = first_i64(&[
        body.get("maxOutputTokens"),
        body.get("max_output_tokens"),
        body.get("max_tokens"),
        provider_opt(body, "maxOutputTokens"),
        provider_opt(body, "max_output_tokens"),
        provider_opt(body, "max_tokens"),
        body.get("max_completion_tokens"),
    ]);

    let raw_thinking = body
        .get("thinking")
        .or_else(|| body.get("enable_thinking"))
        .or_else(|| body.get("enableThinking"));
    let mut client_thinking: Option<String> = match raw_thinking {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(if *b { "enabled" } else { "disabled" }.to_string()),
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Object(o)) => o
            .get("type")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        Some(_) => None,
    };
    let client_budget = first_i64(&[
        body.get("thinking_budget"),
        body.get("thinkingBudget"),
        raw_thinking.and_then(|v| v.get("budget_tokens")),
    ]);

    if claude_code && raw_thinking.is_none() && client_budget.is_none() {
        client_thinking = Some(
            if client_effort
                .as_deref()
                .is_some_and(|e| e != "none")
            {
                "enabled"
            } else {
                "disabled"
            }
            .to_string(),
        );
        if client_effort.as_deref() == Some("xhigh")
            && !cli_version_at_least(route.cli_version.as_deref(), "1.1.114")
        {
            client_effort = Some("max".to_string());
        }
    }
    if client_effort.as_deref() == Some("none") {
        if client_thinking.is_none() {
            client_thinking = Some("disabled".to_string());
        }
        client_effort = None;
    }
    if raw_thinking.is_some_and(|v| !v.is_null())
        && client_thinking.is_none()
        && client_budget.is_none()
    {
        return Err(AppError::new(
            400,
            "invalid_thinking",
            "Invalid thinking mode.",
            "invalid_request_error",
        ));
    }

    let pick_str = |p: Option<String>, c: Option<String>| -> Option<String> {
        if profile.r#override {
            p.or(c)
        } else {
            c.or(p)
        }
    };
    let pick_i64 = |p: Option<i64>, c: Option<i64>| -> Option<i64> {
        if profile.r#override {
            p.or(c)
        } else {
            c.or(p)
        }
    };

    let pref_budget = if profile.r#override {
        profile.thinking_budget
    } else {
        client_budget
    };
    let pref_thinking = if profile.r#override {
        profile.thinking.clone()
    } else {
        client_thinking.clone()
    };

    let mut opts = ResolvedOptions {
        timeout_ms: config.timeout * 1000,
        thinking: pick_str(profile.thinking.clone(), client_thinking),
        thinking_budget: pick_i64(profile.thinking_budget, client_budget),
        reasoning_effort: pick_str(profile.reasoning_effort.clone(), client_effort),
        context_window: pick_i64(profile.context_window, client_window),
        max_output_tokens: pick_i64(profile.max_output_tokens, client_max_out),
    };

    if pref_budget.is_some() && pref_thinking.is_none() {
        opts.thinking = Some("enabled".to_string());
    }
    if opts
        .thinking
        .as_deref()
        .is_some_and(|t| t != "enabled")
    {
        opts.thinking_budget = None;
    }
    if opts.thinking.as_deref() == Some("disabled") {
        opts.reasoning_effort = None;
    }
    if opts.thinking_budget.is_some() {
        opts.thinking = Some("enabled".to_string());
    }

    let mut out_pol = output_policy(route, opts.max_output_tokens);
    if !profile.r#override
        && client_max_out.is_none()
        && opts.context_window == Some(200_000)
        && out_pol.preference.is_some()
        && out_pol.value.is_some_and(|v| v > 200_000)
    {
        let stop = out_pol
            .options
            .as_ref()
            .and_then(|o| o.iter().copied().filter(|&n| n < 200_000).last());
        out_pol = output_policy(route, stop);
        out_pol.mode = "capped";
    }
    opts.max_output_tokens = out_pol.value;
    if out_pol.preference.is_some()
        && out_pol.value.is_some_and(|v| v > 200_000)
        && opts.context_window.is_none()
    {
        opts.context_window = Some(1_000_000);
    }

    if let Some(wins) = context_options(route) {
        if let Some(cw) = opts.context_window {
            if !wins.contains(&cw) {
                let joined = wins
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(" or ");
                return Err(AppError::new(
                    400,
                    "unsupported_context_window",
                    &format!("Use context_window {joined}, or omit it."),
                    "invalid_request_error",
                ));
            }
        }
    }

    if opts.thinking.as_deref() == Some("enabled") && opts.thinking_budget.is_none() {
        let cap = opts.max_output_tokens.unwrap_or(32768) - 1;
        opts.thinking_budget = Some(DEFAULT_THINKING_BUDGET.min(cap));
    }

    validate_token_options(
        opts.thinking.as_deref(),
        opts.reasoning_effort.as_deref(),
        opts.thinking_budget,
        opts.context_window,
        opts.max_output_tokens,
    )?;

    Ok((opts, out_pol))
}

pub fn model_info(model: &ModelEntry, config: &PreferencesConfig) -> Value {
    let profile = config.profiles.get(&model.id);
    let vision =
        accepts_images(&model.id, Some(model)) && profile.map(|p| p.images).unwrap_or(true);
    let configured = profile.and_then(|p| p.max_output_tokens);
    let policy = output_policy(model, configured);
    let windows = context_options(model);
    let extended = policy.maximum.is_some_and(|m| m > 32768);
    let narrow = if extended
        && !profile.map(|p| p.r#override).unwrap_or(false)
        && configured.is_some_and(|c| c > 200_000)
    {
        policy
            .options
            .as_ref()
            .and_then(|o| o.iter().copied().filter(|&n| n < 200_000).last())
    } else {
        None
    };

    let cap = model.capabilities.as_ref();
    let mut cap_obj = serde_json::Map::new();
    cap_obj.insert("vision".into(), Value::Bool(vision));
    cap_obj.insert("streaming".into(), Value::Bool(true));
    cap_obj.insert("tools".into(), Value::Bool(true));
    let reasoning_val = cap
        .and_then(|c| c.reasoning)
        .or_else(|| windows.as_ref().map(|_| true));
    cap_obj.insert(
        "reasoning".into(),
        reasoning_val.map(Value::Bool).unwrap_or(Value::Null),
    );
    if let Some(tc) = cap.and_then(|c| c.thinking_controllable) {
        cap_obj.insert("thinking_controllable".into(), Value::Bool(tc));
    }
    cap_obj.insert("tool_call_mode".into(), Value::String("prompt".into()));
    if let Some(ref tf) = cap.and_then(|c| c.tool_format.clone()) {
        cap_obj.insert("tool_format".into(), Value::String(tf.clone()));
    }

    let observed = model.observation.as_ref().map(|sampled| {
        let out_test = sampled
            .get("output_tests")
            .and_then(|t| t.get(&model.id))
            .cloned()
            .unwrap_or(Value::Null);
        json!({
            "cli_version": sampled.get("cli_version").cloned().unwrap_or(Value::Null),
            "date": sampled.get("date").cloned().unwrap_or(Value::Null),
            "output_test": out_test,
            "fallback_request_max_tokens": sampled.get("request_max_tokens").cloned().unwrap_or(Value::Null),
            "context_accounting_tokens": sampled.get("context_accounting_tokens").cloned().unwrap_or(Value::Null),
        })
    });

    let mut info = json!({
        "id": model.id,
        "object": "model",
        "created": 0,
        "owned_by": "qoder",
        "name": model.id,
        "is_default": model.id == config.default_model,
        "context_window": profile.and_then(|p| p.context_window),
        "context_length": profile.and_then(|p| p.context_window),
        "context_window_options": windows,
        "max_context_tokens": windows.as_ref().and_then(|w| w.last().copied()),
        "max_completion_tokens": policy.maximum,
        "supported_endpoints": ["/v1/chat/completions", "/v1/responses", "/v1/messages"],
        "supported_parameters": [
            "context_window", "max_tokens", "max_completion_tokens", "max_output_tokens",
            "thinking", "thinking_budget", "reasoning_effort", "max_retries", "stream",
            "tools", "tool_choice", "response_format", "stop"
        ],
        "output_policy": {
            "max_request_tokens": policy.maximum,
            "guaranteed_output_tokens": Value::Null,
            "inherited_output_at_200k": narrow,
            "incremental_text_above_tokens": if extended { json!(32768) } else { Value::Null },
            "timeout_seconds": config.timeout,
            "timeout_resets_on_text_above_tokens": if extended { json!(32768) } else { Value::Null },
            "chat_truncation_finish_reason": "length",
            "responses_truncation_status": "incomplete",
        },
        "thinking_modes": ["auto", "adaptive", "enabled", "disabled"],
        "reasoning_effort_options": REASONING_EFFORTS,
        "default_enabled_thinking_budget": DEFAULT_THINKING_BUDGET,
        "max_output_tokens": policy.maximum,
        "expected_request_max_tokens": policy.expected,
        "max_output_tokens_options": policy.options,
        "input_modalities": if vision { json!(["text", "image"]) } else { json!(["text"]) },
        "output_modalities": ["text"],
        "capabilities": Value::Object(cap_obj),
        "defaults": {
            "context_window": profile.and_then(|p| p.context_window),
            "max_output_tokens": configured,
            "thinking": profile.and_then(|p| p.thinking.clone()),
            "thinking_budget": profile.and_then(|p| p.thinking_budget),
            "reasoning_effort": profile.and_then(|p| p.reasoning_effort.clone()),
            "priority": if profile.map(|p| p.r#override).unwrap_or(false) { "proxy" } else { "client" },
        },
        "observed": observed.unwrap_or(Value::Null),
    });

    if let Some(obj) = info.as_object_mut() {
        if let Some(cat) = cap.and_then(|c| c.category.as_ref()) {
            obj.insert("category".into(), Value::String(cat.clone()));
        }
        if let Some(sum) = cap.and_then(|c| c.summary.as_ref()) {
            obj.insert("summary".into(), Value::String(sum.clone()));
        }
        if let Some(key) = cap.and_then(|c| c.internal_key.as_ref()) {
            obj.insert("internal_key".into(), Value::String(key.clone()));
        }
        if let Some(ref pa) = model.probed_at {
            obj.insert("probed_at".into(), Value::String(pa.clone()));
        }
    }

    let serialized = serde_json::to_string(&info).unwrap_or_default();
    let digest = hex::encode(Sha256::digest(serialized.as_bytes()));
    let revision = digest[..20].to_string();
    if let Some(obj) = info.as_object_mut() {
        obj.insert("model_revision".into(), Value::String(revision));
    }
    info
}

pub struct RequestQueue {
    pub active: usize,
    pub capacity: usize,
    pub waiting: VecDeque<oneshot::Sender<()>>,
}

impl RequestQueue {
    pub fn new(capacity: usize) -> Self {
        Self {
            active: 0,
            capacity,
            waiting: VecDeque::new(),
        }
    }

    pub fn drain(&mut self, max_concurrency: usize) {
        while self.active < max_concurrency {
            let Some(tx) = self.waiting.pop_front() else {
                break;
            };
            if tx.send(()).is_ok() {
                self.active += 1;
            }
        }
    }
}
