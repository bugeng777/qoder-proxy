mod cli_runner;
mod compat;
mod media;
mod ops;
mod protocols;
mod state;
mod tool_parser;

use bytes::Bytes;
use http::{Method, Request, Response};
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::process::Command;
use tokio::sync::Notify;

use crate::compat::{build_compat_bundle, ChatCommandController};
use crate::media::accepts_images;
use crate::ops::{
    apply_capabilities_to_models, now_iso, now_ms, AutoProber, CliStatusController, ModelStatsStore,
};
use crate::protocols::{
    anthropic_error_response, empty_response, handle_anthropic_count_tokens,
    handle_inference_request, json_bytes_response, json_response, openai_error_response, ApiFlavor,
    HttpBody,
};
use crate::state::{
    atomic_write_json, constant_time_eq, context_options, default_static_models, model_info,
    output_policy, validate_preferences, AppError, ModelEntry, PreferencesConfig, RequestQueue,
};

const MAX_BODY_BYTES: usize = 20 * 1024 * 1024;

#[derive(Clone)]
pub struct CachedCatalog {
    pub described: Arc<Vec<Value>>,
    pub models_list_bytes: Bytes,
    pub compat_base: Value,
    pub compat_etag: String,
}

pub struct SharedState {
    pub api_key: String,
    pub state_dir: PathBuf,
    pub repo_root: PathBuf,
    pub cli_command: PathBuf,
    pub prefs_file: PathBuf,
    pub models_cache_file: PathBuf,
    pub prefs: Mutex<PreferencesConfig>,
    pub models: Mutex<Vec<ModelEntry>>,
    pub catalog_cache: Mutex<Option<CachedCatalog>>,
    pub queue: Mutex<RequestQueue>,
    pub stats: Mutex<ModelStatsStore>,
    pub chat_commands: ChatCommandController,
    pub prober: Arc<AutoProber>,
    pub cli_status: CliStatusController,
    pub menu_notify: Notify,
    pub menu_window_open: AtomicBool,
}

impl SharedState {
    pub fn prefs_config(&self) -> PreferencesConfig {
        self.prefs.lock().unwrap().clone()
    }

    pub fn models_snapshot(&self) -> Vec<ModelEntry> {
        self.models.lock().unwrap().clone()
    }

    pub fn invalidate_catalog_cache(&self) {
        *self.catalog_cache.lock().unwrap() = None;
    }

    pub fn cached_catalog(&self) -> CachedCatalog {
        if let Some(c) = self.catalog_cache.lock().unwrap().clone() {
            return c;
        }
        let cfg = self.prefs_config();
        let raw = self.models_snapshot();
        let desc: Vec<Value> = raw.iter().map(|m| model_info(m, &cfg)).collect();
        let models_payload = json!({ "object": "list", "data": &desc });
        let models_list_bytes =
            Bytes::from(serde_json::to_vec(&models_payload).unwrap_or_else(|_| b"{}".to_vec()));
        let compat_base = build_compat_bundle(&raw, &desc, None);
        let compat_etag = format!(
            "\"{}\"",
            compat_base
                .get("revision")
                .and_then(Value::as_str)
                .unwrap_or("")
        );
        let built = CachedCatalog {
            described: Arc::new(desc),
            models_list_bytes,
            compat_base,
            compat_etag,
        };
        *self.catalog_cache.lock().unwrap() = Some(built.clone());
        built
    }

    pub fn described_models(&self) -> (Vec<ModelEntry>, Vec<Value>) {
        let raw = self.models_snapshot();
        let cat = self.cached_catalog();
        (raw, (*cat.described).clone())
    }

    pub fn record_stat(
        &self,
        model: Option<&str>,
        ok: bool,
        ms: i64,
        tools: u64,
        retries: u64,
        credits: Option<f64>,
        last_details: Option<Value>,
    ) {
        self.stats
            .lock()
            .unwrap()
            .record_request(model, ok, ms, tools, retries, credits, last_details);
        // Only wake the menu bar UI on every request when the Preferences window is visible!
        if self.menu_window_open.load(Ordering::Relaxed) {
            self.menu_notify.notify_one();
        }
    }

    pub fn save_preferences(&self, next_raw: PreferencesConfig) -> Result<(), AppError> {
        let models = self.models_snapshot();
        let cur_default = self.prefs.lock().unwrap().default_model.clone();
        let validated = validate_preferences(&next_raw, Some(&cur_default), &models)?;
        atomic_write_json(&self.prefs_file, &validated)
            .map_err(|_| AppError::invalid("设置保存失败，请检查配置文件"))?;
        let new_conc = validated.concurrency;
        *self.prefs.lock().unwrap() = validated;
        self.invalidate_catalog_cache();
        self.queue.lock().unwrap().drain(new_conc);
        self.menu_notify.notify_one();
        Ok(())
    }

    pub fn build_menu_snapshot(&self, extra: Option<Value>) -> Value {
        let cfg = self.prefs_config();
        let models_raw = self.models_snapshot();
        let models: Vec<Value> = models_raw
            .iter()
            .map(|m| {
                let cap = m.capabilities.as_ref();
                json!({
                    "id": m.id,
                    "vision": accepts_images(&m.id, Some(m)),
                    "contextWindows": context_options(m),
                    "outputOptions": output_policy(m, None).options,
                    "category": cap.and_then(|c| c.category.clone()),
                    "summary": cap.and_then(|c| c.summary.clone()),
                    "reasoning": cap.and_then(|c| c.reasoning),
                    "thinkingControllable": cap.and_then(|c| c.thinking_controllable),
                    "internalKey": cap.and_then(|c| c.internal_key.clone()),
                    "toolFormat": cap.and_then(|c| c.tool_format.clone()),
                    "latencyMs": cap.and_then(|c| c.latency_ms),
                    "probedAt": m.probed_at,
                })
            })
            .collect();
        let (active, waiting) = {
            let q = self.queue.lock().unwrap();
            (q.active, q.waiting.len())
        };
        let stats = self.stats.lock().unwrap().snapshot(active, waiting);
        let probe = self.prober.get_status();
        let cli_st = self.cli_status.cached();

        let mut snap = json!({
            "models": models,
            "config": cfg,
            "stats": stats,
            "probe": probe,
            "cliStatus": cli_st,
            "saved": false,
        });
        if let Some(Value::Object(ex)) = extra {
            if let Some(obj) = snap.as_object_mut() {
                for (k, v) in ex {
                    obj.insert(k, v);
                }
            }
        }
        snap
    }
}

fn load_model_cache(cache_file: &Path) -> Option<Vec<ModelEntry>> {
    let raw = fs::read_to_string(cache_file).ok()?;
    let parsed: Vec<ModelEntry> = serde_json::from_str(&raw).ok()?;
    if parsed.is_empty() || parsed.iter().any(|m| m.id.is_empty() || m.cli_model.is_empty()) {
        return None;
    }
    Some(parsed)
}

async fn refresh_models(shared: &Arc<SharedState>) -> Result<(), String> {
    let list_out = tokio::time::timeout(
        Duration::from_secs(20),
        Command::new(&shared.cli_command)
            .arg("--list-models")
            .output(),
    )
    .await
    .map_err(|_| "Model list timeout".to_string())?
    .map_err(|e| e.to_string())?;
    if !list_out.status.success() {
        return Err("CLI --list-models failed".into());
    }
    let stdout = String::from_utf8_lossy(&list_out.stdout);
    let mut lines = stdout.lines().map(str::trim);
    if lines.next() != Some("MODEL") {
        return Err("Invalid model list header".into());
    }
    let mut models: Vec<ModelEntry> = lines
        .filter(|s| {
            !s.is_empty()
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
        })
        .map(|s| {
            let id = if s.eq_ignore_ascii_case("auto") {
                "auto".to_string()
            } else {
                s.to_string()
            };
            ModelEntry {
                id: id.clone(),
                cli_model: id,
                cli_version: None,
                probed_at: None,
                capabilities: None,
                observation: None,
            }
        })
        .collect();
    if models.is_empty() {
        return Err("No models".into());
    }

    if let Ok(Ok(ver_out)) = tokio::time::timeout(
        Duration::from_secs(5),
        Command::new(&shared.cli_command).arg("--version").output(),
    )
    .await
    {
        if ver_out.status.success() {
            let cli_ver = String::from_utf8_lossy(&ver_out.stdout).trim().to_string();
            if !cli_ver.is_empty() {
                for m in &mut models {
                    m.cli_version = Some(cli_ver.clone());
                }
                apply_capabilities_to_models(&shared.state_dir, &cli_ver, &mut models);
            }
        }
    }

    let _ = atomic_write_json(&shared.models_cache_file, &models);
    *shared.models.lock().unwrap() = models;
    shared.invalidate_catalog_cache();
    shared.menu_notify.notify_one();
    Ok(())
}

fn check_bearer(req: &Request<Incoming>, expected_key: &str) -> bool {
    // Support both Authorization: Bearer <key> and Anthropic x-api-key: <key>
    if let Some(auth) = req.headers().get("authorization").and_then(|v| v.to_str().ok()) {
        if let Some(rest) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) {
            let token = rest.trim();
            if !token.contains(char::is_whitespace)
                && constant_time_eq(token.as_bytes(), expected_key.as_bytes())
            {
                return true;
            }
        }
    }
    if let Some(xkey) = req.headers().get("x-api-key").and_then(|v| v.to_str().ok()) {
        let token = xkey.trim();
        if !token.is_empty() && constant_time_eq(token.as_bytes(), expected_key.as_bytes()) {
            return true;
        }
    }
    false
}

async fn read_json_body(req: Request<Incoming>, limit: usize) -> Result<Value, AppError> {
    let limited = Limited::new(req.into_body(), limit);
    let collected = limited.collect().await.map_err(|e| {
        let msg = e.to_string();
        if msg.contains("length limit") {
            AppError::new(
                413,
                "request_too_large",
                "Request body exceeds size limit.",
                "invalid_request_error",
            )
        } else {
            AppError::invalid("Failed to read request body.")
        }
    })?;
    let bytes = collected.to_bytes();
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(&bytes)
        .map_err(|_| AppError::invalid("Invalid JSON request body."))
}

fn query_flag(query: Option<&str>, name: &str) -> bool {
    let Some(q) = query else { return false };
    q.split('&').any(|pair| {
        let mut it = pair.splitn(2, '=');
        let k = it.next().unwrap_or("");
        let v = it.next().unwrap_or("");
        k == name && matches!(v, "1" | "true" | "yes")
    })
}

async fn route_request(
    req: Request<Incoming>,
    shared: Arc<SharedState>,
    access_log: bool,
) -> Result<Response<HttpBody>, std::convert::Infallible> {
    let t0 = now_ms();
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(ToString::to_string);

    if method == Method::GET && path == "/health" {
        return Ok(json_response(200, &json!({ "ok": true }), &[]));
    }

    let is_anthropic = path.starts_with("/v1/messages");
    if !check_bearer(&req, &shared.api_key) {
        let err = AppError::new(
            401,
            "invalid_api_key",
            "Invalid API key.",
            "authentication_error",
        );
        let resp = if is_anthropic {
            anthropic_error_response(&err)
        } else {
            openai_error_response(&err)
        };
        if access_log {
            println!("{} {} {} {}", now_iso(), method, path, resp.status().as_u16());
        }
        return Ok(resp);
    }

    let resp = match (method.clone(), path.as_str()) {
        (Method::GET, "/v1/models") => {
            let cat = shared.cached_catalog();
            json_bytes_response(200, cat.models_list_bytes, &[("cache-control", "no-store")])
        }
        (Method::GET, p) if p.starts_with("/v1/models/") => {
            let target_id = &p["/v1/models/".len()..];
            let cat = shared.cached_catalog();
            let found = cat.described.iter().find(|m| {
                m.get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id.eq_ignore_ascii_case(target_id))
            });
            match found {
                Some(info) => {
                    let rev = info
                        .get("model_revision")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    json_response(
                        200,
                        info,
                        &[
                            ("x-qoder-model-revision", &rev),
                            ("cache-control", "no-store"),
                        ],
                    )
                }
                None => openai_error_response(&AppError::new(
                    404,
                    "model_not_found",
                    "Unknown model.",
                    "invalid_request_error",
                )),
            }
        }
        (Method::GET, "/v1/qoder/compat") => {
            let cat = shared.cached_catalog();
            let inm = req
                .headers()
                .get("if-none-match")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if inm == cat.compat_etag {
                empty_response(304, &[("etag", &cat.compat_etag), ("cache-control", "no-cache")])
            } else {
                let mut bundle = cat.compat_base;
                let ps = shared.prober.get_status();
                if let Some(obj) = bundle.as_object_mut() {
                    obj.insert("generated_at".into(), Value::String(now_iso()));
                    obj.insert(
                        "probe".into(),
                        json!({
                            "check_interval_seconds": ps.get("check_interval_seconds").cloned().unwrap_or(json!(86400)),
                            "probed_cli_version": ps.get("probed_cli_version").cloned().unwrap_or(Value::Null),
                            "probed_at": ps.get("probed_at").cloned().unwrap_or(Value::Null),
                            "last_checked_at": ps.get("last_checked_at").cloned().unwrap_or(Value::Null),
                            "next_check_at": ps.get("next_check_at").cloned().unwrap_or(Value::Null),
                            "status": ps.get("status").and_then(Value::as_str).unwrap_or("idle"),
                            "probing": ps.get("probing").and_then(Value::as_bool).unwrap_or(false),
                        }),
                    );
                }
                json_response(
                    200,
                    &bundle,
                    &[("etag", &cat.compat_etag), ("cache-control", "no-cache")],
                )
            }
        }
        (Method::POST, "/v1/qoder/chat-command") => match read_json_body(req, 64 * 1024).await {
            Ok(b) => {
                let (_, desc) = shared.described_models();
                let out = shared.chat_commands.handle(&b, &desc);
                json_response(200, &out, &[("cache-control", "no-store")])
            }
            Err(e) => openai_error_response(&e),
        },
        (Method::GET, "/v1/qoder/stats") => {
            let (active, waiting) = {
                let q = shared.queue.lock().unwrap();
                (q.active, q.waiting.len())
            };
            let snap = shared.stats.lock().unwrap().snapshot(active, waiting);
            json_response(200, &snap, &[("cache-control", "no-store")])
        }
        (Method::POST, "/v1/qoder/stats/reset") => {
            shared.stats.lock().unwrap().reset();
            shared.menu_notify.notify_one();
            let (active, waiting) = {
                let q = shared.queue.lock().unwrap();
                (q.active, q.waiting.len())
            };
            let snap = shared.stats.lock().unwrap().snapshot(active, waiting);
            json_response(
                200,
                &json!({ "ok": true, "stats": snap }),
                &[("cache-control", "no-store")],
            )
        }
        (Method::GET, "/v1/qoder/probe") => {
            json_response(200, &shared.prober.get_status(), &[("cache-control", "no-store")])
        }
        (Method::POST, "/v1/qoder/probe") => match read_json_body(req, 16 * 1024).await {
            Ok(b) => {
                let force = b.get("force").and_then(Value::as_bool).unwrap_or(false);
                let sh_cb = Arc::clone(&shared);
                let out = shared
                    .prober
                    .check_and_maybe_probe(
                        force,
                        true,
                        Arc::new(move || {
                            let s = Arc::clone(&sh_cb);
                            tokio::task::spawn_local(async move {
                                let _ = refresh_models(&s).await;
                            });
                        }),
                    )
                    .await;
                let code = if out.get("started").and_then(Value::as_bool) == Some(true) {
                    202
                } else {
                    200
                };
                shared.menu_notify.notify_one();
                json_response(code, &out, &[("cache-control", "no-store")])
            }
            Err(e) => openai_error_response(&e),
        },
        (Method::GET, "/v1/qoder/cli-status") => {
            let check_upd = query_flag(query.as_deref(), "check_update");
            let force = query_flag(query.as_deref(), "refresh");
            let st = shared.cli_status.fetch_status(check_upd, force).await;
            json_response(
                200,
                &serde_json::to_value(st).unwrap_or_else(|_| json!({})),
                &[("cache-control", "no-store")],
            )
        }
        (Method::POST, "/v1/qoder/cli-update") => {
            let res = shared.cli_status.run_update().await;
            let ok = res.get("ok").and_then(Value::as_bool).unwrap_or(false);
            if res.get("changed").and_then(Value::as_bool) == Some(true) {
                let _ = refresh_models(&shared).await;
                let sh_cb = Arc::clone(&shared);
                let _ = shared
                    .prober
                    .check_and_maybe_probe(
                        false,
                        true,
                        Arc::new(move || {
                            let s = Arc::clone(&sh_cb);
                            tokio::task::spawn_local(async move {
                                let _ = refresh_models(&s).await;
                            });
                        }),
                    )
                    .await;
            }
            shared.menu_notify.notify_one();
            json_response(if ok { 200 } else { 502 }, &res, &[("cache-control", "no-store")])
        }
        (Method::POST, "/v1/messages/count_tokens") => {
            match read_json_body(req, MAX_BODY_BYTES).await {
                Ok(b) => match handle_anthropic_count_tokens(&b) {
                    Ok(r) => r,
                    Err(e) => anthropic_error_response(&e),
                },
                Err(e) => anthropic_error_response(&e),
            }
        }
        (Method::POST, "/v1/messages") => {
            let hdrs = req.headers().clone();
            match read_json_body(req, MAX_BODY_BYTES).await {
                Ok(b) => {
                    handle_inference_request(Arc::clone(&shared), ApiFlavor::AnthropicMessages, hdrs, b)
                        .await
                }
                Err(e) => anthropic_error_response(&e),
            }
        }
        (Method::POST, "/v1/responses") => {
            let hdrs = req.headers().clone();
            match read_json_body(req, MAX_BODY_BYTES).await {
                Ok(b) => {
                    handle_inference_request(Arc::clone(&shared), ApiFlavor::OpenAiResponses, hdrs, b)
                        .await
                }
                Err(e) => openai_error_response(&e),
            }
        }
        (Method::POST, "/v1/chat/completions") => {
            let hdrs = req.headers().clone();
            match read_json_body(req, MAX_BODY_BYTES).await {
                Ok(b) => {
                    handle_inference_request(Arc::clone(&shared), ApiFlavor::OpenAiChat, hdrs, b)
                        .await
                }
                Err(e) => openai_error_response(&e),
            }
        }
        _ => openai_error_response(&AppError::new(
            404,
            "not_found",
            "Unknown endpoint.",
            "invalid_request_error",
        )),
    };

    if access_log {
        let elapsed = now_ms().saturating_sub(t0);
        // Only log inference & state-mutating calls or non-404s to avoid log spam from local probes
        let code = resp.status().as_u16();
        if method == Method::POST || code != 404 {
            println!("{} {} {} {} ({}ms)", now_iso(), method, path, code, elapsed);
        }
    }
    Ok(resp)
}

static APP_CLOSED: Notify = Notify::const_new();

async fn spawn_menu_bar_bridge(shared: Arc<SharedState>) {
    if std::env::var_os("QORDER_APP_STDIO").is_some() {
        menu_bridge(shared, tokio::io::stdout(), tokio::io::stdin(), None);
        return;
    }
    let helper = shared
        .state_dir
        .join("QorderStatus.app/Contents/MacOS/QorderStatus");
    if !helper.exists() {
        return;
    }
    let Ok(mut child) = Command::new(&helper)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
    else {
        return;
    };

    let Some(child_stdin) = child.stdin.take() else {
        return;
    };
    let Some(child_stdout) = child.stdout.take() else {
        return;
    };

    menu_bridge(shared, child_stdin, child_stdout, Some(child));
}

fn menu_bridge(
    shared: Arc<SharedState>,
    mut child_stdin: impl tokio::io::AsyncWrite + Unpin + 'static,
    child_stdout: impl tokio::io::AsyncRead + Unpin + 'static,
    child: Option<tokio::process::Child>,
) {
    // Event-driven push channel to child stdin (ZERO polling!)
    let (push_tx, mut push_rx) = tokio::sync::mpsc::unbounded_channel::<Option<Value>>();
    let _ = push_tx.send(None); // Push initial snapshot immediately!

    let sh_writer = Arc::clone(&shared);
    tokio::task::spawn_local(async move {
        loop {
            tokio::select! {
                maybe_extra = push_rx.recv() => {
                    let Some(extra) = maybe_extra else { break; };
                    let snap = sh_writer.build_menu_snapshot(extra);
                    if let Ok(mut line) = serde_json::to_vec(&snap) {
                        line.push(b'\n');
                        if child_stdin.write_all(&line).await.is_err() {
                            break;
                        }
                        let _ = child_stdin.flush().await;
                    }
                }
                _ = sh_writer.menu_notify.notified() => {
                    let snap = sh_writer.build_menu_snapshot(None);
                    if let Ok(mut line) = serde_json::to_vec(&snap) {
                        line.push(b'\n');
                        if child_stdin.write_all(&line).await.is_err() {
                            break;
                        }
                        let _ = child_stdin.flush().await;
                    }
                }
            }
        }
    });

    // Read commands from QorderStatus stdout (blocks at 0% CPU until user clicks UI!)
    let sh_reader = Arc::clone(&shared);
    tokio::task::spawn_local(async move {
        let mut reader = BufReader::new(child_stdout).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                let _ = push_tx.send(Some(json!({ "error": "设置保存失败，请检查配置文件" })));
                continue;
            };
            let mut extra = serde_json::Map::new();

            if let Some(open) = msg.get("windowOpen").and_then(Value::as_bool) {
                sh_reader.menu_window_open.store(open, Ordering::Relaxed);
                if !open {
                    continue;
                }
            }
            if let Some(save_val) = msg.get("save") {
                match serde_json::from_value::<PreferencesConfig>(save_val.clone())
                    .map_err(|_| AppError::invalid("设置保存失败，请检查配置文件"))
                    .and_then(|cfg| sh_reader.save_preferences(cfg))
                {
                    Ok(()) => {
                        extra.insert("saved".into(), Value::Bool(true));
                    }
                    Err(e) => {
                        extra.insert("error".into(), Value::String(e.message));
                    }
                }
            }
            if msg.get("resetStats").and_then(Value::as_bool) == Some(true) {
                sh_reader.stats.lock().unwrap().reset();
            }
            if msg.get("probeModels").and_then(Value::as_bool) == Some(true) {
                let force = msg.get("force").and_then(Value::as_bool).unwrap_or(false);
                let s_cb = Arc::clone(&sh_reader);
                let _ = sh_reader
                    .prober
                    .check_and_maybe_probe(
                        force,
                        true,
                        Arc::new(move || {
                            let s = Arc::clone(&s_cb);
                            tokio::task::spawn_local(async move {
                                let _ = refresh_models(&s).await;
                            });
                        }),
                    )
                    .await;
            }
            if msg.get("checkCliUpdate").and_then(Value::as_bool) == Some(true) {
                let _ = sh_reader.cli_status.fetch_status(true, true).await;
            }
            if msg.get("updateCli").and_then(Value::as_bool) == Some(true) {
                let s_bg = Arc::clone(&sh_reader);
                let tx_bg = push_tx.clone();
                tokio::task::spawn_local(async move {
                    let res = s_bg.cli_status.run_update().await;
                    if res.get("changed").and_then(Value::as_bool) == Some(true) {
                        let _ = refresh_models(&s_bg).await;
                    }
                    let _ = tx_bg.send(None);
                });
            }
            if msg.get("setupHermes").and_then(Value::as_bool) == Some(true) {
                let script = sh_reader.repo_root.join("scripts/setup-hermes.js");
                let out = Command::new("node").arg(&script).output().await;
                let hermes_res = match out {
                    Ok(o) if o.status.success() => {
                        let txt = String::from_utf8_lossy(&o.stdout).trim().to_string();
                        json!({
                            "ok": true,
                            "message": if txt.is_empty() { "已注入 Hermes 插件，重启 Hermes 网关后生效。".into() } else { txt }
                        })
                    }
                    Ok(o) => {
                        let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
                        json!({ "ok": false, "message": format!("注入 Hermes 失败：{err}") })
                    }
                    Err(e) => {
                        json!({ "ok": false, "message": format!("注入 Hermes 失败：{e}") })
                    }
                };
                extra.insert("hermesResult".into(), hermes_res);
            }

            let _ = push_tx.send(Some(Value::Object(extra)));
        }
        if let Some(mut child) = child {
            let _ = child.wait().await;
        } else {
            // The app closed its command pipe or exited unexpectedly.
            APP_CLOSED.notify_one();
        }
    });
}

fn parse_cli_flags() -> (u16, PathBuf, PathBuf, PathBuf, Option<String>, bool, bool) {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    let mut port: u16 = 8317;
    let mut state_dir = std::env::var_os("QODER_STATE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/state/qorder-local"));
    let mut cli_command = std::env::var_os("CLI_COMMAND")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/bin/qodercli"));
    let mut repo_root = std::env::var_os("QODER_PROXY_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let mut api_key_override: Option<String> = None;
    let mut no_menubar = false;
    let mut print_port_file: Option<PathBuf> = None;
    let mut access_log = true;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                if let Some(v) = args.next().and_then(|s| s.parse::<u16>().ok()) {
                    port = v;
                }
            }
            "--state-dir" => {
                if let Some(v) = args.next() {
                    state_dir = PathBuf::from(v);
                }
            }
            "--cli-command" => {
                if let Some(v) = args.next() {
                    cli_command = PathBuf::from(v);
                }
            }
            "--repo-root" => {
                if let Some(v) = args.next() {
                    repo_root = PathBuf::from(v);
                }
            }
            "--api-key" => {
                api_key_override = args.next();
            }
            "--no-menubar" => {
                no_menubar = true;
            }
            "--quiet" => {
                access_log = false;
            }
            "--port-file" => {
                print_port_file = args.next().map(PathBuf::from);
            }
            _ => {}
        }
    }
    if let Some(pf) = print_port_file {
        std::env::set_var("QODER_PORT_FILE_INTERNAL", pf);
    }
    (
        port,
        state_dir,
        cli_command,
        repo_root,
        api_key_override,
        no_menubar,
        access_log,
    )
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    unsafe {
        libc::umask(0o077);
    }
    let (port, state_dir, cli_command, repo_root, key_override, no_menubar, access_log) =
        parse_cli_flags();

    fs::create_dir_all(state_dir.join("work"))?;
    let api_key = match key_override {
        Some(k) if !k.trim().is_empty() => k.trim().to_string(),
        _ => fs::read_to_string(state_dir.join("api-key"))
            .map(|s| s.trim().to_string())
            .ok()
            .filter(|s| !s.is_empty() && !s.chars().any(char::is_whitespace))
            .ok_or("Local API key unavailable in state_dir/api-key")?,
    };

    let models_cache_file = state_dir.join("models-cache.json");
    let initial_models = load_model_cache(&models_cache_file).unwrap_or_else(default_static_models);
    let warmed = fs::metadata(&models_cache_file).is_ok();

    let prefs_file = state_dir.join("preferences.json");
    let initial_prefs = fs::read_to_string(&prefs_file)
        .ok()
        .and_then(|s| serde_json::from_str::<PreferencesConfig>(&s).ok())
        .and_then(|raw| validate_preferences(&raw, None, &initial_models).ok())
        .unwrap_or_default();

    let stats_store = ModelStatsStore::load(
        Some(state_dir.join("model-stats.json")),
        Some(&state_dir.join("server.log")),
    );
    let prober = Arc::new(AutoProber::new(state_dir.clone(), cli_command.clone()));
    let cli_status = CliStatusController::new(cli_command.clone());

    let initial_conc = initial_prefs.concurrency;
    let shared = Arc::new(SharedState {
        api_key,
        state_dir: state_dir.clone(),
        repo_root,
        cli_command,
        prefs_file,
        models_cache_file,
        prefs: Mutex::new(initial_prefs),
        models: Mutex::new(initial_models),
        catalog_cache: Mutex::new(None),
        queue: Mutex::new(RequestQueue::new(initial_conc)),
        stats: Mutex::new(stats_store),
        chat_commands: ChatCommandController::new(),
        prober,
        cli_status,
        menu_notify: Notify::new(),
        menu_window_open: AtomicBool::new(false),
    });

    let local_set = tokio::task::LocalSet::new();
    local_set
        .run_until(async move {
            if !warmed && std::env::var_os("QORDER_APP_STDIO").is_none() {
                let _ = refresh_models(&shared).await;
            }

            let bind_addr = SocketAddr::from(([127, 0, 0, 1], port));
            let listener = TcpListener::bind(bind_addr).await?;
            let bound_port = listener.local_addr()?.port();
            if let Ok(pf) = std::env::var("QODER_PORT_FILE_INTERNAL") {
                let _ = fs::write(pf, bound_port.to_string());
            }
            if std::env::var_os("QORDER_APP_STDIO").is_none() {
                println!("Listening on loopback {bound_port} (native rust single-thread)");
            }

            if warmed || std::env::var_os("QORDER_APP_STDIO").is_some() {
                let s_init = Arc::clone(&shared);
                tokio::task::spawn_local(async move {
                    let _ = refresh_models(&s_init).await;
                    let _ = s_init.cli_status.fetch_status(true, false).await;
                    s_init.menu_notify.notify_one();
                });
            }

            // Hourly model list refresh (1 wakeup/hour = 24 wakeups/day)
            {
                let s_hr = Arc::clone(&shared);
                tokio::task::spawn_local(async move {
                    let mut iv = tokio::time::interval(Duration::from_secs(3600));
                    iv.tick().await;
                    loop {
                        iv.tick().await;
                        let _ = refresh_models(&s_hr).await;
                    }
                });
            }

            // Daily CLI version & capability auto-probe (1 wakeup/hour check against 24h persisted timestamp)
            {
                let s_pr = Arc::clone(&shared);
                tokio::task::spawn_local(async move {
                    let run_check = |s: Arc<SharedState>| async move {
                        let s_cb = Arc::clone(&s);
                        let _ = s
                            .prober
                            .check_and_maybe_probe(
                                false,
                                false,
                                Arc::new(move || {
                                    let s2 = Arc::clone(&s_cb);
                                    tokio::task::spawn_local(async move {
                                        let _ = refresh_models(&s2).await;
                                    });
                                }),
                            )
                            .await;
                        let _ = s.cli_status.fetch_status(true, false).await;
                        s.menu_notify.notify_one();
                    };
                    run_check(Arc::clone(&s_pr)).await;
                    let step = s_pr.prober.interval_duration().min(Duration::from_secs(3600));
                    let mut iv = tokio::time::interval(step);
                    iv.tick().await;
                    loop {
                        iv.tick().await;
                        run_check(Arc::clone(&s_pr)).await;
                    }
                });
            }

            if !no_menubar && cfg!(target_os = "macos") {
                spawn_menu_bar_bridge(Arc::clone(&shared)).await;
            }

            loop {
                tokio::select! {
                    accept_res = listener.accept() => {
                        let Ok((stream, _)) = accept_res else { continue; };
                        let _ = stream.set_nodelay(true);
                        let io = TokioIo::new(stream);
                        let sh = Arc::clone(&shared);
                        tokio::task::spawn_local(async move {
                            let svc = service_fn(move |req| route_request(req, Arc::clone(&sh), access_log));
                            let _ = hyper::server::conn::http1::Builder::new()
                                .keep_alive(true)
                                .serve_connection(io, svc)
                                .await;
                        });
                    }
                    _ = APP_CLOSED.notified() => break,
                    _ = tokio::signal::ctrl_c() => {
                        break;
                    }
                }
            }
            Ok::<(), Box<dyn std::error::Error>>(())
        })
        .await?;

    Ok(())
}
