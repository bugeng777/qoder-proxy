use bytes::Bytes;
use futures_util::stream;
use http::{HeaderMap, HeaderValue, Response, StatusCode};
use http_body_util::{combinators::BoxBody, BodyExt, Full, StreamBody};
use hyper::body::Frame;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::cli_runner::{run_qoder_cli, CliRunOutput, CliRunRequest, StreamChunk};
use crate::media::split_media;
use crate::ops::now_ms;
use crate::state::{model_info, resolve_request, AppError};
use crate::tool_parser::{
    generate_call_id, is_unfulfilled_tool_promise, is_valid_tool_name, normalize_openai_tools,
    parse_tool_call_output, validate_and_coerce_parsed_tools, validate_schema_definition,
    validate_value_against_schema, NormalizedTool, ParsedCall, ParsedToolOutput,
};
use crate::SharedState;

pub type HttpBody = BoxBody<Bytes, Infallible>;

pub fn json_bytes_response(
    status: u16,
    bytes: Bytes,
    extra_headers: &[(&str, &str)],
) -> Response<HttpBody> {
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .header("content-type", "application/json; charset=utf-8");
    for (k, v) in extra_headers {
        builder = builder.header(*k, *v);
    }
    builder.body(Full::new(bytes).boxed()).unwrap()
}

pub fn json_response(status: u16, body: &Value, extra_headers: &[(&str, &str)]) -> Response<HttpBody> {
    let bytes = Bytes::from(serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec()));
    json_bytes_response(status, bytes, extra_headers)
}

pub fn empty_response(status: u16, extra_headers: &[(&str, &str)]) -> Response<HttpBody> {
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK));
    for (k, v) in extra_headers {
        builder = builder.header(*k, *v);
    }
    builder.body(Full::new(Bytes::new()).boxed()).unwrap()
}

pub fn openai_error_response(err: &AppError) -> Response<HttpBody> {
    let payload = json!({
        "error": {
            "message": err.message,
            "type": err.error_type,
            "code": err.code,
        }
    });
    json_response(err.status, &payload, &[("cache-control", "no-store")])
}

pub fn anthropic_error_body(status: u16, message: &str) -> Value {
    let etype = match status {
        401 => "authentication_error",
        403 => "permission_error",
        404 => "not_found_error",
        413 => "request_too_large",
        429 => "rate_limit_error",
        529 => "overloaded_error",
        s if s >= 500 => "api_error",
        _ => "invalid_request_error",
    };
    json!({
        "type": "error",
        "error": {
            "type": etype,
            "message": if message.is_empty() { "Request failed." } else { message },
        }
    })
}

pub fn anthropic_error_response(err: &AppError) -> Response<HttpBody> {
    json_response(
        err.status,
        &anthropic_error_body(err.status, &err.message),
        &[("cache-control", "no-store")],
    )
}

struct QueuePermit {
    shared: Arc<SharedState>,
}

impl Drop for QueuePermit {
    fn drop(&mut self) {
        let max_c = self.shared.prefs_config().concurrency;
        let mut q = self.shared.queue.lock().unwrap();
        q.active = q.active.saturating_sub(1);
        q.drain(max_c);
    }
}

async fn acquire_queue(shared: &Arc<SharedState>) -> Result<QueuePermit, AppError> {
    let max_c = shared.prefs_config().concurrency;
    let rx_opt = {
        let mut q = shared.queue.lock().unwrap();
        if q.active < max_c && q.waiting.is_empty() {
            q.active += 1;
            None
        } else {
            if q.waiting.len() >= q.capacity {
                return Err(AppError::new(
                    429,
                    "busy",
                    "Request queue is full.",
                    "rate_limit_error",
                ));
            }
            let (tx, rx) = oneshot::channel();
            q.waiting.push_back(tx);
            Some(rx)
        }
    };
    if let Some(rx) = rx_opt {
        let _ = rx.await;
    }
    Ok(QueuePermit {
        shared: Arc::clone(shared),
    })
}

#[derive(Clone, Copy, PartialEq)]
pub enum ApiFlavor {
    OpenAiChat,
    OpenAiResponses,
    AnthropicMessages,
}

enum StructuredFormat {
    JsonObject,
    JsonSchema(Value),
}

fn parse_response_format(body: &Value, is_responses: bool) -> Result<Option<StructuredFormat>, AppError> {
    let fmt = if is_responses {
        body.get("text").and_then(|t| t.get("format"))
    } else {
        body.get("response_format")
    };
    let Some(fmt) = fmt.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let ftype = fmt.get("type").and_then(Value::as_str).unwrap_or("");
    if ftype.is_empty() || ftype == "text" {
        return Ok(None);
    }
    if ftype == "json_object" {
        return Ok(Some(StructuredFormat::JsonObject));
    }
    if ftype == "json_schema" {
        let spec = if is_responses {
            Some(fmt)
        } else {
            fmt.get("json_schema")
        };
        let Some(schema) = spec.and_then(|s| s.get("schema")).filter(|s| s.is_object()) else {
            return Err(AppError::invalid("json_schema requires a schema object."));
        };
        let name = spec
            .and_then(|s| s.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("response_format");
        validate_schema_definition(schema, name)?;
        return Ok(Some(StructuredFormat::JsonSchema(schema.clone())));
    }
    Err(AppError::invalid("Unsupported response_format type."))
}

fn validate_structured_output(text: &str, fmt: &StructuredFormat) -> Option<String> {
    let mut cand = text.trim();
    if let Some(rest) = cand.strip_prefix("```json").or_else(|| cand.strip_prefix("```JSON")).or_else(|| cand.strip_prefix("```")) {
        if let Some(inner) = rest.strip_suffix("```") {
            cand = inner.trim();
        }
    }
    let parsed: Value = serde_json::from_str(cand).ok()?;
    match fmt {
        StructuredFormat::JsonObject => {
            if parsed.is_object() {
                Some(cand.to_string())
            } else {
                None
            }
        }
        StructuredFormat::JsonSchema(schema) => {
            if validate_value_against_schema(&parsed, schema) {
                Some(cand.to_string())
            } else {
                None
            }
        }
    }
}

fn parse_stop_sequences(stop: Option<&Value>) -> Result<Vec<String>, AppError> {
    let Some(v) = stop.filter(|x| !x.is_null()) else {
        return Ok(Vec::new());
    };
    if let Some(s) = v.as_str() {
        if s.is_empty() {
            return Err(AppError::invalid(
                "stop must be a non-empty string or array of strings.",
            ));
        }
        return Ok(vec![s.to_string()]);
    }
    if let Some(arr) = v.as_array() {
        if arr.len() <= 4
            && arr
                .iter()
                .all(|x| x.as_str().is_some_and(|s| !s.is_empty()))
        {
            return Ok(arr
                .iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect());
        }
    }
    Err(AppError::invalid(
        "stop must be a string or an array of up to 4 non-empty strings.",
    ))
}

fn apply_stop_sequences(text: &str, stops: &[String]) -> String {
    if stops.is_empty() {
        return text.to_string();
    }
    let mut cut: Option<usize> = None;
    for seq in stops {
        if let Some(idx) = text.find(seq) {
            cut = Some(cut.map_or(idx, |c| c.min(idx)));
        }
    }
    match cut {
        Some(idx) => text[..idx].to_string(),
        None => text.to_string(),
    }
}

fn convert_responses_input(body: &Value) -> Result<Vec<Value>, AppError> {
    let bad = || {
        AppError::new(
            400,
            "unsupported_input",
            "Send full message history and function calls. Stored responses are unavailable.",
            "invalid_request_error",
        )
    };
    if body.get("previous_response_id").is_some_and(|v| !v.is_null())
        || body.get("conversation").is_some_and(|v| !v.is_null())
    {
        return Err(bad());
    }
    let items: Vec<Value> = match body.get("input") {
        Some(Value::String(s)) => vec![json!({ "role": "user", "content": s })],
        Some(Value::Array(a)) if !a.is_empty() => a.clone(),
        _ => return Err(bad()),
    };
    let mut messages = Vec::new();
    if let Some(inst) = body.get("instructions").and_then(Value::as_str) {
        if !inst.is_empty() {
            messages.push(json!({ "role": "system", "content": inst }));
        }
    }
    for item in items {
        if item.get("role").and_then(Value::as_str).is_some() {
            messages.push(item);
        } else if item.get("type").and_then(Value::as_str) == Some("function_call") {
            messages.push(json!({
                "role": "assistant",
                "tool_calls": [{
                    "id": item.get("call_id").cloned().unwrap_or(json!("call_unknown")),
                    "type": "function",
                    "function": {
                        "name": item.get("name").cloned().unwrap_or(json!("")),
                        "arguments": item.get("arguments").cloned().unwrap_or(json!("{}")),
                    }
                }]
            }));
        } else if item.get("type").and_then(Value::as_str) == Some("function_call_output") {
            messages.push(json!({
                "role": "tool",
                "tool_call_id": item.get("call_id").cloned().unwrap_or(json!("call_unknown")),
                "content": item.get("output").cloned().unwrap_or(json!("")),
            }));
        } else {
            return Err(bad());
        }
    }
    Ok(messages)
}

fn anthropic_text_and_media(parts: &Value, allow_media: bool) -> Result<Value, AppError> {
    if let Some(s) = parts.as_str() {
        return Ok(Value::String(s.to_string()));
    }
    let Some(arr) = parts.as_array() else {
        return Err(AppError::invalid("Expected a string or content blocks."));
    };
    let mut blocks = Vec::with_capacity(arr.len());
    let mut has_media = false;
    for p in arr {
        let ptype = p.get("type").and_then(Value::as_str).unwrap_or("");
        if ptype == "text" {
            if let Some(t) = p.get("text").and_then(Value::as_str) {
                blocks.push(json!({ "type": "text", "text": t }));
                continue;
            }
        }
        if allow_media && ptype == "document" && p.get("source").is_some_and(Value::is_object) {
            has_media = true;
            blocks.push(p.clone());
            continue;
        }
        if allow_media
            && ptype == "image"
            && p.get("source")
                .and_then(|s| s.get("type"))
                .and_then(Value::as_str)
                == Some("base64")
        {
            has_media = true;
            blocks.push(p.clone());
            continue;
        }
        return Err(AppError::invalid("Unsupported content block."));
    }
    if has_media {
        Ok(Value::Array(blocks))
    } else {
        let joined = blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        Ok(Value::String(joined))
    }
}

pub fn convert_anthropic_body(body: &Value, is_count: bool) -> Result<Value, AppError> {
    let Some(obj) = body.as_object() else {
        return Err(AppError::invalid("Request body must be a JSON object."));
    };
    let model = obj
        .get("model")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::invalid("model is required."))?;
    let msgs_in = obj
        .get("messages")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| AppError::invalid("messages must be a non-empty array."))?;

    if !is_count {
        let mt = obj.get("max_tokens").and_then(Value::as_i64).unwrap_or(0);
        if mt <= 0 {
            return Err(AppError::invalid("Expected positive max_tokens."));
        }
    }
    if let Some(st) = obj.get("stream") {
        if !st.is_boolean() {
            return Err(AppError::invalid("Invalid stream."));
        }
    }
    if let Some(ss) = obj.get("stop_sequences") {
        let ok = ss.as_array().is_some_and(|a| {
            a.len() <= 4 && a.iter().all(|x| x.as_str().is_some_and(|s| !s.is_empty()))
        });
        if !ok {
            return Err(AppError::invalid("Invalid stop_sequences."));
        }
    }

    let mut out_msgs = Vec::new();
    let mut outstanding: HashSet<String> = HashSet::new();
    if let Some(sys) = obj.get("system").filter(|v| !v.is_null()) {
        let content = anthropic_text_and_media(sys, false)?;
        out_msgs.push(json!({ "role": "system", "content": content }));
    }

    for m in msgs_in {
        let role = m.get("role").and_then(Value::as_str).unwrap_or("");
        if !matches!(role, "user" | "assistant") {
            return Err(AppError::invalid(
                "Use top-level system for system instructions.",
            ));
        }
        let content_val = m
            .get("content")
            .ok_or_else(|| AppError::invalid("Invalid message content."))?;
        let parts: Vec<Value> = if let Some(s) = content_val.as_str() {
            vec![json!({ "type": "text", "text": s })]
        } else if let Some(a) = content_val.as_array() {
            a.clone()
        } else {
            return Err(AppError::invalid("Invalid message content."));
        };

        let mut calls = Vec::new();
        let mut regular = Vec::new();
        for p in parts {
            let ptype = p.get("type").and_then(Value::as_str).unwrap_or("");
            if role == "assistant" && ptype == "tool_use" {
                let id = p.get("id").and_then(Value::as_str).unwrap_or("");
                let name = p.get("name").and_then(Value::as_str).unwrap_or("");
                let input = p.get("input");
                if id.is_empty()
                    || outstanding.contains(id)
                    || name.is_empty()
                    || !input.is_some_and(Value::is_object)
                {
                    return Err(AppError::invalid("Invalid tool_use."));
                }
                outstanding.insert(id.to_string());
                calls.push(json!({
                    "type": "function",
                    "id": id,
                    "function": {
                        "name": name,
                        "arguments": serde_json::to_string(input.unwrap()).unwrap_or_else(|_| "{}".into()),
                    }
                }));
            } else if role == "user" && ptype == "tool_result" {
                let tid = p.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
                if !regular.is_empty() || !outstanding.remove(tid) {
                    return Err(AppError::invalid(
                        "Expected a matching tool_use before tool_result.",
                    ));
                }
                let raw_c = p.get("content").cloned().unwrap_or_else(|| json!(""));
                let mut val = anthropic_text_and_media(&raw_c, true)?;
                if p.get("is_error").and_then(Value::as_bool) == Some(true) {
                    val = match val {
                        Value::String(s) => Value::String(format!("[error] {s}")),
                        Value::Array(mut a) => {
                            a.insert(0, json!({ "type": "text", "text": "[error]" }));
                            Value::Array(a)
                        }
                        other => other,
                    };
                }
                out_msgs.push(json!({
                    "role": "tool",
                    "tool_call_id": tid,
                    "content": val,
                }));
            } else if role == "assistant" && matches!(ptype, "thinking" | "redacted_thinking") {
                continue;
            } else {
                regular.push(p);
            }
        }
        if role == "user" && !outstanding.is_empty() {
            return Err(AppError::invalid(
                "Missing tool_result for the preceding assistant call.",
            ));
        }
        if !regular.is_empty() || !calls.is_empty() {
            let content = anthropic_text_and_media(&Value::Array(regular), role == "user")?;
            let mut entry = json!({ "role": role, "content": content });
            if !calls.is_empty() {
                entry
                    .as_object_mut()
                    .unwrap()
                    .insert("tool_calls".into(), Value::Array(calls));
            }
            out_msgs.push(entry);
        }
    }
    if !is_count && !outstanding.is_empty() {
        return Err(AppError::invalid("Missing tool_result."));
    }

    let mut tools = Vec::new();
    if let Some(t_val) = obj.get("tools") {
        let Some(t_arr) = t_val.as_array() else {
            return Err(AppError::invalid("Invalid tools."));
        };
        for t in t_arr {
            let name = t.get("name").and_then(Value::as_str).unwrap_or("");
            let schema = t.get("input_schema");
            if name.is_empty() || !schema.is_some_and(Value::is_object) {
                return Err(AppError::invalid(
                    "Only client tools with input_schema are supported.",
                ));
            }
            tools.push(json!({
                "type": "function",
                "function": {
                    "name": name,
                    "description": t.get("description").cloned().unwrap_or(json!("")),
                    "parameters": schema.unwrap(),
                }
            }));
        }
    }

    let choice = obj.get("tool_choice").cloned().unwrap_or_else(|| json!({ "type": "auto" }));
    let ctype = choice.get("type").and_then(Value::as_str).unwrap_or("");
    if !matches!(ctype, "auto" | "any" | "tool" | "none") {
        return Err(AppError::invalid("Invalid tool_choice."));
    }
    let mapped_choice = match ctype {
        "tool" => json!({ "type": "function", "function": { "name": choice.get("name").cloned().unwrap_or(json!("")) } }),
        "any" => json!("required"),
        other => json!(other),
    };
    let parallel = !choice
        .get("disable_parallel_tool_use")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut converted = json!({
        "model": model,
        "messages": out_msgs,
        "tools": tools,
        "tool_choice": mapped_choice,
        "max_tokens": obj.get("max_tokens").cloned().unwrap_or(Value::Null),
        "parallel_tool_calls": parallel,
        "stream": obj.get("stream").cloned().unwrap_or(json!(false)),
        "stream_options": { "include_usage": true },
    });
    let conv_obj = converted.as_object_mut().unwrap();
    if let Some(ss) = obj.get("stop_sequences").filter(|a| a.as_array().is_some_and(|x| !x.is_empty())) {
        conv_obj.insert("stop".into(), ss.clone());
    }
    if let Some(cw) = obj.get("context_window") {
        conv_obj.insert("context_window".into(), cw.clone());
    }
    if let Some(th) = obj.get("thinking") {
        conv_obj.insert("thinking".into(), th.clone());
    }
    if let Some(eff) = obj
        .get("output_config")
        .and_then(|o| o.get("effort"))
        .or_else(|| obj.get("reasoning_effort"))
    {
        conv_obj.insert("reasoning_effort".into(), eff.clone());
    }
    Ok(converted)
}

pub fn handle_anthropic_count_tokens(body: &Value) -> Result<Response<HttpBody>, AppError> {
    let converted = convert_anthropic_body(body, true)?;
    let pair = json!([converted.get("messages"), converted.get("tools")]);
    let bytes = serde_json::to_vec(&pair).unwrap_or_default().len();
    let est = 1usize.max((bytes + 3) / 4);
    Ok(json_response(
        200,
        &json!({ "input_tokens": est }),
        &[
            ("x-qoder-token-count", "estimate"),
            ("cache-control", "no-store"),
        ],
    ))
}

fn build_usage_json(
    out: &CliRunOutput,
    context_window: Option<i64>,
    retries: u64,
) -> (Option<Value>, Option<&'static str>, Option<f64>) {
    let Some(ref u) = out.usage else {
        return (None, None, None);
    };
    let credits = u.total_credits;
    let prompt_tokens = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
    let completion_tokens = u.output_tokens;
    let total_tokens = prompt_tokens + completion_tokens;
    if total_tokens > 0 {
        let mut vj = json!({
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": total_tokens,
        });
        if u.cache_read_input_tokens > 0 {
            vj.as_object_mut().unwrap().insert(
                "prompt_tokens_details".into(),
                json!({ "cached_tokens": u.cache_read_input_tokens }),
            );
        }
        return (Some(vj), Some("exact"), credits);
    }
    if retries == 0 {
        if let Some(ratio) = u.context_usage_ratio.filter(|&r| r > 0.0) {
            let cw = context_window.unwrap_or(200_000) as f64;
            let pt = 1i64.max((ratio * cw).round() as i64);
            let ct = 1i64.max(((out.text.len() + 3) / 4) as i64);
            return (
                Some(json!({
                    "prompt_tokens": pt,
                    "completion_tokens": ct,
                    "total_tokens": pt + ct,
                })),
                Some("ratio_estimate"),
                credits,
            );
        }
    }
    (None, None, credits)
}

fn build_chat_completion_payload(
    model: &str,
    content: &str,
    reasoning: &str,
    parsed_calls: Option<&[ParsedCall]>,
    prefix_text: &str,
    limited: bool,
    usage: Option<Value>,
) -> Value {
    let finish_reason = if parsed_calls.is_some() {
        "tool_calls"
    } else if limited {
        "length"
    } else {
        "stop"
    };

    let mut msg = serde_json::Map::new();
    msg.insert("role".into(), Value::String("assistant".into()));
    if !reasoning.is_empty() {
        msg.insert("reasoning_content".into(), Value::String(reasoning.to_string()));
    }
    if let Some(calls) = parsed_calls {
        msg.insert(
            "content".into(),
            if prefix_text.is_empty() {
                Value::Null
            } else {
                Value::String(prefix_text.to_string())
            },
        );
        let tcs: Vec<Value> = calls
            .iter()
            .map(|c| {
                json!({
                    "id": generate_call_id("call_"),
                    "type": "function",
                    "function": {
                        "name": c.name,
                        "arguments": serde_json::to_string(&c.arguments).unwrap_or_else(|_| "{}".into()),
                    }
                })
            })
            .collect();
        msg.insert("tool_calls".into(), Value::Array(tcs));
    } else {
        msg.insert("content".into(), Value::String(content.to_string()));
    }

    let mut root = json!({
        "id": format!("chatcmpl-{}", Uuid::new_v4()),
        "object": "chat.completion",
        "created": now_ms() / 1000,
        "model": model,
        "choices": [{
            "index": 0,
            "message": Value::Object(msg),
            "finish_reason": finish_reason,
        }],
    });
    if let Some(u) = usage {
        root.as_object_mut().unwrap().insert("usage".into(), u);
    }
    root
}

fn chat_to_anthropic_json(chat: &Value) -> Value {
    let model = chat.get("model").and_then(Value::as_str).unwrap_or("auto");
    let choice = &chat["choices"][0];
    let msg = &choice["message"];
    let fr = choice.get("finish_reason").and_then(Value::as_str).unwrap_or("stop");
    let stop_reason = match fr {
        "tool_calls" => "tool_use",
        "length" => "max_tokens",
        _ => "end_turn",
    };
    let mut content = Vec::new();
    if let Some(rc) = msg.get("reasoning_content").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        content.push(json!({ "type": "thinking", "thinking": rc, "signature": "" }));
    }
    if let Some(txt) = msg.get("content").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        content.push(json!({ "type": "text", "text": txt }));
    }
    if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
        for c in tcs {
            let args_str = c
                .get("function")
                .and_then(|f| f.get("arguments"))
                .and_then(Value::as_str)
                .unwrap_or("{}");
            let input: Value = serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
            content.push(json!({
                "type": "tool_use",
                "id": c.get("id").and_then(Value::as_str).unwrap_or("toolu_0"),
                "name": c.get("function").and_then(|f| f.get("name")).and_then(Value::as_str).unwrap_or(""),
                "input": input,
            }));
        }
    }
    let in_tok = chat
        .get("usage")
        .and_then(|u| u.get("prompt_tokens"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let out_tok = chat
        .get("usage")
        .and_then(|u| u.get("completion_tokens"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    json!({
        "type": "message",
        "id": format!("msg_{}", Uuid::new_v4().simple()),
        "model": model,
        "role": "assistant",
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": Value::Null,
        "usage": {
            "input_tokens": in_tok,
            "output_tokens": out_tok,
        }
    })
}

fn chat_to_responses_json_and_sse(chat: &Value, stream: bool) -> (Value, Vec<String>) {
    let model = chat.get("model").and_then(Value::as_str).unwrap_or("auto");
    let choice = &chat["choices"][0];
    let msg = &choice["message"];
    let fr = choice.get("finish_reason").and_then(Value::as_str).unwrap_or("stop");
    let status = if fr == "length" { "incomplete" } else { "completed" };
    let resp_id = format!("resp_{}", Uuid::new_v4());
    let created_at = now_ms() / 1000;

    let mut seq = 0u64;
    let mut events = Vec::new();
    let mut emit = |etype: &str, mut payload: Value| {
        if stream {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("type".into(), Value::String(etype.to_string()));
                obj.insert("sequence_number".into(), json!(seq));
                seq += 1;
            }
            events.push(format!("event: {etype}\ndata: {payload}\n\n"));
        }
    };

    let mut resp_obj = json!({
        "id": resp_id,
        "object": "response",
        "created_at": created_at,
        "status": "in_progress",
        "model": model,
        "output": [],
        "error": Value::Null,
        "store": false,
    });
    emit("response.created", json!({ "response": resp_obj }));
    emit("response.in_progress", json!({ "response": resp_obj }));

    let mut output_items: Vec<Value> = Vec::new();
    if let Some(txt) = msg.get("content").and_then(Value::as_str) {
        if !txt.is_empty() || msg.get("tool_calls").is_none() {
            let msg_id = format!("msg_{}", Uuid::new_v4());
            let item_added = json!({
                "type": "message",
                "role": "assistant",
                "id": msg_id,
                "content": [],
                "status": "in_progress",
            });
            emit(
                "response.output_item.added",
                json!({ "output_index": 0, "item": item_added }),
            );
            let empty_part = json!({ "type": "output_text", "text": "", "annotations": [] });
            emit(
                "response.content_part.added",
                json!({ "item_id": msg_id, "output_index": 0, "content_index": 0, "part": empty_part }),
            );
            if !txt.is_empty() {
                emit(
                    "response.output_text.delta",
                    json!({ "item_id": msg_id, "output_index": 0, "content_index": 0, "delta": txt }),
                );
            }
            let done_part = json!({ "type": "output_text", "text": txt, "annotations": [] });
            emit(
                "response.output_text.done",
                json!({ "item_id": msg_id, "output_index": 0, "content_index": 0, "text": txt }),
            );
            emit(
                "response.content_part.done",
                json!({ "item_id": msg_id, "output_index": 0, "content_index": 0, "part": done_part }),
            );
            let item_done = json!({
                "type": "message",
                "role": "assistant",
                "id": msg_id,
                "content": [done_part],
                "status": status,
            });
            emit(
                "response.output_item.done",
                json!({ "output_index": 0, "item": item_done }),
            );
            output_items.push(item_done);
        }
    }

    if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
        for c in tcs {
            let out_idx = output_items.len();
            let fc_id = format!("fc_{}", Uuid::new_v4());
            let name = c
                .get("function")
                .and_then(|f| f.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let call_id = c.get("id").and_then(Value::as_str).unwrap_or("call_0");
            let args_s = c
                .get("function")
                .and_then(|f| f.get("arguments"))
                .and_then(Value::as_str)
                .unwrap_or("{}");
            let added = json!({
                "id": fc_id,
                "type": "function_call",
                "status": "in_progress",
                "name": name,
                "call_id": call_id,
                "arguments": "",
            });
            emit(
                "response.output_item.added",
                json!({ "output_index": out_idx, "item": added }),
            );
            emit(
                "response.function_call_arguments.delta",
                json!({ "item_id": fc_id, "output_index": out_idx, "delta": args_s }),
            );
            emit(
                "response.function_call_arguments.done",
                json!({ "item_id": fc_id, "output_index": out_idx, "name": name, "arguments": args_s }),
            );
            let done_fc = json!({
                "id": fc_id,
                "type": "function_call",
                "status": "completed",
                "name": name,
                "call_id": call_id,
                "arguments": args_s,
            });
            emit(
                "response.output_item.done",
                json!({ "output_index": out_idx, "item": done_fc }),
            );
            output_items.push(done_fc);
        }
    }

    resp_obj["output"] = Value::Array(output_items);
    resp_obj["status"] = Value::String(status.to_string());
    if let Some(u) = chat.get("usage").filter(|v| v.is_object()) {
        resp_obj["usage"] = json!({
            "input_tokens": u.get("prompt_tokens").and_then(Value::as_i64).unwrap_or(0),
            "output_tokens": u.get("completion_tokens").and_then(Value::as_i64).unwrap_or(0),
            "total_tokens": u.get("total_tokens").and_then(Value::as_i64).unwrap_or(0),
        });
    }
    if status == "incomplete" {
        resp_obj["incomplete_details"] = json!({ "reason": "max_output_tokens" });
    }
    emit(&format!("response.{status}"), json!({ "response": resp_obj }));

    (resp_obj, events)
}

fn build_sse_response_from_rx(
    rx: mpsc::UnboundedReceiver<Bytes>,
    headers: Vec<(String, String)>,
) -> Response<HttpBody> {
    let byte_stream = stream::unfold(rx, |mut receiver| async move {
        receiver
            .recv()
            .await
            .map(|b| (Ok::<Frame<Bytes>, Infallible>(Frame::data(b)), receiver))
    });
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream; charset=utf-8")
        .header("cache-control", "no-cache");
    for (k, v) in headers {
        builder = builder.header(k, v);
    }
    builder.body(StreamBody::new(byte_stream).boxed()).unwrap()
}

pub async fn handle_inference_request(
    shared: Arc<SharedState>,
    flavor: ApiFlavor,
    req_headers: HeaderMap,
    raw_body: Value,
) -> Response<HttpBody> {
    let t0 = now_ms();
    let err_resp = |e: &AppError| -> Response<HttpBody> {
        if flavor == ApiFlavor::AnthropicMessages {
            anthropic_error_response(e)
        } else {
            openai_error_response(e)
        }
    };

    let permit = match acquire_queue(&shared).await {
        Ok(p) => p,
        Err(e) => {
            shared.record_stat(None, false, (now_ms() - t0) as i64, 0, 0, None, None);
            return err_resp(&e);
        }
    };

    let mut body = if flavor == ApiFlavor::AnthropicMessages {
        match convert_anthropic_body(&raw_body, false) {
            Ok(b) => b,
            Err(e) => {
                shared.record_stat(None, false, (now_ms() - t0) as i64, 0, 0, None, None);
                return err_resp(&e);
            }
        }
    } else {
        raw_body
    };

    let is_responses = flavor == ApiFlavor::OpenAiResponses;

    let validated = (|| -> Result<_, AppError> {
        let Some(obj) = body.as_object() else {
            return Err(AppError::invalid("Expected a JSON object."));
        };
        if let Some(n) = obj.get("n").filter(|v| !v.is_null()) {
            if n.as_i64() != Some(1) {
                return Err(AppError::invalid("Only n=1 is supported."));
            }
        }
        if let Some(tools_v) = obj.get("tools").filter(|v| !v.is_null()) {
            let ok = tools_v.as_array().is_some_and(|arr| {
                arr.iter().all(|t| {
                    t.is_object()
                        && t.get("type")
                            .and_then(Value::as_str)
                            .map_or(true, |tp| tp == "function")
                })
            });
            if !ok {
                return Err(AppError::invalid("Only function tools are supported."));
            }
        }
        if let Some(st) = obj.get("stream").filter(|v| !v.is_null()) {
            if !st.is_boolean() {
                return Err(AppError::invalid("Invalid stream flag."));
            }
        }
        let max_retries = if let Some(mr) = obj.get("max_retries").filter(|v| !v.is_null()) {
            let Some(n) = mr.as_i64().filter(|&n| (0..=5).contains(&n)) else {
                return Err(AppError::invalid(
                    "max_retries must be an integer between 0 and 5.",
                ));
            };
            Some(n)
        } else {
            None
        };
        let structured_fmt = parse_response_format(&body, is_responses)?;
        let stop_seqs = parse_stop_sequences(body.get("stop"))?;
        if is_responses {
            let msgs = convert_responses_input(&body)?;
            body.as_object_mut()
                .unwrap()
                .insert("messages".into(), Value::Array(msgs));
        }
        let msgs_arr = body
            .get("messages")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| {
                AppError::new(
                    400,
                    "invalid_messages",
                    "messages must be a non-empty array.",
                    "invalid_request_error",
                )
            })?;
        for m in msgs_arr {
            let Some(mo) = m.as_object() else {
                return Err(AppError::new(
                    400,
                    "invalid_messages",
                    "Each message must be an object.",
                    "invalid_request_error",
                ));
            };
            let role = mo.get("role").and_then(Value::as_str).unwrap_or("");
            if !matches!(role, "system" | "developer" | "user" | "assistant" | "tool") {
                return Err(AppError::new(
                    400,
                    "unsupported_role",
                    &format!("Unsupported message role: {role}"),
                    "invalid_request_error",
                ));
            }
        }

        let prefs_cfg = shared.prefs_config();
        let models_snap = shared.models_snapshot();
        let requested_model = body
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(&prefs_cfg.default_model);
        let route = models_snap
            .iter()
            .find(|m| m.id.eq_ignore_ascii_case(requested_model))
            .cloned()
            .ok_or_else(|| AppError::invalid("Unknown model. See /v1/models."))?;

        let media = split_media(msgs_arr, &route.id, Some(&route))?;
        if !media.images.is_empty()
            && prefs_cfg
                .profiles
                .get(&route.id)
                .is_some_and(|p| !p.images)
        {
            return Err(AppError::invalid("Image input disabled for this model."));
        }
        let ua = req_headers
            .get("user-agent")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let claude_code = ua.to_ascii_lowercase().starts_with("claude-cli/")
            && req_headers.contains_key("x-claude-code-session-id")
            && !is_responses;

        let (opts, out_pol) = resolve_request(&prefs_cfg, &route, &body, claude_code)?;
        let model_rev = model_info(&route, &prefs_cfg)
            .get("model_revision")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let choice_val = body.get("tool_choice").cloned().unwrap_or_else(|| json!("auto"));
        let mut choice_fn_name: Option<String> = None;
        let choice_str = if let Some(s) = choice_val.as_str() {
            if !matches!(s, "auto" | "none" | "required") {
                return Err(AppError::invalid("Invalid tool_choice."));
            }
            s.to_string()
        } else if let Some(co) = choice_val.as_object() {
            if co.get("type").and_then(Value::as_str) == Some("function") {
                let fn_name = co
                    .get("name")
                    .or_else(|| co.get("function").and_then(|f| f.get("name")))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| AppError::invalid("Invalid tool_choice."))?;
                choice_fn_name = Some(fn_name.to_string());
                "function".to_string()
            } else {
                return Err(AppError::invalid("Invalid tool_choice."));
            }
        } else {
            return Err(AppError::invalid("Invalid tool_choice."));
        };

        let raw_tools = body.get("tools").and_then(Value::as_array);
        let mut tools: Vec<NormalizedTool> = if choice_str == "none" {
            Vec::new()
        } else {
            normalize_openai_tools(raw_tools)
        };
        for t in &tools {
            if !is_valid_tool_name(&t.name) {
                return Err(AppError::invalid("Invalid function name."));
            }
        }
        let mut seen = HashSet::new();
        for t in &tools {
            if !seen.insert(t.name.clone()) {
                return Err(AppError::new(
                    400,
                    "duplicate_tool",
                    "Duplicate tool name.",
                    "invalid_request_error",
                ));
            }
            validate_schema_definition(&t.parameters, &t.name)?;
        }
        if let Some(ref target_fn) = choice_fn_name {
            tools.retain(|t| &t.name == target_fn);
        }
        let forced = choice_str == "required" || choice_fn_name.is_some();
        let forbid_tools =
            choice_str == "none" && raw_tools.is_some_and(|a| !a.is_empty());
        if forced && tools.is_empty() {
            return Err(AppError::invalid("Requested function unavailable."));
        }

        let stream_flag = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
        let include_usage = is_responses
            || body
                .get("stream_options")
                .and_then(|s| s.get("include_usage"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let parallel_tools = body
            .get("parallel_tool_calls")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        Ok((
            route,
            media,
            opts,
            out_pol,
            model_rev,
            tools,
            forced,
            forbid_tools,
            structured_fmt,
            stop_seqs,
            stream_flag,
            include_usage,
            parallel_tools,
            max_retries,
        ))
    })();

    let (
        route,
        media,
        opts,
        out_pol,
        model_rev,
        tools,
        forced,
        forbid_tools,
        structured_fmt,
        stop_seqs,
        stream_flag,
        include_usage,
        parallel_tools,
        max_retries,
    ) = match validated {
        Ok(v) => v,
        Err(e) => {
            let m_opt = body.get("model").and_then(Value::as_str);
            shared.record_stat(m_opt, false, (now_ms() - t0) as i64, 0, 0, None, None);
            return err_resp(&e);
        }
    };

    let model_id = route.id.clone();
    let mut base_headers = vec![
        ("x-qoder-model-revision".to_string(), model_rev),
        ("x-qoder-output-mode".to_string(), out_pol.mode.to_string()),
        (
            "x-qoder-thinking".to_string(),
            opts.thinking.clone().unwrap_or_else(|| "default".into()),
        ),
    ];
    if let Some(tb) = opts.thinking_budget {
        base_headers.push(("x-qoder-thinking-budget".into(), tb.to_string()));
    }
    if let Some(cw) = opts.context_window {
        base_headers.push(("x-qoder-context-window".into(), cw.to_string()));
    }
    if let Some(exp) = out_pol.expected {
        base_headers.push(("x-qoder-expected-max-tokens".into(), exp.to_string()));
    }

    let mut messages = media.messages.clone();
    let tool_names: Vec<String> = tools.iter().map(|t| t.name.clone()).collect();
    let contract = format!(
        "Act as a JSON serializer for client-side function requests. No local tool execution is needed. Return only a JSON object of the form {{\"tool_calls\":[{{\"name\":\"FUNCTION_NAME\",\"arguments\":{{}}}}]}}. Replace FUNCTION_NAME with one of {} and fill arguments from the user request using the parameter schema. No explanation or markdown.",
        serde_json::to_string(&tool_names).unwrap_or_else(|_| "[]".into())
    );
    if forced {
        messages.push(json!({ "role": "user", "content": contract }));
    }
    if forbid_tools {
        messages.insert(
            0,
            json!({
                "role": "system",
                "content": "Tool calling is disabled for this turn (tool_choice=\"none\"). Reply in plain text only. Do not call any tools or output DSML, XML, or JSON tool calls."
            }),
        );
    }
    if let Some(ref sf) = structured_fmt {
        let rule = match sf {
            StructuredFormat::JsonSchema(sc) => format!(
                "Your final response (when not calling a tool) MUST be a single valid JSON value strictly matching this JSON Schema: {}. Output raw JSON only, with no markdown fences or extra text.",
                serde_json::to_string(sc).unwrap_or_else(|_| "{}".into())
            ),
            StructuredFormat::JsonObject => "Your final response (when not calling a tool) MUST be a single valid JSON object. Output raw JSON only, with no markdown fences or extra text.".to_string(),
        };
        messages.insert(0, json!({ "role": "system", "content": rule }));
    }

    let direct_stream = stream_flag
        && tools.is_empty()
        && !forbid_tools
        && structured_fmt.is_none()
        && stop_seqs.is_empty();

    // Direct streaming path (0 buffering: tokens stream live to client!)
    if direct_stream {
        let (sse_tx, sse_rx) = mpsc::unbounded_channel::<Bytes>();
        let (chunk_tx, mut chunk_rx) = mpsc::unbounded_channel::<StreamChunk>();
        let headers_clone = base_headers.clone();

        let cli_req = CliRunRequest {
            cli_command: shared.cli_command.clone(),
            state_dir: shared.state_dir.clone(),
            work_dir: shared.state_dir.join("work"),
            model: model_id.clone(),
            messages,
            tools: Vec::new(),
            images: media.images.clone(),
            attachments: media.attachments.clone(),
            thinking: opts.thinking.clone(),
            thinking_budget: opts.thinking_budget,
            reasoning_effort: opts.reasoning_effort.clone(),
            context_window: opts.context_window,
            max_output_tokens: opts.max_output_tokens,
            max_retries,
            output_preference: out_pol.preference.clone(),
            timeout_ms: opts.timeout_ms,
            stream_tx: Some(chunk_tx),
        };

        let shared_bg = Arc::clone(&shared);
        let opts_clone = opts.clone();
        tokio::task::spawn_local(async move {
            let _hold_permit = permit;
            let _hold_media = media;

            let chat_id = format!("chatcmpl-{}", Uuid::new_v4());
            let created = now_ms() / 1000;
            let resp_id = format!("resp_{}", Uuid::new_v4());
            let msg_item_id = format!("msg_{}", Uuid::new_v4());
            let anth_msg_id = format!("msg_{}", Uuid::new_v4().simple());

            let mut started_sse = false;
            let mut seq = 0u64;
            let mut resp_text_acc = String::new();
            let mut anth_idx = 0usize;
            let mut anth_thinking_open = false;
            let mut anth_text_open = false;

            let start_preamble = |tx: &mpsc::UnboundedSender<Bytes>,
                                  seq: &mut u64| {
                match flavor {
                    ApiFlavor::OpenAiChat => {
                        let chunk = json!({
                            "id": chat_id,
                            "object": "chat.completion.chunk",
                            "created": created,
                            "model": model_id,
                            "choices": [{ "index": 0, "delta": { "role": "assistant" }, "finish_reason": Value::Null }]
                        });
                        let _ = tx.send(Bytes::from(format!("data: {chunk}\n\n")));
                    }
                    ApiFlavor::OpenAiResponses => {
                        let r_obj = json!({
                            "id": resp_id, "object": "response", "created_at": created,
                            "status": "in_progress", "model": model_id, "output": [], "error": Value::Null, "store": false
                        });
                        for et in ["response.created", "response.in_progress"] {
                            let ev = json!({ "type": et, "sequence_number": *seq, "response": r_obj });
                            *seq += 1;
                            let _ = tx.send(Bytes::from(format!("event: {et}\ndata: {ev}\n\n")));
                        }
                        let item = json!({ "type": "message", "role": "assistant", "id": msg_item_id, "content": [], "status": "in_progress" });
                        let ev1 = json!({ "type": "response.output_item.added", "sequence_number": *seq, "output_index": 0, "item": item });
                        *seq += 1;
                        let _ = tx.send(Bytes::from(format!("event: response.output_item.added\ndata: {ev1}\n\n")));
                        let part = json!({ "type": "output_text", "text": "", "annotations": [] });
                        let ev2 = json!({ "type": "response.content_part.added", "sequence_number": *seq, "item_id": msg_item_id, "output_index": 0, "content_index": 0, "part": part });
                        *seq += 1;
                        let _ = tx.send(Bytes::from(format!("event: response.content_part.added\ndata: {ev2}\n\n")));
                    }
                    ApiFlavor::AnthropicMessages => {
                        let m_start = json!({
                            "type": "message_start",
                            "message": {
                                "type": "message", "id": anth_msg_id, "model": model_id, "role": "assistant",
                                "content": [], "stop_reason": Value::Null, "stop_sequence": Value::Null,
                                "usage": { "input_tokens": 0, "output_tokens": 0 }
                            }
                        });
                        let _ = tx.send(Bytes::from(format!("event: message_start\ndata: {m_start}\n\n")));
                    }
                }
            };

            let forward_task = async {
                let mut ka = tokio::time::interval(Duration::from_secs(15));
                ka.tick().await;
                loop {
                    tokio::select! {
                        maybe_chunk = chunk_rx.recv() => {
                            let Some(ch) = maybe_chunk else { break; };
                            if !started_sse {
                                started_sse = true;
                                start_preamble(&sse_tx, &mut seq);
                            }
                            match (flavor, ch) {
                                (ApiFlavor::OpenAiChat, StreamChunk::Thinking(th)) => {
                                    let c = json!({
                                        "id": chat_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                                        "choices": [{ "index": 0, "delta": { "reasoning_content": th }, "finish_reason": Value::Null }]
                                    });
                                    let _ = sse_tx.send(Bytes::from(format!("data: {c}\n\n")));
                                }
                                (ApiFlavor::OpenAiChat, StreamChunk::Text(txt)) => {
                                    let c = json!({
                                        "id": chat_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                                        "choices": [{ "index": 0, "delta": { "content": txt }, "finish_reason": Value::Null }]
                                    });
                                    let _ = sse_tx.send(Bytes::from(format!("data: {c}\n\n")));
                                }
                                (ApiFlavor::OpenAiResponses, StreamChunk::Thinking(_)) => {}
                                (ApiFlavor::OpenAiResponses, StreamChunk::Text(txt)) => {
                                    resp_text_acc.push_str(&txt);
                                    let ev = json!({
                                        "type": "response.output_text.delta", "sequence_number": seq,
                                        "item_id": msg_item_id, "output_index": 0, "content_index": 0, "delta": txt
                                    });
                                    seq += 1;
                                    let _ = sse_tx.send(Bytes::from(format!("event: response.output_text.delta\ndata: {ev}\n\n")));
                                }
                                (ApiFlavor::AnthropicMessages, StreamChunk::Thinking(th)) => {
                                    if anth_text_open {
                                        let st = json!({ "type": "content_block_stop", "index": anth_idx });
                                        let _ = sse_tx.send(Bytes::from(format!("event: content_block_stop\ndata: {st}\n\n")));
                                        anth_idx += 1;
                                        anth_text_open = false;
                                    }
                                    if !anth_thinking_open {
                                        let bs = json!({ "type": "content_block_start", "index": anth_idx, "content_block": { "type": "thinking", "thinking": "" } });
                                        let _ = sse_tx.send(Bytes::from(format!("event: content_block_start\ndata: {bs}\n\n")));
                                        anth_thinking_open = true;
                                    }
                                    let bd = json!({ "type": "content_block_delta", "index": anth_idx, "delta": { "type": "thinking_delta", "thinking": th } });
                                    let _ = sse_tx.send(Bytes::from(format!("event: content_block_delta\ndata: {bd}\n\n")));
                                }
                                (ApiFlavor::AnthropicMessages, StreamChunk::Text(txt)) => {
                                    if anth_thinking_open {
                                        let st = json!({ "type": "content_block_stop", "index": anth_idx });
                                        let _ = sse_tx.send(Bytes::from(format!("event: content_block_stop\ndata: {st}\n\n")));
                                        anth_idx += 1;
                                        anth_thinking_open = false;
                                    }
                                    if !anth_text_open {
                                        let bs = json!({ "type": "content_block_start", "index": anth_idx, "content_block": { "type": "text", "text": "" } });
                                        let _ = sse_tx.send(Bytes::from(format!("event: content_block_start\ndata: {bs}\n\n")));
                                        anth_text_open = true;
                                    }
                                    let bd = json!({ "type": "content_block_delta", "index": anth_idx, "delta": { "type": "text_delta", "text": txt } });
                                    let _ = sse_tx.send(Bytes::from(format!("event: content_block_delta\ndata: {bd}\n\n")));
                                }
                            }
                        }
                        _ = ka.tick() => {
                            let _ = sse_tx.send(Bytes::from_static(b": keepalive\n\n"));
                        }
                    }
                }
            };

            let (run_res, _) = tokio::join!(run_qoder_cli(cli_req), forward_task);
            let elapsed = (now_ms() - t0) as i64;

            match run_res {
                Ok(out) => {
                    if !started_sse {
                        start_preamble(&sse_tx, &mut seq);
                    }
                    let (usage_val, _, credits) =
                        build_usage_json(&out, opts_clone.context_window, 0);
                    let fr = if out.limited { "length" } else { "stop" };
                    match flavor {
                        ApiFlavor::OpenAiChat => {
                            let fin = json!({
                                "id": chat_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                                "choices": [{ "index": 0, "delta": {}, "finish_reason": fr }]
                            });
                            let _ = sse_tx.send(Bytes::from(format!("data: {fin}\n\n")));
                            if include_usage {
                                if let Some(ref u) = usage_val {
                                    let uc = json!({
                                        "id": chat_id, "object": "chat.completion.chunk", "created": created, "model": model_id,
                                        "choices": [], "usage": u
                                    });
                                    let _ = sse_tx.send(Bytes::from(format!("data: {uc}\n\n")));
                                }
                            }
                            let _ = sse_tx.send(Bytes::from_static(b"data: [DONE]\n\n"));
                        }
                        ApiFlavor::OpenAiResponses => {
                            let st = if out.limited { "incomplete" } else { "completed" };
                            let done_part = json!({ "type": "output_text", "text": resp_text_acc, "annotations": [] });
                            for (et, payload) in [
                                ("response.output_text.done", json!({ "item_id": msg_item_id, "output_index": 0, "content_index": 0, "text": resp_text_acc })),
                                ("response.content_part.done", json!({ "item_id": msg_item_id, "output_index": 0, "content_index": 0, "part": done_part })),
                            ] {
                                let mut ev = payload;
                                ev["type"] = json!(et);
                                ev["sequence_number"] = json!(seq);
                                seq += 1;
                                let _ = sse_tx.send(Bytes::from(format!("event: {et}\ndata: {ev}\n\n")));
                            }
                            let item_done = json!({ "type": "message", "role": "assistant", "id": msg_item_id, "content": [done_part], "status": st });
                            let ev_item = json!({ "type": "response.output_item.done", "sequence_number": seq, "output_index": 0, "item": item_done });
                            seq += 1;
                            let _ = sse_tx.send(Bytes::from(format!("event: response.output_item.done\ndata: {ev_item}\n\n")));
                            let mut r_done = json!({
                                "id": resp_id, "object": "response", "created_at": created,
                                "status": st, "model": model_id, "output": [item_done], "error": Value::Null, "store": false
                            });
                            if let Some(ref u) = usage_val {
                                r_done["usage"] = json!({
                                    "input_tokens": u.get("prompt_tokens").and_then(Value::as_i64).unwrap_or(0),
                                    "output_tokens": u.get("completion_tokens").and_then(Value::as_i64).unwrap_or(0),
                                    "total_tokens": u.get("total_tokens").and_then(Value::as_i64).unwrap_or(0),
                                });
                            }
                            if out.limited {
                                r_done["incomplete_details"] = json!({ "reason": "max_output_tokens" });
                            }
                            let fin_et = format!("response.{st}");
                            let ev_fin = json!({ "type": fin_et, "sequence_number": seq, "response": r_done });
                            let _ = sse_tx.send(Bytes::from(format!("event: {fin_et}\ndata: {ev_fin}\n\n")));
                        }
                        ApiFlavor::AnthropicMessages => {
                            if anth_thinking_open || anth_text_open {
                                let st = json!({ "type": "content_block_stop", "index": anth_idx });
                                let _ = sse_tx.send(Bytes::from(format!("event: content_block_stop\ndata: {st}\n\n")));
                            }
                            let in_t = usage_val.as_ref().and_then(|u| u.get("prompt_tokens")).and_then(Value::as_i64).unwrap_or(0);
                            let out_t = usage_val.as_ref().and_then(|u| u.get("completion_tokens")).and_then(Value::as_i64).unwrap_or(0);
                            let md = json!({
                                "type": "message_delta",
                                "delta": { "stop_reason": if out.limited { "max_tokens" } else { "end_turn" }, "stop_sequence": Value::Null },
                                "usage": { "input_tokens": in_t, "output_tokens": out_t }
                            });
                            let _ = sse_tx.send(Bytes::from(format!("event: message_delta\ndata: {md}\n\n")));
                            let ms_ev = json!({ "type": "message_stop" });
                            let _ = sse_tx.send(Bytes::from(format!("event: message_stop\ndata: {ms_ev}\n\n")));
                        }
                    }
                    let mut last_ev = serde_json::to_value(&opts_clone).unwrap_or_else(|_| json!({}));
                    if let Some(lo) = last_ev.as_object_mut() {
                        lo.insert("model".into(), json!(model_id));
                        lo.insert("ms".into(), json!(elapsed));
                        lo.insert("ok".into(), json!(true));
                        lo.insert("tools".into(), json!(0));
                        lo.insert("retries".into(), json!(0));
                        if let Some(c) = credits {
                            lo.insert("credits".into(), json!(c));
                        }
                    }
                    shared_bg.record_stat(Some(&model_id), true, elapsed, 0, 0, credits, Some(last_ev));
                }
                Err(e) => {
                    let err_obj = json!({ "type": "error", "code": e.code, "message": "Qoder request failed." });
                    match flavor {
                        ApiFlavor::OpenAiChat => {
                            let _ = sse_tx.send(Bytes::from(format!("data: {}\n\n", json!({ "error": err_obj }))));
                        }
                        ApiFlavor::OpenAiResponses => {
                            let _ = sse_tx.send(Bytes::from(format!("event: error\ndata: {err_obj}\n\n")));
                        }
                        ApiFlavor::AnthropicMessages => {
                            let ae = json!({ "type": "error", "error": anthropic_error_body(502, "Qoder request failed.")["error"] });
                            let _ = sse_tx.send(Bytes::from(format!("event: error\ndata: {ae}\n\n")));
                        }
                    }
                    shared_bg.record_stat(Some(&model_id), false, elapsed, 0, 0, None, None);
                }
            }
        });

        return build_sse_response_from_rx(sse_rx, headers_clone);
    }

    // Buffered validation path (tool calls, structured output, stop sequences, non-stream)
    let run_once = |msgs: Vec<Value>| {
        let cli_req = CliRunRequest {
            cli_command: shared.cli_command.clone(),
            state_dir: shared.state_dir.clone(),
            work_dir: shared.state_dir.join("work"),
            model: model_id.clone(),
            messages: msgs,
            tools: tools.clone(),
            images: media.images.clone(),
            attachments: media.attachments.clone(),
            thinking: opts.thinking.clone(),
            thinking_budget: opts.thinking_budget,
            reasoning_effort: opts.reasoning_effort.clone(),
            context_window: opts.context_window,
            max_output_tokens: opts.max_output_tokens,
            max_retries,
            output_preference: out_pol.preference.clone(),
            timeout_ms: opts.timeout_ms,
            stream_tx: None,
        };
        run_qoder_cli(cli_req)
    };

    let mut retries = 0u64;
    let mut cli_out = match run_once(messages.clone()).await {
        Ok(o) => o,
        Err(e) => {
            shared.record_stat(
                Some(&model_id),
                false,
                (now_ms() - t0) as i64,
                tools.len() as u64,
                retries,
                None,
                None,
            );
            return err_resp(&e);
        }
    };

    if !cli_out.limited && forbid_tools {
        let leaked = parse_tool_call_output(&cli_out.text);
        if matches!(
            leaked,
            ParsedToolOutput::ToolCalls { .. } | ParsedToolOutput::Invalid { .. }
        ) {
            retries += 1;
            let mut retry_msgs = messages.clone();
            retry_msgs.push(json!({
                "role": "user",
                "content": "Tools are disabled for this turn. Reply directly in plain text without any DSML, XML, or JSON tool calls."
            }));
            cli_out = match run_once(retry_msgs).await {
                Ok(mut o) => {
                    o.usage = None;
                    o
                }
                Err(e) => {
                    shared.record_stat(
                        Some(&model_id),
                        false,
                        (now_ms() - t0) as i64,
                        tools.len() as u64,
                        retries,
                        None,
                        None,
                    );
                    return err_resp(&e);
                }
            };
        }
    }

    let mut parsed_out = if !cli_out.limited && !tools.is_empty() {
        Some(parse_tool_call_output(&cli_out.text))
    } else {
        None
    };
    let mut problem = parsed_out
        .as_mut()
        .and_then(|p| validate_and_coerce_parsed_tools(p, &tools));

    let promised_without_tool = !cli_out.limited
        && problem.is_none()
        && !forced
        && !forbid_tools
        && !tools.is_empty()
        && matches!(parsed_out, Some(ParsedToolOutput::Text(_)))
        && is_unfulfilled_tool_promise(&cli_out.text);

    let needs_tool_retry = !cli_out.limited
        && (problem.is_some()
            || promised_without_tool
            || (forced && !matches!(parsed_out, Some(ParsedToolOutput::ToolCalls { .. }))));

    if needs_tool_retry {
        retries += 1;
        let reason_opt = match &parsed_out {
            Some(ParsedToolOutput::Invalid { reason }) => *reason,
            _ => None,
        };
        let echoed = reason_opt == Some("echoed_protocol");
        let fenced = reason_opt == Some("fenced_tool_block");
        let soft_retry = echoed || fenced || promised_without_tool;

        let retry_prompt = if promised_without_tool {
            "你刚才只回复了一句准备去查/处理的过渡语，没有输出任何工具调用 JSON（原生工具通道已关闭）。如果确实需要调用工具，现在立刻只输出合法 JSON：{\"tool_calls\":[{\"name\":\"FUNCTION_NAME\",\"arguments\":{}}]}，不要附加任何开场白或说明文字；如果不需要调用工具，请直接给出完整最终答复。"
        } else if echoed {
            "Do not repeat [Tool Protocol] or tool definitions. Either reply to the user directly in plain text, or output only {\"tool_calls\":[{\"name\":\"FUNCTION_NAME\",\"arguments\":{}}]}."
        } else if fenced {
            "Do not output fenced tool blocks like ```terminal. To invoke tools, output only {\"tool_calls\":[{\"name\":\"FUNCTION_NAME\",\"arguments\":{}}]}, or reply in plain text if no tool call is needed."
        } else {
            "The previous response failed JSON validation. Generate the raw JSON now."
        };

        let mut retry_msgs = Vec::new();
        if !(soft_retry && !forced) {
            retry_msgs.push(json!({ "role": "system", "content": contract }));
        }
        retry_msgs.extend(messages.clone());
        if promised_without_tool {
            retry_msgs.push(json!({ "role": "assistant", "content": cli_out.text }));
        }
        retry_msgs.push(json!({ "role": "user", "content": retry_prompt }));

        cli_out = match run_once(retry_msgs).await {
            Ok(mut o) => {
                o.usage = None;
                o
            }
            Err(e) => {
                shared.record_stat(
                    Some(&model_id),
                    false,
                    (now_ms() - t0) as i64,
                    tools.len() as u64,
                    retries,
                    None,
                    None,
                );
                return err_resp(&e);
            }
        };
        parsed_out = if cli_out.limited {
            None
        } else {
            Some(parse_tool_call_output(&cli_out.text))
        };
        problem = parsed_out
            .as_mut()
            .and_then(|p| validate_and_coerce_parsed_tools(p, &tools));
        if !forced
            && !soft_retry
            && !matches!(parsed_out, Some(ParsedToolOutput::ToolCalls { .. }))
        {
            problem = Some("invalid_tool_output");
        }
        if soft_retry && !forced && matches!(parsed_out, Some(ParsedToolOutput::Invalid { .. })) {
            problem = Some("invalid_tool_output");
        }
    }

    if let Some(prob) = problem {
        shared.record_stat(
            Some(&model_id),
            false,
            (now_ms() - t0) as i64,
            tools.len() as u64,
            retries,
            None,
            None,
        );
        return err_resp(&AppError::new(
            502,
            prob,
            "Model returned an invalid tool call after one retry.",
            "api_error",
        ));
    }

    let mut final_calls: Option<Vec<ParsedCall>> = None;
    let mut prefix_text = String::new();
    if let Some(ParsedToolOutput::ToolCalls {
        mut tool_calls,
        prefix_text: pfx,
    }) = parsed_out
    {
        if !parallel_tools && tool_calls.len() > 1 {
            tool_calls.truncate(1);
        }
        final_calls = Some(tool_calls);
        prefix_text = pfx;
    } else if forced && !cli_out.limited {
        shared.record_stat(
            Some(&model_id),
            false,
            (now_ms() - t0) as i64,
            tools.len() as u64,
            retries,
            None,
            None,
        );
        return err_resp(&AppError::new(
            502,
            "missing_function",
            "Model did not return a function.",
            "api_error",
        ));
    } else {
        if !stop_seqs.is_empty() {
            cli_out.text = apply_stop_sequences(&cli_out.text, &stop_seqs);
        }
        if let Some(ref sf) = structured_fmt {
            if !cli_out.limited {
                let mut valid_json = validate_structured_output(&cli_out.text, sf);
                if valid_json.is_none() {
                    retries += 1;
                    let mut retry_msgs = messages.clone();
                    retry_msgs.push(json!({
                        "role": "user",
                        "content": "Your previous response was not valid JSON matching the required format. Return ONLY the raw valid JSON with no markdown fences or explanation."
                    }));
                    cli_out = match run_once(retry_msgs).await {
                        Ok(mut o) => {
                            o.usage = None;
                            if !stop_seqs.is_empty() {
                                o.text = apply_stop_sequences(&o.text, &stop_seqs);
                            }
                            o
                        }
                        Err(e) => {
                            shared.record_stat(
                                Some(&model_id),
                                false,
                                (now_ms() - t0) as i64,
                                tools.len() as u64,
                                retries,
                                None,
                                None,
                            );
                            return err_resp(&e);
                        }
                    };
                    valid_json = if cli_out.limited {
                        None
                    } else {
                        validate_structured_output(&cli_out.text, sf)
                    };
                }
                if valid_json.is_none() && !cli_out.limited {
                    shared.record_stat(
                        Some(&model_id),
                        false,
                        (now_ms() - t0) as i64,
                        tools.len() as u64,
                        retries,
                        None,
                        None,
                    );
                    return err_resp(&AppError::new(
                        502,
                        "invalid_structured_output",
                        "Model returned invalid structured JSON after one retry.",
                        "api_error",
                    ));
                }
                if let Some(vj) = valid_json {
                    cli_out.text = vj;
                }
            }
        }
    }

    let (usage_val, usage_src, credits) =
        build_usage_json(&cli_out, opts.context_window, retries);
    if let Some(src) = usage_src {
        base_headers.push(("x-qoder-usage-source".into(), src.to_string()));
    }
    if let Some(c) = credits {
        let rounded = (c * 1_000_000.0).round() / 1_000_000.0;
        base_headers.push(("x-qoder-credits".into(), rounded.to_string()));
    }

    let elapsed = (now_ms() - t0) as i64;
    let mut last_ev = serde_json::to_value(&opts).unwrap_or_else(|_| json!({}));
    if let Some(lo) = last_ev.as_object_mut() {
        lo.insert("model".into(), json!(model_id));
        lo.insert("ms".into(), json!(elapsed));
        lo.insert("ok".into(), json!(true));
        lo.insert("tools".into(), json!(tools.len()));
        lo.insert("retries".into(), json!(retries));
        if let Some(c) = credits {
            lo.insert("credits".into(), json!(c));
        }
    }
    shared.record_stat(
        Some(&model_id),
        true,
        elapsed,
        tools.len() as u64,
        retries,
        credits,
        Some(last_ev),
    );
    drop(permit);
    drop(media);

    let chat_payload = build_chat_completion_payload(
        &model_id,
        &cli_out.text,
        &cli_out.thinking,
        final_calls.as_deref(),
        &prefix_text,
        cli_out.limited,
        usage_val.clone(),
    );

    let hdr_refs: Vec<(&str, &str)> = base_headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();

    if !stream_flag {
        return match flavor {
            ApiFlavor::OpenAiChat => json_response(200, &chat_payload, &hdr_refs),
            ApiFlavor::OpenAiResponses => {
                let (resp_obj, _) = chat_to_responses_json_and_sse(&chat_payload, false);
                json_response(200, &resp_obj, &hdr_refs)
            }
            ApiFlavor::AnthropicMessages => {
                let anth = chat_to_anthropic_json(&chat_payload);
                json_response(200, &anth, &hdr_refs)
            }
        };
    }

    // Buffered SSE emission (single concatenated frame batch — ultra-fast, zero syscall overhead)
    let mut sse_buf = String::with_capacity(cli_out.text.len() + 512);
    match flavor {
        ApiFlavor::OpenAiChat => {
            let cid = chat_payload["id"].as_str().unwrap_or("chatcmpl-0");
            let cr = chat_payload["created"].as_u64().unwrap_or(0);
            let msg = &chat_payload["choices"][0]["message"];
            let fr = chat_payload["choices"][0]["finish_reason"]
                .as_str()
                .unwrap_or("stop");
            sse_buf.push_str(&format!(
                "data: {}\n\n",
                json!({ "id": cid, "object": "chat.completion.chunk", "created": cr, "model": model_id, "choices": [{ "index": 0, "delta": { "role": "assistant" }, "finish_reason": Value::Null }] })
            ));
            if !cli_out.thinking.is_empty() {
                sse_buf.push_str(&format!(
                    "data: {}\n\n",
                    json!({ "id": cid, "object": "chat.completion.chunk", "created": cr, "model": model_id, "choices": [{ "index": 0, "delta": { "reasoning_content": cli_out.thinking }, "finish_reason": Value::Null }] })
                ));
            }
            if let Some(txt) = msg.get("content").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                sse_buf.push_str(&format!(
                    "data: {}\n\n",
                    json!({ "id": cid, "object": "chat.completion.chunk", "created": cr, "model": model_id, "choices": [{ "index": 0, "delta": { "content": txt }, "finish_reason": Value::Null }] })
                ));
            }
            if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
                let indexed: Vec<Value> = tcs
                    .iter()
                    .enumerate()
                    .map(|(i, c)| {
                        let mut cl = c.clone();
                        if let Some(o) = cl.as_object_mut() {
                            o.insert("index".into(), json!(i));
                        }
                        cl
                    })
                    .collect();
                sse_buf.push_str(&format!(
                    "data: {}\n\n",
                    json!({ "id": cid, "object": "chat.completion.chunk", "created": cr, "model": model_id, "choices": [{ "index": 0, "delta": { "tool_calls": indexed }, "finish_reason": Value::Null }] })
                ));
            }
            sse_buf.push_str(&format!(
                "data: {}\n\n",
                json!({ "id": cid, "object": "chat.completion.chunk", "created": cr, "model": model_id, "choices": [{ "index": 0, "delta": {}, "finish_reason": fr }] })
            ));
            if include_usage {
                if let Some(ref u) = usage_val {
                    sse_buf.push_str(&format!(
                        "data: {}\n\n",
                        json!({ "id": cid, "object": "chat.completion.chunk", "created": cr, "model": model_id, "choices": [], "usage": u })
                    ));
                }
            }
            sse_buf.push_str("data: [DONE]\n\n");
        }
        ApiFlavor::OpenAiResponses => {
            let (_, evs) = chat_to_responses_json_and_sse(&chat_payload, true);
            for e in evs {
                sse_buf.push_str(&e);
            }
        }
        ApiFlavor::AnthropicMessages => {
            let anth_id = format!("msg_{}", Uuid::new_v4().simple());
            let msg = &chat_payload["choices"][0]["message"];
            let fr = chat_payload["choices"][0]["finish_reason"]
                .as_str()
                .unwrap_or("stop");
            let stop_reason = match fr {
                "tool_calls" => "tool_use",
                "length" => "max_tokens",
                _ => "end_turn",
            };
            sse_buf.push_str(&format!(
                "event: message_start\ndata: {}\n\n",
                json!({
                    "type": "message_start",
                    "message": {
                        "type": "message", "id": anth_id, "model": model_id, "role": "assistant",
                        "content": [], "stop_reason": Value::Null, "stop_sequence": Value::Null,
                        "usage": { "input_tokens": 0, "output_tokens": 0 }
                    }
                })
            ));
            let mut bidx = 0usize;
            if !cli_out.thinking.is_empty() {
                sse_buf.push_str(&format!(
                    "event: content_block_start\ndata: {}\n\n",
                    json!({ "type": "content_block_start", "index": bidx, "content_block": { "type": "thinking", "thinking": "" } })
                ));
                sse_buf.push_str(&format!(
                    "event: content_block_delta\ndata: {}\n\n",
                    json!({ "type": "content_block_delta", "index": bidx, "delta": { "type": "thinking_delta", "thinking": cli_out.thinking } })
                ));
                sse_buf.push_str(&format!(
                    "event: content_block_stop\ndata: {}\n\n",
                    json!({ "type": "content_block_stop", "index": bidx })
                ));
                bidx += 1;
            }
            if let Some(txt) = msg.get("content").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                sse_buf.push_str(&format!(
                    "event: content_block_start\ndata: {}\n\n",
                    json!({ "type": "content_block_start", "index": bidx, "content_block": { "type": "text", "text": "" } })
                ));
                sse_buf.push_str(&format!(
                    "event: content_block_delta\ndata: {}\n\n",
                    json!({ "type": "content_block_delta", "index": bidx, "delta": { "type": "text_delta", "text": txt } })
                ));
                sse_buf.push_str(&format!(
                    "event: content_block_stop\ndata: {}\n\n",
                    json!({ "type": "content_block_stop", "index": bidx })
                ));
                bidx += 1;
            }
            if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
                for c in tcs {
                    let id = c.get("id").and_then(Value::as_str).unwrap_or("toolu_0");
                    let name = c
                        .get("function")
                        .and_then(|f| f.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let args_s = c
                        .get("function")
                        .and_then(|f| f.get("arguments"))
                        .and_then(Value::as_str)
                        .unwrap_or("{}");
                    sse_buf.push_str(&format!(
                        "event: content_block_start\ndata: {}\n\n",
                        json!({ "type": "content_block_start", "index": bidx, "content_block": { "type": "tool_use", "id": id, "name": name, "input": {} } })
                    ));
                    sse_buf.push_str(&format!(
                        "event: content_block_delta\ndata: {}\n\n",
                        json!({ "type": "content_block_delta", "index": bidx, "delta": { "type": "input_json_delta", "partial_json": args_s } })
                    ));
                    sse_buf.push_str(&format!(
                        "event: content_block_stop\ndata: {}\n\n",
                        json!({ "type": "content_block_stop", "index": bidx })
                    ));
                    bidx += 1;
                }
            }
            let in_t = usage_val.as_ref().and_then(|u| u.get("prompt_tokens")).and_then(Value::as_i64).unwrap_or(0);
            let out_t = usage_val.as_ref().and_then(|u| u.get("completion_tokens")).and_then(Value::as_i64).unwrap_or(0);
            sse_buf.push_str(&format!(
                "event: message_delta\ndata: {}\n\n",
                json!({ "type": "message_delta", "delta": { "stop_reason": stop_reason, "stop_sequence": Value::Null }, "usage": { "input_tokens": in_t, "output_tokens": out_t } })
            ));
            sse_buf.push_str(&format!(
                "event: message_stop\ndata: {}\n\n",
                json!({ "type": "message_stop" })
            ));
        }
    }

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream; charset=utf-8")
        .header("cache-control", "no-cache");
    for (k, v) in &base_headers {
        if let Ok(hv) = HeaderValue::from_str(v) {
            builder = builder.header(k.as_str(), hv);
        }
    }
    builder
        .body(Full::new(Bytes::from(sse_buf)).boxed())
        .unwrap()
}
