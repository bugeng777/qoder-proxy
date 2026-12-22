use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;

use crate::ops::{now_iso, now_ms};
use crate::state::ModelEntry;

pub const REFRESH_INTERVAL_SECONDS: u64 = 3600;
const PICKER_TTL_MS: u64 = 300_000;
const MAX_PICKER_SESSIONS: usize = 256;

const FILTER_TABS: &[(&str, &str)] = &[
    ("all", "全部"),
    ("vision", "可传图"),
    ("ctx_1m", "1M窗口"),
    ("out_384k", "384K输出"),
    ("thinking", "思考可控"),
    ("route", "路由档位"),
];

fn norm(s: &str) -> String {
    s.to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '_' | '-' | '.'))
        .collect()
}

fn fmt_tokens(n: i64) -> String {
    if n == 1_000_000 {
        "1M".to_string()
    } else if n >= 16384 && n % 1024 == 0 {
        format!("{}K", n / 1024)
    } else if n % 1000 == 0 {
        format!("{}K", n / 1000)
    } else {
        n.to_string()
    }
}

fn compute_max_limits(info: &Value) -> (i64, i64, Vec<i64>, Vec<i64>) {
    let mut win_opts: Vec<i64> = info
        .get("context_window_options")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_i64).filter(|&x| x > 0).collect())
        .unwrap_or_default();
    win_opts.sort_unstable();
    win_opts.dedup();
    let max_ctx = info
        .get("max_context_tokens")
        .and_then(Value::as_i64)
        .filter(|&x| x > 0)
        .or_else(|| win_opts.last().copied())
        .unwrap_or(200_000);
    if win_opts.is_empty() {
        win_opts.push(max_ctx);
    }

    let mut out_opts: Vec<i64> = info
        .get("max_output_tokens_options")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_i64).filter(|&x| x > 0).collect())
        .unwrap_or_default();
    out_opts.sort_unstable();
    out_opts.dedup();
    let mut max_out = info
        .get("max_output_tokens")
        .and_then(Value::as_i64)
        .filter(|&x| x > 0)
        .or_else(|| out_opts.last().copied())
        .unwrap_or(32_768);
    if max_out > max_ctx {
        max_out = out_opts
            .iter()
            .copied()
            .filter(|&x| x <= max_ctx)
            .last()
            .unwrap_or(max_ctx);
    }
    if out_opts.is_empty() {
        out_opts.push(max_out);
    }
    (max_ctx, max_out, win_opts, out_opts)
}

fn model_matches_filter(info: &Value, filter_key: &str) -> bool {
    if filter_key == "all" {
        return true;
    }
    let caps = info.get("capabilities");
    let (max_ctx, max_out, _, _) = compute_max_limits(info);
    let cat = info
        .get("category")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let vision = caps
        .and_then(|c| c.get("vision"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let thinking = caps
        .and_then(|c| c.get("thinking_controllable"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    match filter_key {
        "vision" => vision,
        "ctx_1m" => max_ctx >= 1_000_000,
        "out_384k" => max_out >= 393_216,
        "thinking" => thinking,
        "route" => cat == "route",
        "text_only" => !vision,
        "direct_model" => cat != "route",
        _ => true,
    }
}

pub fn build_compat_bundle(
    raw_models: &[ModelEntry],
    described: &[Value],
    probe_status: Option<&Value>,
) -> Value {
    let filters: Vec<Value> = FILTER_TABS
        .iter()
        .map(|(k, label)| {
            let count = described
                .iter()
                .filter(|m| model_matches_filter(m, k))
                .count();
            json!({ "key": k, "label": label, "count": count })
        })
        .collect();

    let model_specs: Vec<Value> = described
        .iter()
        .map(|m| {
            let (max_ctx, max_out, win_opts, out_opts) = compute_max_limits(m);
            let caps = m.get("capabilities");
            json!({
                "id": m.get("id").and_then(Value::as_str).unwrap_or(""),
                "category": m.get("category").and_then(Value::as_str).unwrap_or("model"),
                "summary": m.get("summary").and_then(Value::as_str).unwrap_or(""),
                "internal_key": m.get("internal_key").cloned().unwrap_or(Value::Null),
                "max_context_tokens": max_ctx,
                "max_output_tokens": max_out,
                "context_window_options": win_opts,
                "max_output_tokens_options": out_opts,
                "vision": caps.and_then(|c| c.get("vision")).and_then(Value::as_bool).unwrap_or(false),
                "reasoning": caps.and_then(|c| c.get("reasoning")).and_then(Value::as_bool).unwrap_or(false),
                "thinking_controllable": caps.and_then(|c| c.get("thinking_controllable")).and_then(Value::as_bool).unwrap_or(false),
                "tool_format": caps.and_then(|c| c.get("tool_format")).and_then(Value::as_str).unwrap_or("json"),
                "model_revision": m.get("model_revision").cloned().unwrap_or(Value::Null),
            })
        })
        .collect();

    let filter_tabs_json: Vec<Value> = FILTER_TABS
        .iter()
        .map(|(k, l)| json!({ "key": k, "label": l }))
        .collect();

    let cli_ver = raw_models
        .iter()
        .find_map(|m| m.cli_version.clone())
        .map(Value::String)
        .unwrap_or(Value::Null);

    let stable_core = json!({
        "schema_version": 1,
        "refresh_interval_seconds": REFRESH_INTERVAL_SECONDS,
        "cli_version": cli_ver,
        "filters": filters,
        "models": model_specs,
        "output_sanitizers": [
            {
                "id": "strip_echoed_tool_protocol",
                "description": "Strip accidentally echoed [Tool Protocol] definitions if upstream leaks them.",
                "pattern": "\\n*\\[Tool Protocol\\]\\s*以下工具可供调用：[\\s\\S]*$",
                "flags": "",
                "replacement": "",
            }
        ],
        "chat_commands": {
            "picker_ttl_seconds": PICKER_TTL_MS / 1000,
            "filter_tabs": filter_tabs_json,
        }
    });

    let serialized = serde_json::to_string(&stable_core).unwrap_or_default();
    let revision = hex::encode(Sha256::digest(serialized.as_bytes()))[..16].to_string();

    let mut out = stable_core;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("revision".into(), Value::String(revision));
        obj.insert("generated_at".into(), Value::String(now_iso()));
        if let Some(ps) = probe_status {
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
    }
    out
}

fn filter_alias(raw: &str) -> Option<&'static str> {
    let key = raw.trim().to_ascii_lowercase().replace(' ', "");
    match key.as_str() {
        "全部" | "所有" | "全部模型" | "all" => Some("all"),
        "可传图" | "支持传图" | "能传图" | "看图" | "可看图" | "视觉" | "识图" | "多模态" | "vision" => Some("vision"),
        "1m" | "1m窗口" | "1m上下文" | "1m输入" | "百万窗口" | "百万上下文" => Some("ctx_1m"),
        "384k" | "384k输出" | "超长输出" => Some("out_384k"),
        "思考可控" | "可控思考" | "可关思考" | "思考开关" | "思考" | "thinking" => Some("thinking"),
        "路由档位" | "路由" | "档位" | "route" | "routes" => Some("route"),
        "仅文本" | "纯文本" | "无看图" => Some("text_only"),
        "具体模型" | "独立模型" => Some("direct_model"),
        _ => None,
    }
}

#[derive(Default, Clone)]
struct CmdOpts {
    context_window: Option<i64>,
    max_output_tokens: Option<i64>,
    thinking: Option<String>,
    reasoning_effort: Option<String>,
}

enum ParsedChatCmd {
    Cancel,
    List(String),
    Index(usize, CmdOpts),
    Switch(String, CmdOpts),
}

fn parse_tail_opts(raw: &str) -> (String, CmdOpts) {
    let cleaned = raw.trim().replace(['，', ',', '；', ';'], " ");
    let tokens: Vec<&str> = cleaned.split_whitespace().collect();
    let mut opts = CmdOpts::default();
    let mut rest = Vec::new();
    for tok in tokens {
        let low = tok.to_ascii_lowercase();
        match low.as_str() {
            "1m" | "1000k" | "1000000" | "1m窗口" | "1m上下文" | "上下文1m" | "窗口1m" => {
                opts.context_window = Some(1_000_000);
                continue;
            }
            "200k" | "200000" | "200k窗口" | "200k上下文" | "上下文200k" | "窗口200k" => {
                opts.context_window = Some(200_000);
                continue;
            }
            "思考开" | "开思考" | "开启思考" | "打开思考" | "thinking=on" | "thinking=true" | "thinking=enabled" | "think=on" => {
                opts.thinking = Some("enabled".into());
                continue;
            }
            "思考关" | "关思考" | "关闭思考" | "不思考" | "thinking=off" | "thinking=false" | "thinking=disabled" | "think=off" => {
                opts.thinking = Some("disabled".into());
                continue;
            }
            "思考默认" | "思考自动" | "thinking=auto" => {
                opts.thinking = Some("auto".into());
                continue;
            }
            _ => {}
        }
        let effort_stripped = low
            .strip_prefix("effort=")
            .or_else(|| low.strip_prefix("reasoning_effort="))
            .or_else(|| low.strip_prefix("思考强度="))
            .or_else(|| low.strip_prefix("强度="));
        if let Some(ef) = effort_stripped {
            if matches!(
                ef,
                "auto" | "none" | "low" | "medium" | "high" | "xhigh" | "max" | "ultracode"
            ) {
                opts.reasoning_effort = Some(ef.to_string());
                continue;
            }
        }
        let out_stripped = low
            .strip_prefix("最大输出")
            .or_else(|| low.strip_prefix("输出"))
            .or_else(|| low.strip_prefix("出"))
            .or_else(|| low.strip_prefix("out="))
            .or_else(|| low.strip_prefix("max="))
            .or_else(|| low.strip_suffix("输出"))
            .or(Some(low.as_str()));
        if let Some(os) = out_stripped {
            let mapped = match os {
                "16k" | "16384" => Some(16_384),
                "32k" | "32768" => Some(32_768),
                "64k" | "65536" => Some(65_536),
                "128k" | "131k" | "131072" => Some(131_072),
                "256k" | "262k" | "262144" => Some(262_144),
                "384k" | "393k" | "393216" => Some(393_216),
                _ => None,
            };
            if let Some(v) = mapped {
                opts.max_output_tokens = Some(v);
                continue;
            }
        }
        rest.push(tok);
    }
    (rest.join(" ").trim().to_string(), opts)
}

fn parse_chat_command(text: &str) -> Option<ParsedChatCmd> {
    let s = text.trim();
    if s.is_empty() || s.len() > 120 || s.contains('\n') {
        return None;
    }

    static SLASH_RE: Lazy<Regex> =
        Lazy::new(|| Regex::new(r"(?i)^/(?:qoder[-_]?model|qm)(?:\s+(.*))?$").unwrap());
    if let Some(cap) = SLASH_RE.captures(s) {
        let arg = cap.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        if arg.is_empty() {
            return Some(ParsedChatCmd::List("all".into()));
        }
        if matches!(arg.to_ascii_lowercase().as_str(), "cancel" | "取消" | "退出") {
            return Some(ParsedChatCmd::Cancel);
        }
        if let Some(fk) = filter_alias(arg) {
            return Some(ParsedChatCmd::List(fk.into()));
        }
        let (target, opts) = parse_tail_opts(arg);
        if target.is_empty() {
            return Some(ParsedChatCmd::List("all".into()));
        }
        return Some(ParsedChatCmd::Switch(target, opts));
    }

    static CANCEL_RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"(?i)^\s*(?:取消|退出|不换了|算了|不切了|cancel)\s*[。！!]*\s*$").unwrap()
    });
    if CANCEL_RE.is_match(s) {
        return Some(ParsedChatCmd::Cancel);
    }

    static OPEN_MENU_RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"^\s*(?:(?:我要|我想|想|要|帮我|给我|请|请帮我)?(?:切换|切|换)(?:一下|下|个)?模型|(?:查看|看看|列出|显示)?(?:可用|当前|全部)?模型(?:列表)?|(?:选|选择|挑|挑个)模型|(?:有哪些|有什么|支持哪些)模型)\s*[?？。！!]*\s*$").unwrap()
    });
    if OPEN_MENU_RE.is_match(s) {
        return Some(ParsedChatCmd::List("all".into()));
    }

    static FILTER_CMD_RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"^\s*(?:(?:我要|我想|想|要|帮我)?(?:切换|切|换|查看|看|筛选|过滤)模型|模型(?:列表|筛选)|筛选(?:模型)?|模型)(?:\s*[:：]\s*|\s+)([^\n]+?)\s*[?？。！!]*\s*$").unwrap()
    });
    if let Some(cap) = FILTER_CMD_RE.captures(s) {
        if let Some(fk) = filter_alias(cap.get(1)?.as_str()) {
            return Some(ParsedChatCmd::List(fk.into()));
        }
    }

    static NOISE_RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"[?？，,]|(?:吗|么|呢|怎么|为什么|为何|能不能|可以|是否|如何|什么|会不会|的时候|解决|报错|失败)").unwrap()
    });
    if NOISE_RE.is_match(s) {
        return None;
    }

    static SWITCH_RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"^\s*(?:我要|我想|想|要|帮我|给我|请)?(?:(?:切换模型|切模型|换模型)(?:到|为|成)\s*[:：]?\s*|(?:切到模型|换成模型|切到|换成)\s*[:：]?\s*|(?:切换模型|切模型|换模型)(?:\s*[:：]\s*|\s+))([^\n]+?)\s*[。！!]*\s*$").unwrap()
    });
    if let Some(cap) = SWITCH_RE.captures(s) {
        let raw_target = cap
            .get(1)?
            .as_str()
            .trim()
            .trim_matches(|c| matches!(c, '"' | '\'' | '`' | '“' | '”'));
        if let Some(fk) = filter_alias(raw_target) {
            return Some(ParsedChatCmd::List(fk.into()));
        }
        let (target, opts) = parse_tail_opts(raw_target);
        if target.is_empty() || target.len() > 64 {
            return None;
        }
        if let Ok(idx) = target.parse::<usize>() {
            if (1..=99).contains(&idx) {
                return Some(ParsedChatCmd::Index(idx, opts));
            }
        }
        return Some(ParsedChatCmd::Switch(target, opts));
    }

    None
}

struct PickerSession {
    displayed_ids: Vec<String>,
    expires_at: u64,
}

pub struct ChatCommandController {
    pickers: Mutex<HashMap<String, PickerSession>>,
}

impl ChatCommandController {
    pub fn new() -> Self {
        Self {
            pickers: Mutex::new(HashMap::new()),
        }
    }

    fn resolve_model<'a>(query: &str, models: &'a [Value]) -> (Option<&'a Value>, Vec<&'a Value>) {
        let q_low = query.trim().to_ascii_lowercase();
        let q_norm = norm(query);
        if q_norm.is_empty() {
            return (None, Vec::new());
        }
        for m in models {
            let id = m.get("id").and_then(Value::as_str).unwrap_or("");
            if id.to_ascii_lowercase() == q_low || norm(id) == q_norm {
                return (Some(m), Vec::new());
            }
        }
        for m in models {
            if let Some(ik) = m.get("internal_key").and_then(Value::as_str) {
                if ik.to_ascii_lowercase() == q_low || norm(ik) == q_norm {
                    return (Some(m), Vec::new());
                }
            }
        }
        let sub: Vec<&Value> = models
            .iter()
            .filter(|m| norm(m.get("id").and_then(Value::as_str).unwrap_or("")).contains(&q_norm))
            .collect();
        if sub.len() == 1 {
            return (Some(sub[0]), Vec::new());
        }
        (None, sub)
    }

    fn format_entry_line(idx: usize, m: &Value, current_model: &str) -> String {
        let id = m.get("id").and_then(Value::as_str).unwrap_or("");
        let (max_ctx, max_out, _, _) = compute_max_limits(m);
        let caps = m.get("capabilities");
        let vision = caps
            .and_then(|c| c.get("vision"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let thinking = caps
            .and_then(|c| c.get("thinking_controllable"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mut badges = vec![
            if vision { "🖼看图" } else { "📝纯文本" }.to_string(),
            format!("{}入/{}出", fmt_tokens(max_ctx), fmt_tokens(max_out)),
        ];
        if thinking {
            badges.push("🧠思考可控".into());
        }
        let active = if !current_model.is_empty() && norm(id) == norm(current_model) {
            " 👈当前"
        } else {
            ""
        };
        let sum = m
            .get("summary")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|s| format!(" — {s}"))
            .unwrap_or_default();
        format!("{idx}. `{id}` [{tags}]{sum}{active}", tags = badges.join(" · "))
    }

    pub fn handle(&self, body: &Value, described: &[Value]) -> Value {
        let Some(text) = body.get("text").and_then(Value::as_str) else {
            return json!({ "handled": false });
        };
        let sk = body
            .get("session_key")
            .and_then(Value::as_str)
            .unwrap_or("default")
            .to_string();
        let current = body.get("current").cloned().unwrap_or_else(|| json!({}));
        let current_model = current
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("");

        let now = now_ms();
        let active_ids = {
            let mut map = self.pickers.lock().unwrap();
            if let Some(entry) = map.get(&sk) {
                if now <= entry.expires_at {
                    Some(entry.displayed_ids.clone())
                } else {
                    map.remove(&sk);
                    None
                }
            } else {
                None
            }
        };

        let mut cmd = parse_chat_command(text);
        if cmd.is_none() && active_ids.is_none() {
            return json!({ "handled": false });
        }

        if cmd.is_none() {
            if let Some(ref disp) = active_ids {
                let t = text.trim();
                if let Some(fk) = filter_alias(t) {
                    cmd = Some(ParsedChatCmd::List(fk.into()));
                } else {
                    static IDX_RE: Lazy<Regex> = Lazy::new(|| {
                        Regex::new(r"^\s*(?:选|选择|换|切|用|第|#)?\s*(\d{1,2})\s*(?:号|个)?(?:\s+([^\n]+))?\s*[。！!]*\s*$").unwrap()
                    });
                    if let Some(cap) = IDX_RE.captures(t) {
                        if let Ok(idx) = cap.get(1).unwrap().as_str().parse::<usize>() {
                            if idx >= 1 && idx <= disp.len() {
                                let (_, opts) = parse_tail_opts(
                                    cap.get(2).map(|m| m.as_str()).unwrap_or(""),
                                );
                                cmd = Some(ParsedChatCmd::Index(idx, opts));
                            } else {
                                return json!({
                                    "handled": true,
                                    "reply": format!("⚠️ 序号超出范围（当前列表共 {} 项），请输入 `1-{}`，或发 `取消`。", disp.len(), disp.len()),
                                    "apply": Value::Null,
                                });
                            }
                        }
                    }
                    if cmd.is_none() && t.len() <= 64 && !t.contains('?') && !t.contains('？') {
                        let (cand_t, opts) = parse_tail_opts(t);
                        let (m, cands) = Self::resolve_model(&cand_t, described);
                        if m.is_some() || !cands.is_empty() {
                            cmd = Some(ParsedChatCmd::Switch(cand_t, opts));
                        }
                    }
                    if cmd.is_none() {
                        self.pickers.lock().unwrap().remove(&sk);
                        return json!({ "handled": false });
                    }
                }
            }
        }

        let Some(cmd) = cmd else {
            return json!({ "handled": false });
        };

        match cmd {
            ParsedChatCmd::Cancel => {
                self.pickers.lock().unwrap().remove(&sk);
                json!({
                    "handled": true,
                    "reply": "已取消模型切换，继续保持当前模型对话。",
                    "apply": Value::Null,
                })
            }
            ParsedChatCmd::List(fk) => {
                let mut routes = Vec::new();
                let mut models = Vec::new();
                for m in described {
                    if !model_matches_filter(m, &fk) {
                        continue;
                    }
                    if m.get("category").and_then(Value::as_str) == Some("route") {
                        routes.push(m.clone());
                    } else {
                        models.push(m.clone());
                    }
                }
                let mut displayed = routes.clone();
                displayed.extend(models.clone());

                {
                    let mut map = self.pickers.lock().unwrap();
                    if map.len() >= MAX_PICKER_SESSIONS && !map.contains_key(&sk) {
                        if let Some(first_k) = map.keys().next().cloned() {
                            map.remove(&first_k);
                        }
                    }
                    map.insert(
                        sk,
                        PickerSession {
                            displayed_ids: displayed
                                .iter()
                                .filter_map(|m| m.get("id").and_then(Value::as_str).map(String::from))
                                .collect(),
                            expires_at: now_ms() + PICKER_TTL_MS,
                        },
                    );
                }

                let tabs: Vec<String> = FILTER_TABS
                    .iter()
                    .map(|(k, label)| {
                        let cnt = described
                            .iter()
                            .filter(|m| model_matches_filter(m, k))
                            .count();
                        if *k == fk {
                            format!("【{label}({cnt})】")
                        } else {
                            format!("{label}({cnt})")
                        }
                    })
                    .collect();

                let mut lines = vec![
                    format!("🎛 **Qoder Proxy 模型切换**（当前：`{}`）", if current_model.is_empty() { "未设置" } else { current_model }),
                    format!("筛选：{}", tabs.join(" · ")),
                ];
                let mut idx = 1usize;
                if fk == "all" {
                    if !routes.is_empty() {
                        lines.push(format!("\n**【路由档位 · {}】**", routes.len()));
                        for m in &routes {
                            lines.push(Self::format_entry_line(idx, m, current_model));
                            idx += 1;
                        }
                    }
                    if !models.is_empty() {
                        lines.push(format!("\n**【具体模型 · {}】**", models.len()));
                        for m in &models {
                            lines.push(Self::format_entry_line(idx, m, current_model));
                            idx += 1;
                        }
                    }
                } else {
                    lines.push(String::new());
                    for m in &displayed {
                        lines.push(Self::format_entry_line(idx, m, current_model));
                        idx += 1;
                    }
                }
                lines.push("\n💡 **直接回复操作**（5 分钟内有效）：".into());
                lines.push("• 回复 **序号**（如 `7`）→ 立即切换并自动拉满该模型最大上下文与输出".into());
                lines.push("• 回复 **筛选词**（`可传图` / `1M窗口` / `384K输出` / `思考可控` / `路由档位` / `仅文本`）→ 过滤列表".into());
                lines.push("• 回复 `取消` → 退出选单".into());
                json!({ "handled": true, "reply": lines.join("\n"), "apply": Value::Null })
            }
            ParsedChatCmd::Index(idx, opts) => {
                let picked_id = active_ids
                    .as_ref()
                    .and_then(|ids| ids.get(idx - 1))
                    .cloned()
                    .unwrap_or_default();
                let (matched, _) = Self::resolve_model(&picked_id, described);
                let Some(m) = matched else {
                    self.pickers.lock().unwrap().remove(&sk);
                    return json!({
                        "handled": true,
                        "reply": format!("❌ 模型 `{picked_id}` 已不在当前代理列表中，请重新发送 `切换模型`。"),
                        "apply": Value::Null,
                    });
                };
                self.pickers.lock().unwrap().remove(&sk);
                Self::apply_switch(m, &opts)
            }
            ParsedChatCmd::Switch(target, opts) => {
                let (matched, cands) = Self::resolve_model(&target, described);
                let Some(m) = matched else {
                    if !cands.is_empty() {
                        let mut map = self.pickers.lock().unwrap();
                        map.insert(
                            sk,
                            PickerSession {
                                displayed_ids: cands
                                    .iter()
                                    .filter_map(|x| x.get("id").and_then(Value::as_str).map(String::from))
                                    .collect(),
                                expires_at: now_ms() + PICKER_TTL_MS,
                            },
                        );
                        let mut lines = vec![format!(
                            "匹配到多个模型（共 {} 个），直接回复序号即可切换：",
                            cands.len()
                        )];
                        for (i, c) in cands.iter().enumerate() {
                            lines.push(Self::format_entry_line(i + 1, c, current_model));
                        }
                        return json!({ "handled": true, "reply": lines.join("\n"), "apply": Value::Null });
                    }
                    let names: Vec<String> = described
                        .iter()
                        .filter_map(|x| x.get("id").and_then(Value::as_str))
                        .map(|id| format!("`{id}`"))
                        .collect();
                    return json!({
                        "handled": true,
                        "reply": format!("❌ 未找到模型 `{target}`。\n\n可用模型：{}\n发送 `切换模型` 可打开带筛选和序号的完整选单。", names.join("、")),
                        "apply": Value::Null,
                    });
                };
                self.pickers.lock().unwrap().remove(&sk);
                Self::apply_switch(m, &opts)
            }
        }
    }

    fn apply_switch(matched: &Value, opts: &CmdOpts) -> Value {
        let id = matched.get("id").and_then(Value::as_str).unwrap_or("auto");
        let (max_ctx, max_out, win_opts, out_opts) = compute_max_limits(matched);
        let caps = matched.get("capabilities");
        let vision = caps
            .and_then(|c| c.get("vision"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let thinking_ctrl = caps
            .and_then(|c| c.get("thinking_controllable"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let chosen_ctx = opts
            .context_window
            .filter(|cw| win_opts.contains(cw))
            .unwrap_or(max_ctx);
        let fitting: Vec<i64> = out_opts.iter().copied().filter(|&x| x <= chosen_ctx).collect();
        let cap_for_ctx = fitting.last().copied().unwrap_or(max_out.min(chosen_ctx));
        let chosen_out = opts
            .max_output_tokens
            .map(|req_o| {
                fitting
                    .iter()
                    .copied()
                    .filter(|&x| x <= req_o)
                    .last()
                    .unwrap_or_else(|| *fitting.first().unwrap_or(&cap_for_ctx))
            })
            .unwrap_or(cap_for_ctx);
        let thinking = if let Some(ref th) = opts.thinking {
            if th == "auto" {
                Value::Null
            } else if th == "disabled" && !thinking_ctrl {
                Value::Null
            } else {
                Value::String(th.clone())
            }
        } else {
            Value::Null
        };

        let reasoning_effort = match opts.reasoning_effort.as_deref() {
            Some("auto") | None => Value::Null,
            Some(ef) => Value::String(ef.to_string()),
        };
        let effort_line = match opts.reasoning_effort.as_deref() {
            Some(ef) if ef != "auto" => format!("\n• 思考强度：`{ef}`"),
            _ => String::new(),
        };

        let reply = format!(
            "✅ 已切换 Hermes 模型为 `{id}`\n• 上下文窗口：`{}`（{} tokens）\n• 最大输出：`{}`（{} tokens）\n• 图片输入：{}{}\n\n下一条消息立即按新模型生效（发送 `切换模型` 可随时重选）。",
            fmt_tokens(chosen_ctx),
            chosen_ctx,
            fmt_tokens(chosen_out),
            chosen_out,
            if vision { "支持（已自动开启）" } else { "不支持（纯文本，已自动关闭传图）" },
            effort_line,
        );

        let mut apply_obj = json!({
            "model": id,
            "context_length": chosen_ctx,
            "max_tokens": chosen_out,
            "supports_vision": vision,
            "qoder_thinking": thinking,
        });
        if !reasoning_effort.is_null() {
            if let Some(m) = apply_obj.as_object_mut() {
                m.insert("qoder_reasoning_effort".into(), reasoning_effort);
            }
        }

        json!({
            "handled": true,
            "reply": reply,
            "apply": apply_obj,
        })
    }
}
