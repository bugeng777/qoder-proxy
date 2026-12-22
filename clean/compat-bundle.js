'use strict';

const { createHash } = require('node:crypto');

const PICKER_TTL_MS = 300_000;
const REFRESH_INTERVAL_SECONDS = 3600;
const MAX_PICKER_SESSIONS = 256;

const FILTER_TABS = [
  { key: 'all', label: '全部' },
  { key: 'vision', label: '可传图' },
  { key: 'ctx_1m', label: '1M窗口' },
  { key: 'out_384k', label: '384K输出' },
  { key: 'thinking', label: '思考可控' },
  { key: 'route', label: '路由档位' },
];

const EXTRA_FILTER_LABELS = {
  text_only: '仅文本',
  direct_model: '具体模型',
};

const FILTER_ALIASES = {
  '全部': 'all', '所有': 'all', '全部模型': 'all', all: 'all',
  '可传图': 'vision', '支持传图': 'vision', '能传图': 'vision', '看图': 'vision',
  '可看图': 'vision', '视觉': 'vision', '识图': 'vision', '多模态': 'vision', vision: 'vision',
  '1m': 'ctx_1m', '1m窗口': 'ctx_1m', '1m上下文': 'ctx_1m', '1m输入': 'ctx_1m',
  '百万窗口': 'ctx_1m', '百万上下文': 'ctx_1m',
  '384k': 'out_384k', '384k输出': 'out_384k', '超长输出': 'out_384k',
  '思考可控': 'thinking', '可控思考': 'thinking', '可关思考': 'thinking',
  '思考开关': 'thinking', '思考': 'thinking', thinking: 'thinking',
  '路由档位': 'route', '路由': 'route', '档位': 'route', route: 'route', routes: 'route',
  '仅文本': 'text_only', '纯文本': 'text_only', '无看图': 'text_only',
  '具体模型': 'direct_model', '独立模型': 'direct_model',
};

const OPEN_MENU_RE = /^\s*(?:(?:我要|我想|想|要|帮我|给我|请|请帮我)?(?:切换|切|换)(?:一下|下|个)?模型|(?:查看|看看|列出|显示)?(?:可用|当前|全部)?模型(?:列表)?|(?:选|选择|挑|挑个)模型|(?:有哪些|有什么|支持哪些)模型)\s*[?？。！!]*\s*$/;
const FILTER_CMD_RE = /^\s*(?:(?:我要|我想|想|要|帮我)?(?:切换|切|换|查看|看|筛选|过滤)模型|模型(?:列表|筛选)|筛选(?:模型)?|模型)(?:\s*[:：]\s*|\s+)([^\n]+?)\s*[?？。！!]*\s*$/;
const SWITCH_RE = /^\s*(?:我要|我想|想|要|帮我|给我|请)?(?:(?:切换模型|切模型|换模型)(?:到|为|成)\s*[:：]?\s*|(?:切到模型|换成模型|切到|换成)\s*[:：]?\s*|(?:切换模型|切模型|换模型)(?:\s*[:：]\s*|\s+|(?=[A-Za-z])))([^\n]+?)\s*[。！!]*\s*$/;
const CANCEL_RE = /^\s*(?:取消|退出|不换了|算了|不切了|cancel)\s*[。！!]*\s*$/i;
const INDEX_PICK_RE = /^\s*(?:选|选择|换|切|用|第|#)?\s*(\d{1,2})\s*(?:号|个)?(?:\s+([^\n]+))?\s*[。！!]*\s*$/;
const CONVERSATION_NOISE_RE = /[?？，,]|(?:吗|么|呢|怎么|为什么|为何|能不能|可以|是否|如何|什么|会不会|的时候|解决|报错|失败)/;

const CTX_TOKEN_MAP = {
  '1m': 1_000_000, '1000k': 1_000_000, '1000000': 1_000_000,
  '1m窗口': 1_000_000, '1m上下文': 1_000_000, '上下文1m': 1_000_000, '窗口1m': 1_000_000,
  '200k': 200_000, '200000': 200_000,
  '200k窗口': 200_000, '200k上下文': 200_000, '上下文200k': 200_000, '窗口200k': 200_000,
};

const OUT_VALUE_MAP = {
  '16k': 16_384, '16384': 16_384,
  '32k': 32_768, '32768': 32_768,
  '64k': 65_536, '65536': 65_536,
  '128k': 131_072, '131072': 131_072,
  '256k': 262_144, '262144': 262_144,
  '384k': 393_216, '393216': 393_216,
};

const THINK_TOKEN_MAP = {
  '思考开': 'enabled', '开思考': 'enabled', '开启思考': 'enabled', '打开思考': 'enabled',
  'thinking=on': 'enabled', 'thinking=true': 'enabled', 'thinking=enabled': 'enabled', 'think=on': 'enabled',
  '思考关': 'disabled', '关思考': 'disabled', '关闭思考': 'disabled', '不思考': 'disabled',
  'thinking=off': 'disabled', 'thinking=false': 'disabled', 'thinking=disabled': 'disabled', 'think=off': 'disabled',
  '思考默认': 'auto', '思考自动': 'auto', 'thinking=auto': 'auto',
};

// Declarative client-side fallback sanitizers synced hourly by Hermes plugin.
const OUTPUT_SANITIZERS = [
  {
    id: 'strip_echoed_tool_protocol',
    description: 'Strip accidentally echoed [Tool Protocol] definitions if upstream leaks them.',
    pattern: '\\n*\\[Tool Protocol\\]\\s*以下工具可供调用：[\\s\\S]*$',
    flags: '',
    replacement: '',
  },
];

function norm(value) {
  return String(value || '').toLowerCase().replace(/[\s_\-.]+/g, '');
}

function fmtTokens(n) {
  if (n === 1_000_000) return '1M';
  if (n >= 16384 && n % 1024 === 0) return `${Math.floor(n / 1024)}K`;
  if (n % 1000 === 0) return `${Math.floor(n / 1000)}K`;
  return Number(n).toLocaleString('en-US');
}

function validIntList(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter(x => Number.isSafeInteger(x) && x > 0))].sort((a, b) => a - b);
}

function computeMaxLimits(info) {
  const winOpts = validIntList(info.context_window_options);
  let maxCtx = Number.isSafeInteger(info.max_context_tokens) && info.max_context_tokens > 0
    ? info.max_context_tokens
    : (winOpts.length ? winOpts[winOpts.length - 1] : 200_000);
  const outOpts = validIntList(info.max_output_tokens_options);
  let maxOut = Number.isSafeInteger(info.max_output_tokens) && info.max_output_tokens > 0
    ? info.max_output_tokens
    : (outOpts.length ? outOpts[outOpts.length - 1] : 32_768);
  if (maxOut > maxCtx) {
    const fitting = outOpts.filter(x => x <= maxCtx);
    maxOut = fitting.length ? fitting[fitting.length - 1] : maxCtx;
  }
  return { maxCtx, maxOut, winOpts: winOpts.length ? winOpts : [maxCtx], outOpts: outOpts.length ? outOpts : [maxOut] };
}

function modelMatchesFilter(info, filterKey) {
  if (filterKey === 'all') return true;
  const caps = info.capabilities || {};
  const { maxCtx, maxOut } = computeMaxLimits(info);
  const cat = String(info.category || '').toLowerCase();
  if (filterKey === 'vision') return Boolean(caps.vision);
  if (filterKey === 'ctx_1m') return maxCtx >= 1_000_000;
  if (filterKey === 'out_384k') return maxOut >= 393_216;
  if (filterKey === 'thinking') return Boolean(caps.thinking_controllable);
  if (filterKey === 'route') return cat === 'route';
  if (filterKey === 'text_only') return !caps.vision;
  if (filterKey === 'direct_model') return cat !== 'route';
  return true;
}

function orderDisplayedModels(models, filterKey) {
  const filtered = models.filter(m => modelMatchesFilter(m, filterKey));
  if (filterKey === 'all') {
    const routes = filtered.filter(m => String(m.category || '').toLowerCase() === 'route');
    const direct = filtered.filter(m => String(m.category || '').toLowerCase() !== 'route');
    return [...routes, ...direct];
  }
  return filtered;
}

function parseFilterKeyword(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\s`"'“”‘’()（）[\]【】]+/g, '').toLowerCase();
  return FILTER_ALIASES[cleaned] || null;
}

function parseOptionToken(tok) {
  const t = String(tok || '').replace(/[\s`"'“”‘’]+/g, '').toLowerCase();
  if (!t) return null;
  if (Object.hasOwn(THINK_TOKEN_MAP, t)) return ['thinking', THINK_TOKEN_MAP[t]];
  if (Object.hasOwn(CTX_TOKEN_MAP, t)) return ['context', CTX_TOKEN_MAP[t]];
  for (const ep of ['effort=', 'reasoning_effort=', '思考强度=', '强度=']) {
    if (t.startsWith(ep)) {
      const ef = t.slice(ep.length);
      if (['auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'].includes(ef)) {
        return ['reasoningEffort', ef];
      }
    }
  }
  for (const prefix of ['最大输出', '输出', '出', 'max=', 'out=']) {
    if (t.startsWith(prefix)) {
      const rest = t.slice(prefix.length);
      if (Object.hasOwn(OUT_VALUE_MAP, rest)) return ['output', OUT_VALUE_MAP[rest]];
    }
  }
  if (t.endsWith('输出')) {
    const rest = t.slice(0, -2);
    if (Object.hasOwn(OUT_VALUE_MAP, rest)) return ['output', OUT_VALUE_MAP[rest]];
  }
  if (Object.hasOwn(OUT_VALUE_MAP, t)) return ['output', OUT_VALUE_MAP[t]];
  return null;
}

function parseSwitchOptions(tokens) {
  const opts = {};
  const remaining = [...tokens];
  while (remaining.length) {
    const parsed = parseOptionToken(remaining[remaining.length - 1]);
    if (!parsed) break;
    const [k, v] = parsed;
    if (!Object.hasOwn(opts, k)) opts[k] = v;
    remaining.pop();
  }
  return { remaining, opts };
}

function parseChatCommand(text) {
  if (!text || typeof text !== 'string') return null;
  const stripped = text.trim();
  if (!stripped || stripped.includes('\n') || stripped.length > 100) return null;
  if (OPEN_MENU_RE.test(stripped)) return { action: 'list', target: 'all', opts: {} };
  const fm = FILTER_CMD_RE.exec(stripped);
  if (fm) {
    const fk = parseFilterKeyword(fm[1]);
    if (fk) return { action: 'list', target: fk, opts: {} };
  }
  const sm = SWITCH_RE.exec(stripped);
  if (!sm) return null;
  const body = sm[1].trim().replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, '');
  if (!body || body.length > 80 || CONVERSATION_NOISE_RE.test(body)) return null;
  const fk = parseFilterKeyword(body);
  if (fk) return { action: 'list', target: fk, opts: {} };
  const { remaining, opts } = parseSwitchOptions(body.split(/\s+/));
  if (!remaining.length || remaining.length > 3) return null;
  const target = remaining.join(' ').replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, '');
  if (!target || target.length > 64) return null;
  return { action: 'switch', target, opts };
}

function resolveModel(query, models) {
  const raw = String(query || '').trim();
  const lower = raw.toLowerCase();
  for (const m of models) if (m.id.toLowerCase() === lower) return { matched: m, candidates: [m] };
  for (const m of models) if (typeof m.internal_key === 'string' && m.internal_key.toLowerCase() === lower) return { matched: m, candidates: [m] };
  const qNorm = norm(raw);
  if (!qNorm) return { matched: null, candidates: [] };
  const normHits = models.filter(m => norm(m.id) === qNorm);
  if (normHits.length === 1) return { matched: normHits[0], candidates: normHits };
  const prefixHits = models.filter(m => norm(m.id).startsWith(qNorm));
  if (prefixHits.length === 1) return { matched: prefixHits[0], candidates: prefixHits };
  if (prefixHits.length > 1) return { matched: null, candidates: prefixHits };
  const subHits = models.filter(m => norm(m.id).includes(qNorm));
  if (subHits.length === 1) return { matched: subHits[0], candidates: subHits };
  return { matched: null, candidates: subHits };
}

function resolveSettings(info, opts = {}) {
  const { maxCtx, maxOut, winOpts, outOpts } = computeMaxLimits(info);
  const caps = info.capabilities || {};
  const canThinkCtrl = Boolean(caps.thinking_controllable);
  const warnings = [];

  let chosenCtx = maxCtx;
  if (Number.isSafeInteger(opts.context)) {
    if (winOpts.includes(opts.context)) {
      chosenCtx = opts.context;
    } else {
      const fit = winOpts.filter(x => x <= opts.context);
      chosenCtx = fit.length ? fit[fit.length - 1] : winOpts[0];
      warnings.push(`\`${info.id}\` 仅支持上下文 ${winOpts.map(fmtTokens).join(' / ')}（不支持 ${fmtTokens(opts.context)}），已自动设为 ${fmtTokens(chosenCtx)}`);
    }
  }

  const ctxOutCap = chosenCtx <= 200_000 ? 131_072 : maxOut;
  const effOutOpts = outOpts.filter(x => x <= ctxOutCap);
  const safeOutOpts = effOutOpts.length ? effOutOpts : [Math.min(maxOut, ctxOutCap)];
  const effMaxOut = safeOutOpts[safeOutOpts.length - 1];

  let chosenOut = effMaxOut;
  if (Number.isSafeInteger(opts.output)) {
    if (safeOutOpts.includes(opts.output)) {
      chosenOut = opts.output;
    } else {
      const fit = safeOutOpts.filter(x => x <= opts.output);
      chosenOut = fit.length ? fit[fit.length - 1] : safeOutOpts[0];
      if (opts.output > maxOut) {
        warnings.push(`\`${info.id}\` 最大输出上限为 ${fmtTokens(maxOut)}（不支持 ${fmtTokens(opts.output)}），已自动设为 ${fmtTokens(chosenOut)}`);
      } else if (chosenCtx <= 200_000 && opts.output > ctxOutCap) {
        warnings.push(`200K 上下文下最大输出上限为 ${fmtTokens(ctxOutCap)}，已自动下调为 ${fmtTokens(chosenOut)}`);
      } else {
        warnings.push(`已将输出档位对齐到 \`${info.id}\` 支持的 ${fmtTokens(chosenOut)}`);
      }
    }
  }

  let thinking = null;
  if (opts.thinking === 'enabled' || opts.thinking === 'disabled') {
    if (canThinkCtrl) thinking = opts.thinking;
    else warnings.push(`\`${info.id}\` 不支持手动开关思考，已保持默认`);
  }
  const reasoningEffort = opts.reasoningEffort && opts.reasoningEffort !== 'auto'
    ? opts.reasoningEffort
    : null;
  return { chosenCtx, chosenOut, thinking, reasoningEffort, warnings, maxCtx, maxOut, winOpts, outOpts };
}

function formatEntryLine(idx, m, currentModel) {
  const mark = m.id === currentModel ? ' [当前]' : '';
  const { maxCtx, maxOut } = computeMaxLimits(m);
  const caps = m.capabilities || {};
  const ctxTag = maxCtx >= 1_000_000 ? fmtTokens(maxCtx) : `${fmtTokens(maxCtx)}(无1M)`;
  const outTag = `出${fmtTokens(maxOut)}`;
  const visTag = caps.vision ? '可传图' : '仅文本';
  const thinkTag = caps.thinking_controllable ? '思考可控' : '';
  const tags = [ctxTag, outTag, visTag, thinkTag].filter(Boolean).join(' / ');
  const extra = m.summary ? ` — ${m.summary}` : '';
  return `${idx}. \`${m.id}\`${mark}（${tags}）${extra}`;
}

function formatMenu(current, allModels, displayed, filterKey) {
  const curModel = String(current?.model || '');
  const curInfo = allModels.find(m => m.id === curModel);
  const ctxStr = Number.isSafeInteger(current?.context_length) ? `${current.context_length.toLocaleString('en-US')} (${fmtTokens(current.context_length)})` : '默认';
  const outStr = Number.isSafeInteger(current?.max_tokens) ? `${current.max_tokens.toLocaleString('en-US')} (${fmtTokens(current.max_tokens)})` : '默认';
  const thinkStr = current?.thinking === 'enabled' ? '强制开启' : current?.thinking === 'disabled' ? '已关闭' : '默认';

  const lines = [
    `当前模型：\`${curModel || '未设置'}\``,
    `• 当前配置：上下文 ${ctxStr} · 最大输出 ${outStr} · 思考 ${thinkStr}`,
  ];
  if (curInfo) {
    const { winOpts, outOpts } = computeMaxLimits(curInfo);
    const caps = curInfo.capabilities || {};
    const vis = caps.vision ? '可传图' : '仅文本';
    const thk = caps.thinking_controllable ? '思考可控' : '思考自动';
    lines.push(`• 该模型能力：${vis} · ${thk} · 窗口[${winOpts.map(fmtTokens).join('/')}] · 输出[${outOpts.map(fmtTokens).join('/')}]`);
  }

  const labelMap = Object.fromEntries(FILTER_TABS.map(t => [t.key, t.label]));
  const filterLabel = labelMap[filterKey] || EXTRA_FILTER_LABELS[filterKey] || '全部';
  const pills = FILTER_TABS.map(t => {
    const cnt = allModels.filter(m => modelMatchesFilter(m, t.key)).length;
    return t.key === filterKey ? `[${t.label}(${cnt})]` : `${t.label}(${cnt})`;
  });
  lines.push('', `📌 筛选视图（当前：${filterLabel} · ${displayed.length} 项）：`, pills.join(' · '), '');

  if (!displayed.length) {
    lines.push('（该筛选条件下暂无模型，请回复 `全部` 查看全部模型）');
  } else if (filterKey === 'all') {
    const routes = displayed.filter(m => String(m.category || '').toLowerCase() === 'route');
    const direct = displayed.filter(m => String(m.category || '').toLowerCase() !== 'route');
    let idx = 1;
    if (routes.length) {
      lines.push(`【路由档位（${routes.length}）】`);
      for (const m of routes) lines.push(formatEntryLine(idx++, m, curModel));
      lines.push('');
    }
    if (direct.length) {
      lines.push(`【具体模型（${direct.length}）】`);
      for (const m of direct) lines.push(formatEntryLine(idx++, m, curModel));
    }
  } else {
    displayed.forEach((m, i) => lines.push(formatEntryLine(i + 1, m, curModel)));
  }

  lines.push(
    '',
    '💡 操作方式（5 分钟内直接回复即可）：',
    '• 回复序号（如 `7`）或模型名（如 `Qwen4-Max`）→ 立即切换，自动设为该模型实测最大上下文与最大输出',
    '• 回复筛选词（`可传图` / `1M窗口` / `384K输出` / `思考可控` / `路由档位` / `仅文本` / `全部`）→ 筛选选项',
    '• 可选附带参数（如 `7 200k`、`Qwen4-Max 思考关`、`切换模型 Qwen3.8-Max 128k`）；回复 `取消` 退出选单',
  );
  return lines.join('\n');
}

function buildSwitchReply(matched, settings) {
  const { chosenCtx, chosenOut, thinking, warnings, maxCtx, maxOut, winOpts, outOpts } = settings;
  const caps = matched.capabilities || {};
  const vis = caps.vision ? '可传图' : '仅文本（不支持看图）';
  const canThink = Boolean(caps.thinking_controllable);
  const thinkCap = canThink ? '思考可控' : (caps.reasoning ? '支持思考（自动）' : '默认');
  const capLine = [vis, thinkCap, matched.summary || ''].filter(Boolean).join(' · ');
  const ctxNote = chosenCtx === maxCtx ? '已设为该模型最大' : `手动指定，最大支持 ${fmtTokens(maxCtx)}`;
  const outNote = chosenOut === maxOut ? '已设为该模型最大' : `当前上限 ${fmtTokens(chosenOut)}，模型最大 ${fmtTokens(maxOut)}`;
  const thinkLabel = thinking === 'enabled' ? '强制开启' : thinking === 'disabled' ? '已关闭' : '默认';
  const thinkHint = canThink
    ? `（可发 \`切换模型 ${matched.id} 思考关\` / \`思考开\` 调整）`
    : '（该模型由上游自动控制思考）';
  const warnBlock = warnings.length ? '\n' + warnings.map(w => `⚠️ ${w}`).join('\n') : '';
  return [
    `✅ 已切换模型：\`${matched.id}\``,
    `• 上下文窗口：\`${chosenCtx.toLocaleString('en-US')}\`（${fmtTokens(chosenCtx)}，${ctxNote}；可选：${winOpts.map(fmtTokens).join(' / ')}）`,
    `• 最大输出：\`${chosenOut.toLocaleString('en-US')}\`（${fmtTokens(chosenOut)}，${outNote}；可选：${outOpts.map(fmtTokens).join(' / ')}）`,
    `• 思考模式：${thinkLabel}${thinkHint}`,
    `• 能力：${capLine}`,
    `• 生效范围：已保存为全局默认，下一条消息及所有端立即生效${warnBlock}`,
  ].join('\n');
}

function buildCompatBundle(models, describe, probeStatus = null) {
  const described = models.map(describe);
  const filters = FILTER_TABS.map(t => ({
    key: t.key,
    label: t.label,
    count: described.filter(m => modelMatchesFilter(m, t.key)).length,
  }));
  const modelSpecs = described.map(m => {
    const { maxCtx, maxOut, winOpts, outOpts } = computeMaxLimits(m);
    const caps = m.capabilities || {};
    return {
      id: m.id,
      category: m.category || 'model',
      summary: m.summary || '',
      internal_key: m.internal_key || null,
      max_context_tokens: maxCtx,
      max_output_tokens: maxOut,
      context_window_options: winOpts,
      max_output_tokens_options: outOpts,
      vision: Boolean(caps.vision),
      reasoning: Boolean(caps.reasoning),
      thinking_controllable: Boolean(caps.thinking_controllable),
      tool_format: caps.tool_format || 'json',
      model_revision: m.model_revision,
    };
  });
  const stableCore = {
    schema_version: 1,
    refresh_interval_seconds: REFRESH_INTERVAL_SECONDS,
    cli_version: models.find(m => m.cliVersion)?.cliVersion || null,
    filters,
    models: modelSpecs,
    output_sanitizers: OUTPUT_SANITIZERS,
    chat_commands: {
      picker_ttl_seconds: Math.floor(PICKER_TTL_MS / 1000),
      filter_tabs: FILTER_TABS,
    },
  };
  const revision = createHash('sha256').update(JSON.stringify(stableCore)).digest('hex').slice(0, 16);
  const probe = probeStatus
    ? {
        check_interval_seconds: probeStatus.check_interval_seconds,
        probed_cli_version: probeStatus.probed_cli_version ?? null,
        probed_at: probeStatus.probed_at ?? null,
        last_checked_at: probeStatus.last_checked_at ?? null,
        next_check_at: probeStatus.next_check_at ?? null,
        status: probeStatus.status || 'idle',
        probing: Boolean(probeStatus.probing),
      }
    : null;
  return { ...stableCore, revision, generated_at: new Date().toISOString(), ...(probe ? { probe } : {}) };
}

function createChatCommandController() {
  const pickers = new Map();

  function getPicker(sk) {
    const entry = pickers.get(sk);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      pickers.delete(sk);
      return null;
    }
    return entry;
  }

  function setPicker(sk, displayed, allModels, filter) {
    if (pickers.size >= MAX_PICKER_SESSIONS && !pickers.has(sk)) {
      const oldest = pickers.keys().next().value;
      if (oldest !== undefined) pickers.delete(oldest);
    }
    pickers.set(sk, {
      displayedIds: displayed.map(m => m.id),
      allIds: allModels.map(m => m.id),
      filter,
      expiresAt: Date.now() + PICKER_TTL_MS,
    });
  }

  function handle({ text, session_key: sessionKey = 'default', current = {} }, describedModels) {
    if (!text || typeof text !== 'string') return { handled: false };
    const sk = String(sessionKey || 'default');
    const parsed = parseChatCommand(text);
    const active = getPicker(sk);

    if (!parsed && !active) return { handled: false };

    let cmd = parsed;
    if (!cmd && active) {
      const stripped = text.trim();
      if (!stripped || stripped.includes('\n') || stripped.length > 80) {
        pickers.delete(sk);
        return { handled: false };
      }
      if (CANCEL_RE.test(stripped)) {
        pickers.delete(sk);
        return { handled: true, reply: `已取消模型切换，继续保持当前模型：\`${current?.model || '未设置'}\`。`, apply: null };
      }
      const fk = parseFilterKeyword(stripped);
      if (fk) {
        cmd = { action: 'list', target: fk, opts: {} };
      } else {
        const im = INDEX_PICK_RE.exec(stripped);
        if (im) {
          const idx = Number(im[1]);
          const extra = im[2] ? im[2].trim().split(/\s+/) : [];
          const { remaining, opts } = parseSwitchOptions(extra);
          if (!remaining.length && idx >= 1 && idx <= active.displayedIds.length) {
            cmd = { action: 'index', target: idx, opts };
          } else if (!remaining.length && !extra.length && idx > active.displayedIds.length) {
            return { handled: true, reply: `序号 \`${idx}\` 超出当前列表范围（请输入 \`1\`–\`${active.displayedIds.length}\`，或回复 \`取消\`）。`, apply: null };
          } else {
            pickers.delete(sk);
            return { handled: false };
          }
        } else if (!CONVERSATION_NOISE_RE.test(stripped)) {
          const { remaining, opts } = parseSwitchOptions(stripped.split(/\s+/));
          if (remaining.length >= 1 && remaining.length <= 3) {
            const candidate = remaining.join(' ').replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, '');
            const { matched } = resolveModel(candidate, describedModels);
            if (matched) cmd = { action: 'switch', target: matched.id, opts };
            else { pickers.delete(sk); return { handled: false }; }
          } else {
            pickers.delete(sk);
            return { handled: false };
          }
        } else {
          pickers.delete(sk);
          return { handled: false };
        }
      }
    }

    if (cmd.action === 'list') {
      const filterKey = cmd.target || 'all';
      const displayed = orderDisplayedModels(describedModels, filterKey);
      setPicker(sk, displayed, describedModels, filterKey);
      return { handled: true, reply: formatMenu(current, describedModels, displayed, filterKey), apply: null };
    }

    let matched = null;
    let candidates = [];
    if (cmd.action === 'index') {
      const pickedId = active.displayedIds[cmd.target - 1];
      ({ matched, candidates } = resolveModel(pickedId, describedModels));
      if (!matched) {
        pickers.delete(sk);
        return { handled: true, reply: `❌ 模型 \`${pickedId}\` 已不在当前代理列表中，请重新发送 \`切换模型\`。`, apply: null };
      }
    } else {
      ({ matched, candidates } = resolveModel(cmd.target, describedModels));
    }

    if (!matched) {
      if (candidates.length) {
        setPicker(sk, candidates, describedModels, 'all');
        const lines = [`匹配到多个模型（共 ${candidates.length} 个），直接回复序号即可切换：`];
        candidates.forEach((m, i) => lines.push(formatEntryLine(i + 1, m, String(current?.model || ''))));
        lines.push(`\n也可发：\`切换模型 ${candidates[0].id}\` 或回复 \`取消\``);
        return { handled: true, reply: lines.join('\n'), apply: null };
      }
      const allNames = describedModels.map(m => `\`${m.id}\``).join('、');
      return { handled: true, reply: `❌ 未找到模型 \`${cmd.target}\`。\n\n可用模型：${allNames}\n发送 \`切换模型\` 可打开带筛选和序号的完整选单。`, apply: null };
    }

    pickers.delete(sk);
    const settings = resolveSettings(matched, cmd.opts);
    const caps = matched.capabilities || {};
    return {
      handled: true,
      reply: buildSwitchReply(matched, settings),
      apply: {
        model: matched.id,
        context_length: settings.chosenCtx,
        max_tokens: settings.chosenOut,
        supports_vision: Boolean(caps.vision),
        qoder_thinking: settings.thinking,
        ...(settings.reasoningEffort ? { qoder_reasoning_effort: settings.reasoningEffort } : {}),
      },
    };
  }

  return { handle };
}

module.exports = {
  REFRESH_INTERVAL_SECONDS,
  buildCompatBundle,
  createChatCommandController,
  parseChatCommand,
};
