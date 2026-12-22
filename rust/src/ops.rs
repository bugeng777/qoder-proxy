use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::cli_runner::prepare_cached_output_profile;
use crate::state::{atomic_write_json, ModelCapabilities, ModelEntry};

const MAX_RECENT_SAMPLES: usize = 50;
pub const DAILY_CHECK_INTERVAL_SECS: u64 = 86_400;

// Pre-computed valid 32x32 solid pure red (#FF0000) PNG in base64 (zero runtime zlib cost).
const SOLID_RED_32X32_PNG_B64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKUlEQVR4nO3NMQEAAAgDILV/55nBww8K0Enp2X4sWCwWi8VisVgsFsvbB7+fA/349547AAAAAElFTkSuQmCC";

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn now_iso() -> String {
    epoch_ms_to_iso(now_ms())
}

pub fn epoch_ms_to_iso(ms: u64) -> String {
    let secs = (ms / 1000) as libc::time_t;
    let millis = ms % 1000;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe {
        libc::gmtime_r(&secs, &mut tm);
    }
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec,
        millis
    )
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn median_i64(samples: &VecDeque<i64>) -> Option<i64> {
    if samples.is_empty() {
        return None;
    }
    let mut sorted: Vec<i64> = samples.iter().copied().collect();
    sorted.sort_unstable();
    let mid = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        Some(sorted[mid])
    } else {
        Some(((sorted[mid - 1] + sorted[mid]) as f64 / 2.0).round() as i64)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct ModelBucket {
    success: u64,
    failed: u64,
    total_ms: u64,
    min_ms: Option<i64>,
    max_ms: Option<i64>,
    recent_ms: VecDeque<i64>,
    tool_requests: u64,
    tool_retries: u64,
    total_retries: u64,
    #[serde(default)]
    total_credits: f64,
    #[serde(default)]
    last_credits: Option<f64>,
    last_ms: Option<i64>,
    last_ok: Option<bool>,
    last_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedStats {
    version: u32,
    since: String,
    updated_at: Option<String>,
    models: BTreeMap<String, ModelBucket>,
}

pub struct ModelStatsStore {
    file: Option<PathBuf>,
    started_ms: u64,
    session_success: u64,
    session_failed: u64,
    last_event: Option<Value>,
    data: PersistedStats,
}

impl ModelStatsStore {
    pub fn load(file: Option<PathBuf>, seed_log: Option<&Path>) -> Self {
        let now = now_iso();
        let mut store = PersistedStats {
            version: 1,
            since: now,
            updated_at: None,
            models: BTreeMap::new(),
        };
        let mut loaded = false;
        if let Some(ref f) = file {
            if let Ok(raw) = fs::read_to_string(f) {
                if let Ok(mut parsed) = serde_json::from_str::<PersistedStats>(&raw) {
                    parsed.models.retain(|_, b| b.success + b.failed > 0);
                    for b in parsed.models.values_mut() {
                        while b.recent_ms.len() > MAX_RECENT_SAMPLES {
                            b.recent_ms.pop_front();
                        }
                    }
                    store = parsed;
                    loaded = true;
                }
            }
        }
        let mut s = Self {
            file,
            started_ms: now_ms(),
            session_success: 0,
            session_failed: 0,
            last_event: None,
            data: store,
        };
        if !loaded {
            if let Some(log_path) = seed_log {
                s.seed_from_server_log(log_path);
            }
        }
        s
    }

    fn seed_from_server_log(&mut self, log_path: &Path) {
        let Ok(text) = fs::read_to_string(log_path) else {
            return;
        };
        static LINE_RE: Lazy<Regex> = Lazy::new(|| {
            Regex::new(r"^(\S+)\s+POST\s+/v1/(?:chat/completions|responses)\s+(\d{3})\s+(\{.*\})\s*$")
                .unwrap()
        });
        let mut first_ts: Option<String> = None;
        let mut count = 0usize;
        for line in text.lines() {
            let Some(cap) = LINE_RE.captures(line) else {
                continue;
            };
            let at = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let status: u16 = cap
                .get(2)
                .and_then(|m| m.as_str().parse().ok())
                .unwrap_or(500);
            let Ok(meta) = serde_json::from_str::<Value>(cap.get(3).map(|m| m.as_str()).unwrap_or("{}")) else {
                continue;
            };
            let Some(model) = meta.get("model").and_then(Value::as_str) else {
                continue;
            };
            if first_ts.is_none() && !at.is_empty() {
                first_ts = Some(at.to_string());
            }
            let ms = meta.get("ms").and_then(Value::as_i64).unwrap_or(0).max(0);
            let tools = meta.get("tools").and_then(Value::as_u64).unwrap_or(0);
            let retries = meta.get("retries").and_then(Value::as_u64).unwrap_or(0);
            let credits = meta.get("credits").and_then(Value::as_f64);
            self.apply_record(model, status < 400, ms, tools, retries, credits, Some(at));
            count += 1;
        }
        if count > 0 {
            if let Some(ts) = first_ts {
                self.data.since = ts;
            }
            self.persist();
        }
    }

    fn apply_record(
        &mut self,
        model: &str,
        ok: bool,
        ms: i64,
        tools: u64,
        retries: u64,
        credits: Option<f64>,
        at: Option<&str>,
    ) {
        if model.is_empty() {
            return;
        }
        let elapsed = ms.max(0);
        let ts = at.map(ToString::to_string).unwrap_or_else(now_iso);
        let b = self.data.models.entry(model.to_string()).or_default();
        if ok {
            b.success += 1;
        } else {
            b.failed += 1;
        }
        b.total_ms += elapsed as u64;
        b.min_ms = Some(b.min_ms.map_or(elapsed, |prev| prev.min(elapsed)));
        b.max_ms = Some(b.max_ms.map_or(elapsed, |prev| prev.max(elapsed)));
        b.recent_ms.push_back(elapsed);
        if b.recent_ms.len() > MAX_RECENT_SAMPLES {
            b.recent_ms.pop_front();
        }
        if tools > 0 {
            b.tool_requests += 1;
            if retries > 0 {
                b.tool_retries += 1;
            }
        }
        b.total_retries += retries;
        if let Some(c) = credits.filter(|x| x.is_finite() && *x >= 0.0) {
            b.total_credits += c;
            b.last_credits = Some(c);
        }
        b.last_ms = Some(elapsed);
        b.last_ok = Some(ok);
        b.last_at = Some(ts.clone());
        self.data.updated_at = Some(ts);
    }

    pub fn record_request(
        &mut self,
        model: Option<&str>,
        ok: bool,
        ms: i64,
        tools: u64,
        retries: u64,
        credits: Option<f64>,
        last_details: Option<Value>,
    ) {
        if ok {
            self.session_success += 1;
        } else {
            self.session_failed += 1;
        }
        if let Some(m) = model {
            self.apply_record(m, ok, ms, tools, retries, credits, None);
            self.last_event = last_details;
            self.persist();
        }
    }

    pub fn reset(&mut self) {
        let now = now_iso();
        self.session_success = 0;
        self.session_failed = 0;
        self.last_event = None;
        self.data = PersistedStats {
            version: 1,
            since: now.clone(),
            updated_at: Some(now),
            models: BTreeMap::new(),
        };
        self.persist();
    }

    fn persist(&self) {
        if let Some(ref f) = self.file {
            let _ = atomic_write_json(f, &self.data);
        }
    }

    pub fn snapshot(&self, active: usize, waiting: usize) -> Value {
        let mut rows: Vec<Value> = self
            .data
            .models
            .iter()
            .map(|(id, b)| {
                let total = b.success + b.failed;
                let sr = if total > 0 {
                    Some(round1((b.success as f64 / total as f64) * 100.0))
                } else {
                    None
                };
                let avg = if total > 0 {
                    Some((b.total_ms as f64 / total as f64).round() as i64)
                } else {
                    None
                };
                let trr = if b.tool_requests > 0 {
                    Some(round1((b.tool_retries as f64 / b.tool_requests as f64) * 100.0))
                } else {
                    None
                };
                let avg_cred = if total > 0 && b.total_credits > 0.0 {
                    Some(round4(b.total_credits / total as f64))
                } else {
                    None
                };
                json!({
                    "id": id,
                    "total": total,
                    "success": b.success,
                    "failed": b.failed,
                    "successRate": sr,
                    "avgMs": avg,
                    "p50Ms": median_i64(&b.recent_ms),
                    "minMs": b.min_ms,
                    "maxMs": b.max_ms,
                    "lastMs": b.last_ms,
                    "lastOk": b.last_ok,
                    "lastAt": b.last_at,
                    "toolRequests": b.tool_requests,
                    "toolRetries": b.tool_retries,
                    "totalRetries": b.total_retries,
                    "toolRetryRate": trr,
                    "totalCredits": round4(b.total_credits),
                    "avgCredits": avg_cred,
                    "lastCredits": b.last_credits.map(round4),
                })
            })
            .collect();

        rows.sort_by(|a, b| {
            let bt = b.get("total").and_then(Value::as_u64).unwrap_or(0);
            let at = a.get("total").and_then(Value::as_u64).unwrap_or(0);
            bt.cmp(&at).then_with(|| {
                let aa = a.get("avgMs").and_then(Value::as_i64).unwrap_or(i64::MAX);
                let ba = b.get("avgMs").and_then(Value::as_i64).unwrap_or(i64::MAX);
                aa.cmp(&ba)
            })
        });

        let mut total = 0u64;
        let mut succ = 0u64;
        let mut fail = 0u64;
        let mut total_ms = 0u64;
        let mut t_req = 0u64;
        let mut t_ret = 0u64;
        let mut t_cred = 0.0f64;
        for b in self.data.models.values() {
            let c = b.success + b.failed;
            total += c;
            succ += b.success;
            fail += b.failed;
            total_ms += b.total_ms;
            t_req += b.tool_requests;
            t_ret += b.tool_retries;
            t_cred += b.total_credits;
        }

        let mut root = json!({
            "started": self.started_ms as f64,
            "since": self.data.since,
            "updatedAt": self.data.updated_at,
            "active": active,
            "waiting": waiting,
            "success": self.session_success,
            "failed": self.session_failed,
            "totals": {
                "total": total,
                "success": succ,
                "failed": fail,
                "successRate": if total > 0 { Some(round1((succ as f64 / total as f64) * 100.0)) } else { None },
                "avgMs": if total > 0 { Some((total_ms as f64 / total as f64).round() as i64) } else { None },
                "toolRequests": t_req,
                "toolRetries": t_ret,
                "toolRetryRate": if t_req > 0 { Some(round1((t_ret as f64 / t_req as f64) * 100.0)) } else { None },
                "totalCredits": round4(t_cred),
            },
            "models": rows,
        });
        if let Some(ref last) = self.last_event {
            if let Some(obj) = root.as_object_mut() {
                obj.insert("last".into(), last.clone());
            }
        }
        root
    }
}

// ============================================================================
// CLI Status & Update Controller (`qodercli status -o json` & `update --check`)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliStatusSnapshot {
    pub logged_in: Option<bool>,
    pub version: Option<String>,
    pub auth_source: Option<String>,
    pub account_type: Option<String>,
    pub user_type: Option<String>,
    pub login_method: Option<String>,
    pub allow_byok: i64,
    pub update_available: bool,
    pub latest_version: Option<String>,
    pub update_checked_at: Option<String>,
    pub updating: bool,
    pub checked_at: String,
}

pub struct CliStatusController {
    cli_command: PathBuf,
    cache_ttl_ms: u64,
    inner: Mutex<(Option<CliStatusSnapshot>, u64, bool)>,
}

impl CliStatusController {
    pub fn new(cli_command: PathBuf) -> Self {
        Self {
            cli_command,
            cache_ttl_ms: 3_600_000,
            inner: Mutex::new((None, 0, false)),
        }
    }

    pub fn cached(&self) -> Option<CliStatusSnapshot> {
        self.inner.lock().ok().and_then(|g| g.0.clone())
    }

    pub async fn fetch_status(&self, check_update: bool, force: bool) -> CliStatusSnapshot {
        let now = now_ms();
        let prev = {
            let g = self.inner.lock().unwrap();
            if !force
                && g.0.is_some()
                && now.saturating_sub(g.1) < self.cache_ttl_ms
                && (!check_update || g.0.as_ref().unwrap().update_checked_at.is_some())
            {
                return g.0.clone().unwrap();
            }
            g.clone()
        };

        let mut logged_in = None;
        let mut version = None;
        let mut auth_source = None;
        let mut account_type = None;
        let mut user_type = None;
        let mut login_method = None;
        let mut allow_byok = 0;

        if let Ok(Ok(out)) = tokio::time::timeout(
            Duration::from_secs(10),
            Command::new(&self.cli_command)
                .args(["status", "-o", "json"])
                .output(),
        )
        .await
        {
            if out.status.success() {
                if let Ok(raw) = serde_json::from_slice::<Value>(&out.stdout) {
                    // Strictly exclude PII (username, email, org_id, avatar_url)
                    logged_in = Some(raw.get("logged_in").and_then(Value::as_bool).unwrap_or(false));
                    version = raw
                        .get("version")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    auth_source = raw
                        .get("auth_source")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    account_type = raw
                        .get("account_type")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    user_type = raw
                        .get("user_type")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    login_method = raw
                        .get("login_method")
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    allow_byok = raw.get("allow_byok").and_then(Value::as_i64).unwrap_or(0);
                }
            }
        }
        if version.is_none() {
            if let Ok(Ok(out)) = tokio::time::timeout(
                Duration::from_secs(5),
                Command::new(&self.cli_command).arg("--version").output(),
            )
            .await
            {
                if out.status.success() {
                    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !s.is_empty() {
                        version = Some(s);
                    }
                }
            }
        }

        let mut update_available = prev.0.as_ref().map(|p| p.update_available).unwrap_or(false);
        let mut latest_version = prev.0.as_ref().and_then(|p| p.latest_version.clone());
        let mut update_checked_at = prev.0.as_ref().and_then(|p| p.update_checked_at.clone());

        if check_update {
            static UPD_RE: Lazy<Regex> = Lazy::new(|| {
                Regex::new(r"(?i)Update available:\s*v?([0-9A-Za-z._-]+)\s*->\s*v?([0-9A-Za-z._-]+)")
                    .unwrap()
            });
            if let Ok(Ok(out)) = tokio::time::timeout(
                Duration::from_secs(15),
                Command::new(&self.cli_command)
                    .args(["update", "--check"])
                    .output(),
            )
            .await
            {
                let combined = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                );
                if let Some(cap) = UPD_RE.captures(&combined) {
                    let cur = cap.get(1).map(|m| m.as_str()).unwrap_or("");
                    let lat = cap.get(2).map(|m| m.as_str()).unwrap_or("");
                    update_available = cur != lat;
                    latest_version = Some(lat.to_string());
                } else {
                    update_available = false;
                    latest_version = version.clone();
                }
            }
            update_checked_at = Some(now_iso());
        } else if latest_version.is_some() && latest_version == version {
            update_available = false;
        }

        let snap = CliStatusSnapshot {
            logged_in,
            version,
            auth_source,
            account_type,
            user_type,
            login_method,
            allow_byok,
            update_available,
            latest_version,
            update_checked_at,
            updating: prev.2,
            checked_at: now_iso(),
        };
        if let Ok(mut g) = self.inner.lock() {
            g.0 = Some(snap.clone());
            g.1 = now_ms();
        }
        snap
    }

    pub async fn run_update(&self) -> Value {
        {
            let mut g = self.inner.lock().unwrap();
            if g.2 {
                return json!({ "ok": false, "error": "CLI update already in progress" });
            }
            g.2 = true;
            if let Some(ref mut c) = g.0 {
                c.updating = true;
            }
        }
        let before = self.fetch_status(false, true).await;
        let prev_ver = before.version.clone();
        let res = tokio::time::timeout(
            Duration::from_secs(180),
            Command::new(&self.cli_command).arg("update").output(),
        )
        .await;
        {
            let mut g = self.inner.lock().unwrap();
            g.2 = false;
        }
        match res {
            Ok(Ok(out)) if out.status.success() => {
                let after = self.fetch_status(true, true).await;
                let changed = prev_ver.is_some() && after.version.is_some() && prev_ver != after.version;
                json!({
                    "ok": true,
                    "changed": changed,
                    "previous_version": prev_ver,
                    "current_version": after.version,
                    "status": after,
                })
            }
            Ok(Ok(out)) => {
                let err = String::from_utf8_lossy(&out.stderr).trim().chars().take(200).collect::<String>();
                json!({
                    "ok": false,
                    "changed": false,
                    "previous_version": prev_ver,
                    "error": if err.is_empty() { "CLI update failed".to_string() } else { err },
                })
            }
            _ => json!({
                "ok": false,
                "changed": false,
                "previous_version": prev_ver,
                "error": "CLI update timed out or failed to execute",
            }),
        }
    }
}

// ============================================================================
// Daily Auto-Prober (`probe-state.json` & `model-capabilities.json`)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeProgress {
    pub mode: String,
    pub reason: String,
    pub completed: usize,
    pub total: usize,
    pub current: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeState {
    pub check_interval_seconds: u64,
    pub last_checked_at: Option<String>,
    pub next_check_at: Option<String>,
    #[serde(default, skip_serializing)]
    pub last_checked_ms: Option<u64>,
    pub last_cli_version: Option<String>,
    pub probed_cli_version: Option<String>,
    pub probed_at: Option<String>,
    pub last_probed_at: Option<String>,
    pub last_reason: String,
    pub status: String,
    pub probing: bool,
    pub progress: Option<ProbeProgress>,
    pub last_error: Option<String>,
    pub last_failed_version: Option<String>,
    pub last_failed_at: Option<String>,
    #[serde(default, skip_serializing)]
    pub last_failed_ms: Option<u64>,
}

pub struct AutoProber {
    state_dir: PathBuf,
    cap_file: PathBuf,
    state_file: PathBuf,
    cli_command: PathBuf,
    interval_ms: u64,
    inner: Mutex<ProbeState>,
}

fn known_summary(model_id: &str) -> Option<&'static str> {
    match model_id {
        "auto" => Some("自动路由 · 均衡速度与能力"),
        "Fast" => Some("极速路由 · 低延迟日常交互"),
        "Ultimate" => Some("旗舰路由 · 高难推理与复杂任务"),
        "Efficient" => Some("省额路由 · 高效经济（200K）"),
        "Sonus" => Some("均衡主力档位 · 综合编程与对话"),
        "Cantus" => Some("深度旗舰档位 · 复杂长链路任务"),
        "Qwen4-Max" => Some("通义千问最新旗舰 · 思考可控"),
        "Qwen3.8-Max" => Some("通义千问 3.8 旗舰 · 思考可控"),
        "Qwen3.8-Flash" => Some("通义千问 3.8 快速版 · 思考可控"),
        "MiniMax-M4" => Some("MiniMax 最新旗舰 · 长文/看图"),
        "MiniMax-M3.1-Flash" => Some("MiniMax 快速版 · 轻量看图"),
        "Step-5" => Some("阶跃星辰旗舰 · 综合/看图"),
        "Kimi-K3.1-Pro" => Some("Kimi 旗舰 · 看图/思考可控"),
        "GLM-5.4" => Some("智谱最新旗舰 · 纯文本（无看图）"),
        "GLM-5.3" => Some("智谱 5.3 旗舰 · 看图/思考可控"),
        "GLM-5.3-Flash" => Some("智谱 5.3 快速版 · 看图/思考可控"),
        "DeepSeek-Flash" => Some("DeepSeek 快速主力 · 思考可控"),
        "DeepSeek-V4-Pro" => Some("DeepSeek 深度旗舰 · 思考可控"),
        "MiMo-V2.6-Pro" => Some("小米 MiMo 旗舰 · 看图/推理"),
        _ => None,
    }
}

fn infer_category(model_id: &str, existing: Option<&str>) -> String {
    if let Some(c) = existing.filter(|x| matches!(*x, "route" | "model")) {
        return c.to_string();
    }
    if matches!(
        model_id,
        "auto" | "Fast" | "Ultimate" | "Efficient" | "Sonus" | "Cantus"
    ) {
        "route".to_string()
    } else {
        "model".to_string()
    }
}

fn build_summary(model_id: &str, cap: &ModelCapabilities, existing: Option<&str>) -> String {
    if let Some(ex) = existing.or_else(|| known_summary(model_id)) {
        let has_text_only = ex.contains("纯文本") || ex.contains("无看图");
        if cap.vision == Some(true) && has_text_only {
            return ex
                .replace("纯文本（无看图）", "可看图")
                .replace("纯文本", "可看图")
                .replace("无看图", "可看图");
        }
        if cap.vision == Some(false) && !has_text_only {
            return format!("{ex} · 纯文本");
        }
        return ex.to_string();
    }
    let mut tags = Vec::new();
    tags.push(if cap.vision == Some(true) { "看图" } else { "纯文本" });
    if cap.thinking_controllable == Some(true) {
        tags.push("思考可控");
    } else if cap.reasoning == Some(true) {
        tags.push("推理");
    }
    if cap
        .context_windows
        .as_ref()
        .is_some_and(|w| w.contains(&1_000_000))
    {
        tags.push("1M");
    }
    if cap
        .output_options
        .as_ref()
        .is_some_and(|o| o.contains(&393_216))
    {
        tags.push("384K输出");
    }
    format!("{model_id} 模型 · {}", tags.join("/"))
}

impl AutoProber {
    pub fn new(state_dir: PathBuf, cli_command: PathBuf) -> Self {
        let interval_ms = std::env::var("QODER_PROBE_CHECK_INTERVAL_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&v| v >= 1000)
            .unwrap_or(DAILY_CHECK_INTERVAL_SECS * 1000);
        let cap_file = state_dir.join("model-capabilities.json");
        let state_file = state_dir.join("probe-state.json");

        let caps_val = fs::read_to_string(&cap_file)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());
        let saved_val = fs::read_to_string(&state_file)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());

        let probed_ver = caps_val
            .as_ref()
            .and_then(|c| c.get("cli_version"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let probed_at = caps_val
            .as_ref()
            .and_then(|c| c.get("probed_at"))
            .and_then(Value::as_str)
            .map(ToString::to_string);

        let last_checked_at = saved_val
            .as_ref()
            .and_then(|s| s.get("last_checked_at"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let next_check_at = saved_val
            .as_ref()
            .and_then(|s| s.get("next_check_at"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        // Approximate initial due status: if next_check_at is in the future vs current ISO string
        let last_checked_ms = if next_check_at.as_ref().is_some_and(|next| next > &now_iso()) {
            Some(now_ms())
        } else {
            None
        };

        let st = ProbeState {
            check_interval_seconds: interval_ms / 1000,
            last_checked_at,
            next_check_at,
            last_checked_ms,
            last_cli_version: saved_val
                .as_ref()
                .and_then(|s| s.get("last_cli_version"))
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .or_else(|| probed_ver.clone()),
            probed_cli_version: probed_ver,
            probed_at,
            last_probed_at: saved_val
                .as_ref()
                .and_then(|s| s.get("last_probed_at"))
                .and_then(Value::as_str)
                .map(ToString::to_string),
            last_reason: saved_val
                .as_ref()
                .and_then(|s| s.get("last_reason"))
                .and_then(Value::as_str)
                .unwrap_or(if caps_val.is_some() {
                    "up_to_date"
                } else {
                    "never_checked"
                })
                .to_string(),
            status: "idle".to_string(),
            probing: false,
            progress: None,
            last_error: saved_val
                .as_ref()
                .and_then(|s| s.get("last_error"))
                .and_then(Value::as_str)
                .map(ToString::to_string),
            last_failed_version: saved_val
                .as_ref()
                .and_then(|s| s.get("last_failed_version"))
                .and_then(Value::as_str)
                .map(ToString::to_string),
            last_failed_at: saved_val
                .as_ref()
                .and_then(|s| s.get("last_failed_at"))
                .and_then(Value::as_str)
                .map(ToString::to_string),
            last_failed_ms: None,
        };

        Self {
            state_dir,
            cap_file,
            state_file,
            cli_command,
            interval_ms,
            inner: Mutex::new(st),
        }
    }

    pub fn interval_duration(&self) -> Duration {
        Duration::from_millis(self.interval_ms)
    }

    fn persist_locked(&self, st: &ProbeState) {
        let _ = atomic_write_json(&self.state_file, st);
    }

    pub fn get_status(&self) -> Value {
        let caps_val = fs::read_to_string(&self.cap_file)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());
        let model_count = caps_val
            .as_ref()
            .and_then(|c| c.get("models"))
            .and_then(Value::as_object)
            .map(|m| m.len())
            .unwrap_or(0);
        let probed_ver = caps_val
            .as_ref()
            .and_then(|c| c.get("cli_version"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let probed_at = caps_val
            .as_ref()
            .and_then(|c| c.get("probed_at"))
            .and_then(Value::as_str)
            .map(ToString::to_string);

        let st = self.inner.lock().unwrap().clone();
        let mut v = serde_json::to_value(&st).unwrap_or_else(|_| json!({}));
        if let Some(obj) = v.as_object_mut() {
            if let Some(pv) = probed_ver {
                obj.insert("probed_cli_version".into(), Value::String(pv));
            }
            if let Some(pa) = probed_at {
                obj.insert("probed_at".into(), Value::String(pa));
            }
            obj.insert("probed_model_count".into(), json!(model_count));
        }
        v
    }

    async fn read_cli_info(&self) -> Result<(String, Vec<String>), String> {
        let ver_out = tokio::time::timeout(
            Duration::from_secs(10),
            Command::new(&self.cli_command).arg("--version").output(),
        )
        .await
        .map_err(|_| "CLI --version timed out".to_string())?
        .map_err(|e| e.to_string())?;
        if !ver_out.status.success() {
            return Err("CLI --version exited non-zero".to_string());
        }
        let cli_version = String::from_utf8_lossy(&ver_out.stdout).trim().to_string();

        let list_out = tokio::time::timeout(
            Duration::from_secs(20),
            Command::new(&self.cli_command)
                .arg("--list-models")
                .output(),
        )
        .await
        .map_err(|_| "CLI --list-models timed out".to_string())?
        .map_err(|e| e.to_string())?;
        if !list_out.status.success() {
            return Err("CLI --list-models exited non-zero".to_string());
        }
        let raw = String::from_utf8_lossy(&list_out.stdout);
        let mut lines = raw.lines().map(str::trim);
        if lines.next() != Some("MODEL") {
            return Err("Invalid --list-models header".to_string());
        }
        let models: Vec<String> = lines
            .filter(|s| {
                !s.is_empty()
                    && s.chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
            })
            .map(|s| {
                if s.eq_ignore_ascii_case("auto") {
                    "auto".to_string()
                } else {
                    s.to_string()
                }
            })
            .collect();
        if models.is_empty() {
            return Err("No models returned by CLI".to_string());
        }
        Ok((cli_version, models))
    }

    async fn probe_cli_call(
        &self,
        model: &str,
        extra_args: &[String],
        stdin_str: &str,
    ) -> (bool, u64, String, String, Option<f64>, Option<String>, bool) {
        let t0 = now_ms();
        let mut args: Vec<String> = vec![
            "--print".into(),
            "--output-format".into(),
            "stream-json".into(),
            "--model".into(),
            model.to_string(),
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
        ];
        args.extend_from_slice(extra_args);

        let mut cmd = Command::new(&self.cli_command);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let Ok(mut child) = cmd.spawn() else {
            return (true, 0, String::new(), String::new(), None, None, false);
        };
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(stdin_str.as_bytes()).await;
            let _ = stdin.shutdown().await;
        }
        let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(45), child.wait_with_output()).await
        else {
            return (
                true,
                now_ms().saturating_sub(t0),
                String::new(),
                String::new(),
                None,
                None,
                false,
            );
        };
        let ms = now_ms().saturating_sub(t0);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr).chars().take(6000).collect::<String>();
        let mut has_thinking = false;
        let mut result_rec: Option<Value> = None;
        for line in stdout.lines() {
            let Ok(rec) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            if rec.get("type").and_then(Value::as_str) == Some("assistant") {
                if let Some(arr) = rec
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_array)
                {
                    if arr
                        .iter()
                        .any(|b| b.get("type").and_then(Value::as_str) == Some("thinking"))
                    {
                        has_thinking = true;
                    }
                }
            }
            if rec.get("type").and_then(Value::as_str) == Some("result") {
                result_rec = Some(rec);
            }
        }
        let text = result_rec
            .as_ref()
            .and_then(|r| r.get("result"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let is_err = !out.status.success()
            || result_rec
                .as_ref()
                .and_then(|r| r.get("is_error"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let ratio = result_rec
            .as_ref()
            .and_then(|r| r.get("usage"))
            .and_then(|u| u.get("context_usage_ratio"))
            .and_then(Value::as_f64);
        let internal_key = result_rec
            .as_ref()
            .and_then(|r| r.get("modelUsage"))
            .and_then(Value::as_object)
            .and_then(|m| m.keys().next().cloned());
        (is_err, ms, text, stderr, ratio, internal_key, has_thinking)
    }

    async fn probe_single_model(
        &self,
        model: &str,
        existing: Option<&ModelCapabilities>,
    ) -> Option<(bool, ModelCapabilities)> {
        let (base_err, base_ms, _base_txt, _, _, base_key, base_think) = self
            .probe_cli_call(
                model,
                &["--system-prompt".into(), "Reply with ONLY the number.".into()],
                "17 * 23 = ?",
            )
            .await;
        if base_err {
            return existing.cloned().map(|c| (false, c));
        }

        let img_payload = format!(
            "{}\n",
            json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [
                        { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": SOLID_RED_32X32_PNG_B64 } },
                        { "type": "text", "text": "只回答一个中文颜色词：这张图片是什么纯色？" }
                    ]
                }
            })
        );
        let (vis_err, _, vis_txt, _, _, _, _) = self
            .probe_cli_call(
                model,
                &[
                    "--input-format".into(),
                    "stream-json".into(),
                    "--system-prompt".into(),
                    "Identify the image color concisely in Chinese.".into(),
                ],
                &img_payload,
            )
            .await;
        let vision = !vis_err
            && (vis_txt.contains('红')
                || vis_txt.to_ascii_lowercase().contains("red")
                || vis_txt.to_ascii_lowercase().contains("#ff0000"));

        let (th_on_err, _, _, _, _, th_key, th_on_think) = self
            .probe_cli_call(
                model,
                &[
                    "--thinking".into(),
                    "enabled".into(),
                    "--thinking-budget".into(),
                    "1024".into(),
                    "--system-prompt".into(),
                    "Reply with ONLY the number.".into(),
                ],
                "19 * 27 = ?",
            )
            .await;
        let (th_off_err, _, _, _, _, _, th_off_think) = self
            .probe_cli_call(
                model,
                &[
                    "--thinking".into(),
                    "disabled".into(),
                    "--system-prompt".into(),
                    "Reply with ONLY the number.".into(),
                ],
                "19 * 27 = ?",
            )
            .await;
        let reasoning =
            base_think || th_on_think || existing.and_then(|e| e.reasoning).unwrap_or(!th_on_err);
        let thinking_controllable = !th_off_err && !th_off_think;

        let (c200_err, _, _, c200_stderr, c200_ratio, c200_key, _) = self
            .probe_cli_call(
                model,
                &[
                    "--debug".into(),
                    "--context-window".into(),
                    "200000".into(),
                    "--system-prompt".into(),
                    "Reply ONLY OK.".into(),
                ],
                "hi",
            )
            .await;
        let (c1m_err, _, _, c1m_stderr, c1m_ratio, _, _) = self
            .probe_cli_call(
                model,
                &[
                    "--debug".into(),
                    "--context-window".into(),
                    "1000000".into(),
                    "--system-prompt".into(),
                    "Reply ONLY OK.".into(),
                ],
                "hi",
            )
            .await;
        let mut windows = Vec::new();
        if !c200_err
            && !c200_stderr.to_ascii_lowercase().contains("ignoring context window")
            && c200_ratio.is_some()
        {
            windows.push(200_000);
        }
        if !c1m_err
            && !c1m_stderr.to_ascii_lowercase().contains("ignoring context window")
            && c1m_ratio.is_some_and(|r1| c200_ratio.map_or(true, |r2| r1 < r2 * 0.5))
        {
            windows.push(1_000_000);
        }
        if windows.is_empty() {
            windows = existing
                .and_then(|e| e.context_windows.clone())
                .unwrap_or_else(|| vec![200_000]);
        }
        let max_ctx = *windows.last().unwrap_or(&200_000);

        let internal_key = base_key
            .or(th_key)
            .or(c200_key)
            .or_else(|| existing.and_then(|e| e.internal_key.clone()));
        let mut out_opts = vec![16384i64, 32768];
        if let Some(ref ikey) = internal_key {
            let qoder_home = std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/tmp"))
                .join(".qoder");
            let qoder_home_ref = &qoder_home;
            let windows_ref = &windows;
            let test_cap = |lim: i64| async move {
                let Ok(mut flags) =
                    prepare_cached_output_profile(&self.state_dir, qoder_home_ref, ikey, lim)
                else {
                    return false;
                };
                if lim > 200_000 && windows_ref.contains(&1_000_000) {
                    flags.push("--context-window".into());
                    flags.push("1000000".into());
                }
                flags.push("--system-prompt".into());
                flags.push("Reply ONLY OK.".into());
                let (err, _, _, _, _, _, _) = self.probe_cli_call(model, &flags, "hi").await;
                !err
            };
            if max_ctx >= 1_000_000 && test_cap(393_216).await {
                out_opts = vec![16384, 32768, 65536, 131072, 262144, 393216];
            } else if max_ctx > 131_072 && test_cap(131_072).await {
                if max_ctx > 262_144 && test_cap(262_144).await {
                    out_opts = vec![16384, 32768, 65536, 131072, 262144];
                } else {
                    out_opts = vec![16384, 32768, 65536, 131072];
                }
            } else if max_ctx > 65_536 && test_cap(65_536).await {
                out_opts = vec![16384, 32768, 65536];
            }
        }

        let category = infer_category(model, existing.and_then(|e| e.category.as_deref()));
        let mut cap = ModelCapabilities {
            internal_key,
            category: Some(category),
            summary: None,
            vision: Some(vision),
            reasoning: Some(reasoning),
            thinking_controllable: Some(thinking_controllable),
            context_windows: Some(windows),
            max_output_tokens: out_opts.last().copied(),
            output_options: Some(out_opts),
            tool_format: Some("json".to_string()),
            latency_ms: Some(base_ms as i64),
        };
        cap.summary = Some(build_summary(
            model,
            &cap,
            existing.and_then(|e| e.summary.as_deref()),
        ));
        Some((true, cap))
    }

    pub async fn check_and_maybe_probe(
        self: &Arc<Self>,
        force: bool,
        ignore_schedule: bool,
        on_updated: Arc<dyn Fn() + Send + Sync>,
    ) -> Value {
        let now = now_ms();
        let (is_probing, not_due) = {
            let st = self.inner.lock().unwrap();
            let due_skip = !force
                && !ignore_schedule
                && st
                    .last_checked_ms
                    .is_some_and(|last_ms| now.saturating_sub(last_ms) < self.interval_ms);
            (st.probing, due_skip)
        };
        if is_probing {
            return json!({ "started": false, "running": true, "status": self.get_status() });
        }
        if not_due {
            return json!({ "started": false, "running": false, "skipped": "not_due", "status": self.get_status() });
        }

        let (cli_version, model_ids) = match self.read_cli_info().await {
            Ok(v) => v,
            Err(e) => {
                let fail_ms = now_ms();
                let mut st = self.inner.lock().unwrap();
                st.last_checked_ms = Some(fail_ms);
                st.last_checked_at = Some(epoch_ms_to_iso(fail_ms));
                st.next_check_at = Some(epoch_ms_to_iso(fail_ms + self.interval_ms));
                st.last_error = Some(format!("CLI check failed: {e}"));
                self.persist_locked(&st);
                drop(st);
                return json!({ "started": false, "running": false, "error": e, "status": self.get_status() });
            }
        };

        #[derive(Deserialize, Default)]
        struct CapsFile {
            cli_version: Option<String>,
            models: Option<BTreeMap<String, ModelCapabilities>>,
        }
        let existing_caps: CapsFile = fs::read_to_string(&self.cap_file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let existing_models = existing_caps.models.unwrap_or_default();

        let (should_probe, mode, reason, targets) = {
            let mut st = self.inner.lock().unwrap();
            let in_cooldown = !force
                && st
                    .last_failed_ms
                    .is_some_and(|t| now.saturating_sub(t) < self.interval_ms)
                && st.last_failed_version.as_deref() == Some(cli_version.as_str());

            let decision = if force {
                (true, "full", "manual", model_ids.clone())
            } else if existing_caps.cli_version.as_deref() != Some(cli_version.as_str()) {
                if in_cooldown {
                    (false, "none", "failure_cooldown", Vec::new())
                } else {
                    let r = if existing_caps.cli_version.is_some() {
                        "cli_version_changed"
                    } else {
                        "capabilities_missing"
                    };
                    (true, "full", r, model_ids.clone())
                }
            } else {
                let missing: Vec<String> = model_ids
                    .iter()
                    .filter(|id| !existing_models.contains_key(*id))
                    .cloned()
                    .collect();
                if !missing.is_empty() {
                    if in_cooldown {
                        (false, "none", "failure_cooldown", Vec::new())
                    } else {
                        (true, "incremental", "new_models_detected", missing)
                    }
                } else {
                    (false, "none", "up_to_date", Vec::new())
                }
            };

            let checked = now_ms();
            st.last_cli_version = Some(cli_version.clone());
            st.last_checked_ms = Some(checked);
            st.last_checked_at = Some(epoch_ms_to_iso(checked));
            st.next_check_at = Some(epoch_ms_to_iso(checked + self.interval_ms));
            st.last_reason = decision.2.to_string();
            if decision.2 == "up_to_date" {
                st.status = "idle".to_string();
                st.last_error = None;
            }
            if decision.0 {
                st.status = "probing".to_string();
                st.probing = true;
                st.progress = Some(ProbeProgress {
                    mode: decision.1.to_string(),
                    reason: decision.2.to_string(),
                    completed: 0,
                    total: decision.3.len(),
                    current: None,
                });
            }
            self.persist_locked(&st);
            decision
        };

        if !should_probe {
            return json!({
                "started": false,
                "running": false,
                "decision": { "shouldProbe": false, "mode": mode, "reason": reason, "targetModels": targets },
                "status": self.get_status(),
            });
        }

        let this = Arc::clone(self);
        let mode_s = mode.to_string();
        let reason_s = reason.to_string();
        let targets_clone = targets.clone();
        tokio::task::spawn_local(async move {
            let total = targets_clone.len();
            let mut next_models = if mode_s == "incremental" {
                existing_models.clone()
            } else {
                BTreeMap::new()
            };
            let mut succeeded = 0usize;
            for (idx, model_id) in targets_clone.iter().enumerate() {
                {
                    let mut st = this.inner.lock().unwrap();
                    st.progress = Some(ProbeProgress {
                        mode: mode_s.clone(),
                        reason: reason_s.clone(),
                        completed: idx,
                        total,
                        current: Some(model_id.clone()),
                    });
                }
                if let Some((ok, cap)) = this
                    .probe_single_model(model_id, existing_models.get(model_id))
                    .await
                {
                    next_models.insert(model_id.clone(), cap);
                    if ok {
                        succeeded += 1;
                    }
                } else if let Some(prev) = existing_models.get(model_id) {
                    next_models.insert(model_id.clone(), prev.clone());
                }
            }

            let done_ms = now_ms();
            if succeeded == 0 {
                let mut st = this.inner.lock().unwrap();
                st.status = "error".to_string();
                st.probing = false;
                st.progress = None;
                st.last_error = Some("All model probes failed; keeping previous capabilities.".into());
                st.last_failed_version = Some(cli_version);
                st.last_failed_ms = Some(done_ms);
                st.last_failed_at = Some(epoch_ms_to_iso(done_ms));
                this.persist_locked(&st);
                return;
            }

            if mode_s == "full" {
                for id in &model_ids {
                    if !next_models.contains_key(id) {
                        if let Some(prev) = existing_models.get(id) {
                            next_models.insert(id.clone(), prev.clone());
                        }
                    }
                }
            }

            let probed_date = epoch_ms_to_iso(done_ms)[..10].to_string();
            let payload = json!({
                "cli_version": cli_version,
                "probed_at": probed_date,
                "models": next_models,
            });
            let _ = atomic_write_json(&this.cap_file, &payload);
            {
                let mut st = this.inner.lock().unwrap();
                st.status = "idle".to_string();
                st.probing = false;
                st.probed_cli_version = Some(cli_version);
                st.probed_at = Some(probed_date);
                st.last_probed_at = Some(epoch_ms_to_iso(done_ms));
                st.last_checked_ms = Some(done_ms);
                st.last_checked_at = Some(epoch_ms_to_iso(done_ms));
                st.next_check_at = Some(epoch_ms_to_iso(done_ms + this.interval_ms));
                st.progress = None;
                st.last_error = None;
                st.last_failed_version = None;
                st.last_failed_at = None;
                st.last_failed_ms = None;
                this.persist_locked(&st);
            }
            on_updated();
        });

        json!({
            "started": true,
            "running": true,
            "decision": { "shouldProbe": true, "mode": mode, "reason": reason, "targetModels": targets },
            "status": self.get_status(),
        })
    }
}

pub fn apply_capabilities_to_models(state_dir: &Path, cli_version: &str, models: &mut [ModelEntry]) {
    let cap_file = state_dir.join("model-capabilities.json");
    if let Ok(raw) = fs::read_to_string(&cap_file) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            let cap_ver = val.get("cli_version").and_then(Value::as_str);
            if cap_ver.map_or(true, |cv| crate::state::cli_version_at_least(Some(cli_version), cv)) {
                let probed_at = val
                    .get("probed_at")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                if let Some(map) = val.get("models").and_then(Value::as_object) {
                    for m in models.iter_mut() {
                        if let Some(entry_val) = map.get(&m.id) {
                            if let Ok(cap) = serde_json::from_value::<ModelCapabilities>(entry_val.clone())
                            {
                                m.capabilities = Some(cap);
                                m.probed_at = probed_at.clone();
                            }
                        }
                    }
                }
            }
        }
    }
    let obs_file = state_dir.join("model-observation.json");
    if let Ok(raw) = fs::read_to_string(&obs_file) {
        if let Ok(sample) = serde_json::from_str::<Value>(&raw) {
            if sample.get("cli_version").and_then(Value::as_str) == Some(cli_version) {
                if let Some(ids) = sample.get("model_ids").and_then(Value::as_array) {
                    for m in models.iter_mut() {
                        if ids.iter().any(|x| x.as_str() == Some(m.id.as_str())) {
                            m.observation = Some(sample.clone());
                        }
                    }
                }
            }
        }
    }
}
