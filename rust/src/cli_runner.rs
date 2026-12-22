use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::{symlink, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::media::build_image_stream_input;
use crate::state::AppError;
use crate::tool_parser::{build_tool_system_prompt, NormalizedTool};

const MAX_OUTPUT_BYTES: usize = 10 * 1024 * 1024;
const SIZE_DIAGNOSTIC: &str = "inference.remoteChat.stream failed (413): Error in upstream response";

#[derive(Debug, Clone, Default)]
pub struct CliUsage {
    pub input_tokens: i64,
    pub cache_read_input_tokens: i64,
    pub cache_creation_input_tokens: i64,
    pub output_tokens: i64,
    pub context_usage_ratio: Option<f64>,
    pub total_credits: Option<f64>,
}

#[derive(Debug, Clone)]
pub enum StreamChunk {
    Thinking(String),
    Text(String),
}

#[derive(Debug, Clone)]
pub struct CliRunOutput {
    pub text: String,
    pub thinking: String,
    pub usage: Option<CliUsage>,
    pub limited: bool,
}

pub struct CliRunRequest {
    pub cli_command: PathBuf,
    pub state_dir: PathBuf,
    pub work_dir: PathBuf,
    pub model: String,
    pub messages: Vec<Value>,
    pub tools: Vec<NormalizedTool>,
    pub images: Vec<Value>,
    pub attachments: Vec<PathBuf>,
    pub thinking: Option<String>,
    pub thinking_budget: Option<i64>,
    pub reasoning_effort: Option<String>,
    pub context_window: Option<i64>,
    pub max_output_tokens: Option<i64>,
    pub max_retries: Option<i64>,
    pub output_preference: Option<String>,
    pub timeout_ms: u64,
    pub stream_tx: Option<mpsc::UnboundedSender<StreamChunk>>,
}

fn normalize_content(content: Option<&Value>) -> String {
    let Some(val) = content else {
        return String::new();
    };
    match val {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|part| match part {
                Value::String(s) if !s.is_empty() => Some(s.clone()),
                Value::Object(o) => o
                    .get("text")
                    .or_else(|| o.get("content"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        other => other.to_string(),
    }
}

fn prepare_prompts(messages: &[Value], tools: &[NormalizedTool]) -> (String, String) {
    let mut sys_parts = Vec::new();
    let mut conv = Vec::new();

    for msg in messages {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
        if matches!(role, "system" | "developer") {
            let txt = normalize_content(msg.get("content"));
            if !txt.is_empty() {
                sys_parts.push(txt);
            }
            continue;
        }
        if role == "tool" {
            let id = msg
                .get("tool_call_id")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let name_attr = msg
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|n| format!(r#" name="{}""#, n.replace('"', "&quot;")))
                .unwrap_or_default();
            let body = normalize_content(msg.get("content"));
            conv.push(json!({
                "role": "tool",
                "content": format!("<tool_result id=\"{id}\"{name_attr}>\n{body}\n</tool_result>"),
            }));
            continue;
        }
        if role == "assistant" {
            if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
                if !tcs.is_empty() {
                    let mut parts = Vec::new();
                    let txt = normalize_content(msg.get("content"));
                    if !txt.is_empty() {
                        parts.push(txt);
                    }
                    for call in tcs {
                        let fn_obj = call.get("function").unwrap_or(call);
                        let name = fn_obj
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown");
                        let id = call.get("id").and_then(Value::as_str).unwrap_or("unknown");
                        let args_str = match fn_obj.get("arguments") {
                            Some(Value::String(s)) => s.clone(),
                            Some(other) => serde_json::to_string(other).unwrap_or_else(|_| "{}".into()),
                            None => "{}".into(),
                        };
                        parts.push(format!(
                            "[assistant called tool: {name} (id={id}) with arguments: {args_str}]"
                        ));
                    }
                    conv.push(json!({
                        "role": "assistant",
                        "content": parts.join("\n"),
                    }));
                    continue;
                }
            }
        }
        conv.push(json!({
            "role": role,
            "content": normalize_content(msg.get("content")),
        }));
    }

    let base_sys = sys_parts.join("\n\n");
    let tool_sys = build_tool_system_prompt(tools);
    let combined_sys = if !tool_sys.is_empty() {
        if base_sys.is_empty() {
            tool_sys.clone()
        } else {
            format!("{base_sys}\n\n{tool_sys}")
        }
    } else {
        base_sys.clone()
    };

    let tool_in_sys = !tool_sys.is_empty() && combined_sys.len() <= 131_072;
    let final_sys = if tool_in_sys {
        combined_sys
    } else if base_sys.is_empty() {
        "Follow the user instructions directly.".to_string()
    } else {
        base_sys
    };

    // Single-turn direct text shortcut when no tools & single user message
    if tools.is_empty() && conv.len() == 1 && conv[0].get("role").and_then(Value::as_str) == Some("user") {
        let txt = conv[0]
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("");
        let trimmed = txt.trim_start();
        if !trimmed.is_empty()
            && !trimmed.starts_with('!')
            && !trimmed.starts_with('/')
            && !trimmed.starts_with('@')
            && !trimmed.starts_with('#')
        {
            return (final_sys, txt.to_string());
        }
    }

    let mut prompt_parts = Vec::new();
    if !tools.is_empty() && !tool_in_sys {
        prompt_parts.push(tool_sys);
    } else if tools.is_empty() && sys_parts.is_empty() {
        prompt_parts.push("You are a helpful AI assistant. Respond directly to the user.".to_string());
    }
    prompt_parts.push(format!(
        "Conversation messages (JSON):\n{}",
        serde_json::to_string(&conv).unwrap_or_else(|_| "[]".into())
    ));
    prompt_parts.push("Reply as the assistant to the latest user message.".to_string());

    (final_sys, prompt_parts.join("\n\n"))
}

fn resolve_effort_route(model_id: &str) -> (String, Option<String>) {
    for eff in [
        "ultracode",
        "medium",
        "xhigh",
        "auto",
        "none",
        "high",
        "low",
        "max",
    ] {
        let suffix = format!("-effort-{eff}");
        if let Some(base) = model_id.strip_suffix(&suffix) {
            let cli_m = if base.eq_ignore_ascii_case("qoder-cn") || base.eq_ignore_ascii_case("auto") {
                "auto".to_string()
            } else {
                base.to_string()
            };
            return (cli_m, Some(eff.to_string()));
        }
    }
    let cli_m = if model_id.eq_ignore_ascii_case("qoder-cn") || model_id.eq_ignore_ascii_case("auto") {
        "auto".to_string()
    } else {
        model_id.to_string()
    };
    (cli_m, None)
}

pub fn prepare_cached_output_profile(
    state_dir: &Path,
    qoder_home: &Path,
    key: &str,
    limit: i64,
) -> std::io::Result<Vec<String>> {
    let dir = state_dir
        .join("output-profiles")
        .join(format!("{key}-{limit}"));
    fs::create_dir_all(&dir)?;
    let wanted = json!({
        "model": {
            "preferences": {
                key: { "maxTokens": limit }
            }
        }
    })
    .to_string();
    let settings_path = dir.join("settings.json");
    let needs_write = match fs::read_to_string(&settings_path) {
        Ok(existing) => existing != wanted,
        Err(_) => true,
    };
    if needs_write {
        let tmp = dir.join(format!("settings.json.{}", Uuid::new_v4()));
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .and_then(|mut f| std::io::Write::write_all(&mut f, wanted.as_bytes()))?;
        let _ = fs::rename(&tmp, &settings_path);
        let _ = fs::remove_file(&tmp);
    }

    let auth_src = qoder_home.join(".auth");
    let auth_link = dir.join(".auth");
    if auth_src.exists() {
        let ok = fs::read_link(&auth_link)
            .map(|target| target == auth_src)
            .unwrap_or(false);
        if !ok {
            let _ = fs::remove_dir_all(&auth_link);
            let _ = fs::remove_file(&auth_link);
            let _ = symlink(&auth_src, &auth_link);
        }
    }

    let mut flags = vec![
        "--config-dir".to_string(),
        dir.to_string_lossy().into_owned(),
    ];
    let user_settings = qoder_home.join("settings.json");
    if user_settings.exists() {
        flags.push("--settings".to_string());
        flags.push(user_settings.to_string_lossy().into_owned());
    }
    Ok(flags)
}

fn parse_usage(record: &Value) -> Option<CliUsage> {
    let u = record.get("usage");
    let credits = record.get("total_credits").and_then(Value::as_f64);
    if u.is_none() && credits.is_none() {
        return None;
    }
    Some(CliUsage {
        input_tokens: u
            .and_then(|x| x.get("input_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
        cache_read_input_tokens: u
            .and_then(|x| x.get("cache_read_input_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
        cache_creation_input_tokens: u
            .and_then(|x| x.get("cache_creation_input_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
        output_tokens: u
            .and_then(|x| x.get("output_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
        context_usage_ratio: u
            .and_then(|x| x.get("context_usage_ratio"))
            .and_then(Value::as_f64),
        total_credits: credits,
    })
}

fn extract_assistant_text(record: &Value) -> Option<String> {
    if record.get("type").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    if let Some(arr) = record
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
    {
        let texts: Vec<&str> = arr
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect();
        if !texts.is_empty() {
            return Some(texts.join(""));
        }
    }
    if let Some(d) = record.get("delta").and_then(Value::as_str) {
        return Some(d.to_string());
    }
    record
        .get("text")
        .and_then(Value::as_str)
        .map(ToString::to_string)
}

fn extract_assistant_thinking(record: &Value) -> Option<String> {
    if record.get("type").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let arr = record
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)?;
    let parts: Vec<&str> = arr
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("thinking"))
        .filter_map(|b| b.get("thinking").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(""))
    }
}

fn record_is_413(record: &Value, pending_is_413: bool) -> bool {
    if pending_is_413 {
        return true;
    }
    if record
        .get("result")
        .and_then(Value::as_str)
        .is_some_and(|s| s.contains("inference.remoteChat.stream failed (413)"))
    {
        return true;
    }
    if let Some(errs) = record.get("errors").and_then(Value::as_array) {
        if errs.iter().any(|e| {
            e.as_str()
                .is_some_and(|s| s.contains("inference.remoteChat.stream failed (413)"))
        }) {
            return true;
        }
    }
    false
}

pub async fn run_qoder_cli(req: CliRunRequest) -> Result<CliRunOutput, AppError> {
    let home_dir = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    let qoder_home = home_dir.join(".qoder");

    let (system_prompt, prompt) = prepare_prompts(&req.messages, &req.tools);
    let (cli_model, route_effort) = resolve_effort_route(&req.model);
    let effort = req.reasoning_effort.clone().or(route_effort);

    let mut args: Vec<String> = Vec::with_capacity(32);
    if let (Some(ref pref_key), Some(limit)) = (&req.output_preference, req.max_output_tokens) {
        let profile_flags =
            prepare_cached_output_profile(&req.state_dir, &qoder_home, pref_key, limit).map_err(
                |_| AppError::new(502, "cli_error", "Failed to prepare output profile.", "api_error"),
            )?;
        args.extend(profile_flags);
    }

    args.extend([
        "--print".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--model".into(),
        cli_model,
        "--tools".into(),
        "".into(),
        "--strict-mcp-config".into(),
        "--permission-mode".into(),
        "dont_ask".into(),
        "--disallowed-tools".into(),
        "ImageUnderstand,mcp_call,mcp_get,mcp_list".into(),
        "--no-session-persistence".into(),
        "--setting-sources".into(),
        "user".into(),
    ]);

    for att in &req.attachments {
        args.push("--attachment".into());
        args.push(att.to_string_lossy().into_owned());
    }
    if let Some(mr) = req.max_retries {
        if (0..=5).contains(&mr) {
            args.push("--max-model-request-retries".into());
            args.push(mr.to_string());
        }
    }
    args.push("--system-prompt".into());
    args.push(system_prompt);

    if let Some(ref th) = req.thinking {
        args.push("--thinking".into());
        args.push(th.clone());
    }
    if let Some(tb) = req.thinking_budget {
        args.push("--thinking-budget".into());
        args.push(tb.to_string());
    }
    if let Some(ref eff) = effort {
        if req.thinking.as_deref() != Some("disabled") {
            args.push("--reasoning-effort".into());
            args.push(eff.clone());
        }
    }
    if let Some(cw) = req.context_window {
        args.push("--context-window".into());
        args.push(cw.to_string());
    }
    if req.output_preference.is_none() {
        if let Some(mo) = req.max_output_tokens {
            let preset = match mo {
                16384 => "16k".to_string(),
                32768 => "32k".to_string(),
                other => other.to_string(),
            };
            args.push("--max-output-tokens".into());
            args.push(preset);
        }
    }

    let extended_stream =
        req.output_preference.is_some() && req.max_output_tokens.unwrap_or(0) > 32768;
    if extended_stream || req.stream_tx.is_some() {
        args.push("--include-partial-messages".into());
    }
    if !req.images.is_empty() {
        args.push("--input-format".into());
        args.push("stream-json".into());
    }

    let _ = fs::create_dir_all(&req.work_dir);
    let mut cmd = Command::new(&req.cli_command);
    cmd.args(&args)
        .current_dir(&req.work_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if qoder_home.join(".auth").join("user").exists() {
        cmd.env_remove("QODER_PAT");
    }

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AppError::new(
                502,
                "cli_not_found",
                "qodercli is not installed or not on PATH.",
                "api_error",
            )
        } else {
            AppError::new(502, "cli_error", "Failed to start qodercli.", "api_error")
        }
    })?;

    let stdin_payload = if !req.images.is_empty() {
        build_image_stream_input(&prompt, &req.images)
    } else {
        prompt
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_payload.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::new(502, "cli_error", "Missing CLI stdout.", "api_error"))?;
    let mut lines = BufReader::new(stdout).lines();

    let mut full_text = String::new();
    let mut full_thinking = String::new();
    let mut pending = String::new();
    let mut partial_text = false;
    let mut partial_thinking = false;
    let mut limited = false;
    let mut usage: Option<CliUsage> = None;
    let mut result_text_fallback: Option<String> = None;
    let mut total_bytes: usize = 0;
    let timeout_dur = Duration::from_millis(req.timeout_ms.max(1000));

    let flush_pending = |pend: &mut String,
                         out: &mut String,
                         tx: &Option<mpsc::UnboundedSender<StreamChunk>>| {
        if !pend.is_empty() {
            out.push_str(pend);
            if let Some(ref s) = tx {
                let _ = s.send(StreamChunk::Text(pend.clone()));
            }
            pend.clear();
        }
    };

    loop {
        let next_line = tokio::time::timeout(timeout_dur, lines.next_line()).await;
        let line_opt = match next_line {
            Err(_) => {
                let _ = child.kill().await;
                return Err(AppError::new(
                    504,
                    "upstream_timeout",
                    "qodercli request timed out.",
                    "api_error",
                ));
            }
            Ok(Err(_)) => break,
            Ok(Ok(l)) => l,
        };
        let Some(line) = line_opt else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        let rec_type = record.get("type").and_then(Value::as_str).unwrap_or("");
        if rec_type == "result" {
            if let Some(u) = parse_usage(&record) {
                usage = Some(u);
            }
            if let Some(r_txt) = record.get("result").and_then(Value::as_str) {
                if !r_txt.is_empty() {
                    result_text_fallback = Some(r_txt.to_string());
                }
            }
            if record.get("stop_reason").and_then(Value::as_str) == Some("max_tokens") {
                pending.clear();
                limited = true;
                continue;
            }
        }
        if record.get("is_error").and_then(Value::as_bool) == Some(true) {
            let is_413 = record_is_413(&record, pending.trim() == SIZE_DIAGNOSTIC);
            let _ = child.kill().await;
            return if is_413 {
                Err(AppError::new(
                    413,
                    "upstream_request_too_large",
                    "Qoder rejected the request as too large. Reduce the input size.",
                    "invalid_request_error",
                ))
            } else {
                Err(AppError::new(
                    502,
                    "cli_error",
                    "Qoder returned an error.",
                    "api_error",
                ))
            };
        }

        if rec_type == "stream_event" {
            if let Some(ev) = record.get("event") {
                let ev_type = ev.get("type").and_then(Value::as_str).unwrap_or("");
                if ev_type == "message_start" {
                    partial_text = false;
                    partial_thinking = false;
                } else if ev_type == "content_block_delta" {
                    if let Some(delta) = ev.get("delta") {
                        let dtype = delta.get("type").and_then(Value::as_str).unwrap_or("");
                        if dtype == "thinking_delta" {
                            if let Some(th) = delta.get("thinking").and_then(Value::as_str) {
                                if !th.is_empty() {
                                    partial_thinking = true;
                                    full_thinking.push_str(th);
                                    if let Some(ref tx) = req.stream_tx {
                                        let _ = tx.send(StreamChunk::Thinking(th.to_string()));
                                    }
                                }
                            }
                        } else if dtype == "text_delta" {
                            if let Some(txt) = delta.get("text").and_then(Value::as_str) {
                                if !txt.is_empty() {
                                    partial_text = true;
                                    total_bytes += txt.len();
                                    if total_bytes > MAX_OUTPUT_BYTES {
                                        let _ = child.kill().await;
                                        return Err(AppError::new(
                                            502,
                                            "upstream_output_too_large",
                                            "Output exceeded the limit.",
                                            "api_error",
                                        ));
                                    }
                                    full_text.push_str(txt);
                                    if let Some(ref tx) = req.stream_tx {
                                        let _ = tx.send(StreamChunk::Text(txt.to_string()));
                                    }
                                }
                            }
                        }
                    }
                }
            }
            continue;
        }

        if rec_type == "assistant" {
            if let Some(th) = extract_assistant_thinking(&record) {
                if !partial_thinking {
                    full_thinking.push_str(&th);
                    if let Some(ref tx) = req.stream_tx {
                        let _ = tx.send(StreamChunk::Thinking(th));
                    }
                }
                partial_thinking = false;
            }
            if let Some(delta) = extract_assistant_text(&record) {
                if partial_text {
                    partial_text = false;
                    continue;
                }
                flush_pending(&mut pending, &mut full_text, &req.stream_tx);
                if delta.trim() == SIZE_DIAGNOSTIC
                    || delta.starts_with(
                        "The model reached its output token limit and the response is incomplete.",
                    )
                {
                    pending = delta;
                } else {
                    total_bytes += delta.len();
                    if total_bytes > MAX_OUTPUT_BYTES {
                        let _ = child.kill().await;
                        return Err(AppError::new(
                            502,
                            "upstream_output_too_large",
                            "Output exceeded the limit.",
                            "api_error",
                        ));
                    }
                    full_text.push_str(&delta);
                    if let Some(ref tx) = req.stream_tx {
                        let _ = tx.send(StreamChunk::Text(delta));
                    }
                }
            }
        }
    }

    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .map_err(|_| AppError::new(504, "upstream_timeout", "qodercli wait timed out.", "api_error"))?
        .map_err(|_| AppError::new(502, "cli_error", "qodercli process error.", "api_error"))?;

    if !limited {
        flush_pending(&mut pending, &mut full_text, &req.stream_tx);
    }

    if !status.success() && !limited {
        return Err(AppError::new(
            502,
            "upstream_error",
            "qodercli failed.",
            "api_error",
        ));
    }

    if full_text.is_empty() {
        if let Some(fb) = result_text_fallback {
            if let Some(ref tx) = req.stream_tx {
                let _ = tx.send(StreamChunk::Text(fb.clone()));
            }
            full_text = fb;
        }
    }

    if full_text.is_empty() && !limited {
        return Err(AppError::new(
            502,
            "empty_upstream_output",
            "Qoder CLI returned empty output.",
            "api_error",
        ));
    }

    Ok(CliRunOutput {
        text: full_text,
        thinking: full_thinking,
        usage,
        limited,
    })
}
