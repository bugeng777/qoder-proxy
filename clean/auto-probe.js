'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { sanitizeModelCap } = require('./capabilities');

const execFileAsync = promisify(execFile);

const DAILY_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SCHEDULER_TICK_MS = 15 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_CALL_TIMEOUT_MS = 45_000;

const KNOWN_ROUTE_IDS = new Set(['auto', 'Fast', 'Ultimate', 'Efficient', 'Sonus', 'Cantus']);

const KNOWN_MODEL_SUMMARIES = {
  auto: '自动路由 · 均衡速度与能力',
  Fast: '极速路由 · 低延迟日常交互',
  Ultimate: '旗舰路由 · 高难推理与复杂任务',
  Efficient: '省额路由 · 高效经济（200K）',
  Sonus: '均衡主力档位 · 综合编程与对话',
  Cantus: '深度旗舰档位 · 复杂长链路任务',
  'Qwen4-Max': '通义千问最新旗舰 · 思考可控',
  'Qwen3.8-Max': '通义千问 3.8 旗舰 · 思考可控',
  'Qwen3.8-Flash': '通义千问 3.8 快速版 · 思考可控',
  'MiniMax-M4': 'MiniMax 最新旗舰 · 长文/看图',
  'MiniMax-M3.1-Flash': 'MiniMax 快速版 · 轻量看图',
  'Step-5': '阶跃星辰旗舰 · 综合/看图',
  'Kimi-K3.1-Pro': 'Kimi 旗舰 · 看图/思考可控',
  'GLM-5.4': '智谱最新旗舰 · 纯文本（无看图）',
  'GLM-5.3': '智谱 5.3 旗舰 · 看图/思考可控',
  'GLM-5.3-Flash': '智谱 5.3 快速版 · 看图/思考可控',
  'DeepSeek-Flash': 'DeepSeek 快速主力 · 思考可控',
  'DeepSeek-V4-Pro': 'DeepSeek 深度旗舰 · 思考可控',
  'MiMo-V2.6-Pro': '小米 MiMo 旗舰 · 看图/推理',
};

function makeSolidRedPng(width = 32, height = 32) {
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 3;
      raw[p] = 255;
      raw[p + 1] = 0;
      raw[p + 2] = 0;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

const RED_PNG_B64 = makeSolidRedPng(32, 32);

function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${randomUUID()}`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function generateSummary(modelId, cap, existingSummary) {
  if (typeof existingSummary === 'string' && existingSummary.trim()) {
    // Keep curated summary unless vision capability flipped on a text-only label
    const hasTextOnlyTag = /纯文本|无看图/.test(existingSummary);
    if (cap.vision === true && hasTextOnlyTag) {
      return existingSummary.replace(/纯文本（无看图）|纯文本|无看图/g, '可看图');
    }
    if (cap.vision === false && !hasTextOnlyTag) {
      return `${existingSummary.replace(/·?\s*可?看图\/?/g, '').trim()} · 纯文本`.slice(0, 160);
    }
    return existingSummary;
  }
  if (KNOWN_MODEL_SUMMARIES[modelId]) {
    return generateSummary(modelId, cap, KNOWN_MODEL_SUMMARIES[modelId]);
  }
  const parts = [];
  if (cap.category === 'route') parts.push('自动路由档位');
  else parts.push(`${modelId} 模型`);
  const tags = [];
  tags.push(cap.vision ? '看图' : '纯文本');
  if (cap.thinking_controllable) tags.push('思考可控');
  else if (cap.reasoning) tags.push('推理');
  if (Array.isArray(cap.context_windows) && cap.context_windows.includes(1_000_000)) tags.push('1M');
  if (Array.isArray(cap.output_options) && cap.output_options.includes(393_216)) tags.push('384K输出');
  return `${parts.join('')} · ${tags.join('/')}`.slice(0, 160);
}

function inferCategory(modelId, existingCategory) {
  if (existingCategory === 'route' || existingCategory === 'model') return existingCategory;
  return KNOWN_ROUTE_IDS.has(modelId) ? 'route' : 'model';
}

function defaultReadCliInfo(cliCommand) {
  return async () => {
    const cmd = cliCommand || process.env.CLI_COMMAND || path.join(os.homedir(), '.local/bin/qodercli');
    const [{ stdout: verOut }, { stdout: listOut }] = await Promise.all([
      execFileAsync(cmd, ['--version'], { timeout: 10_000 }),
      execFileAsync(cmd, ['--list-models'], { timeout: 20_000 }),
    ]);
    const cliVersion = verOut.trim();
    const names = listOut.trim().split(/\r?\n/).map(s => s.trim());
    if (names.shift() !== 'MODEL' || !names.length) {
      throw new Error('Invalid --list-models output');
    }
    const modelIds = names
      .filter(s => /^[\w][\w.:-]*$/.test(s))
      .map(s => (s.toLowerCase() === 'auto' ? 'auto' : s));
    if (!modelIds.length) throw new Error('No models returned by CLI');
    return { cliVersion, modelIds };
  };
}

function runCliProbe(cliCommand, model, extraArgs, stdinStr, { timeout = DEFAULT_CALL_TIMEOUT_MS, configDir = null } = {}) {
  return new Promise(resolve => {
    const cmd = cliCommand || process.env.CLI_COMMAND || path.join(os.homedir(), '.local/bin/qodercli');
    const userSettings = path.join(os.homedir(), '.qoder/settings.json');
    const args = [
      ...(configDir ? ['--config-dir', configDir, ...(fs.existsSync(userSettings) ? ['--settings', userSettings] : [])] : []),
      '--print', '--output-format', 'stream-json',
      '--model', model,
      '--tools', '', '--strict-mcp-config', '--permission-mode', 'dont_ask',
      '--disallowed-tools', 'ImageUnderstand,mcp_call,mcp_get,mcp_list',
      '--no-session-persistence', '--setting-sources', 'user',
      ...extraArgs,
    ];
    const t0 = Date.now();
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    let spawnError = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    timer.unref();
    child.stdout.on('data', c => outChunks.push(c));
    child.stderr.on('data', c => errChunks.push(c));
    child.stdin.on('error', () => {});
    child.on('error', err => { spawnError = err; });
    child.stdin.end(stdinStr);
    child.on('close', code => {
      clearTimeout(timer);
      const ms = Date.now() - t0;
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const records = [];
      let hasThinkingBlock = false;
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          records.push(rec);
          if (rec.type === 'assistant' && Array.isArray(rec.message?.content)) {
            if (rec.message.content.some(b => b?.type === 'thinking' && (b.thinking || b.text))) {
              hasThinkingBlock = true;
            }
          }
          if (rec.type === 'stream_event' && rec.event?.delta?.type === 'thinking_delta') {
            hasThinkingBlock = true;
          }
        } catch {
          // Ignore non-JSON stderr/noise lines
        }
      }
      const result = records.findLast(x => x.type === 'result') || null;
      const modelUsageKeys = result?.modelUsage ? Object.keys(result.modelUsage) : [];
      resolve({
        code,
        timedOut,
        ms,
        text: (result?.result ?? '').trim(),
        isError: Boolean(spawnError || timedOut || result?.is_error || code !== 0),
        ratio: result?.usage?.context_usage_ratio ?? null,
        internalKey: modelUsageKeys[0] || null,
        hasThinkingBlock,
        stderr: stderr.slice(0, 6000),
      });
    });
  });
}

function makeTempConfigDir(internalKey, maxTokens) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-probe-'));
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ model: { preferences: { [internalKey]: { maxTokens } } } }),
    { mode: 0o600 }
  );
  const auth = path.join(os.homedir(), '.qoder/.auth');
  if (fs.existsSync(auth)) fs.symlinkSync(auth, path.join(dir, '.auth'), 'dir');
  return dir;
}

async function probeSingleModel(model, { cliCommand, existing = null, timeout = DEFAULT_CALL_TIMEOUT_MS, runCall = runCliProbe } = {}) {
  const call = (extraArgs, stdinStr, opts = {}) =>
    runCall(cliCommand, model, extraArgs, stdinStr, { timeout, ...opts });

  // 1. Baseline check
  const base = await call(['--system-prompt', 'Reply with ONLY the number.'], '17 * 23 = ?');
  if (base.isError && existing) {
    return { ok: false, preserved: true, entry: existing };
  }

  // 2. Vision check (32x32 solid red PNG)
  const imgPayload = JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: RED_PNG_B64 } },
        { type: 'text', text: '只回答一个中文颜色词：这张图片是什么纯色？' },
      ],
    },
  }) + '\n';
  const vis = await call(
    ['--input-format', 'stream-json', '--system-prompt', 'Identify the image color concisely in Chinese.'],
    imgPayload
  );
  const visionVerified = !vis.isError && /(红|red|#ff0000)/i.test(vis.text);

  // 3. Thinking controllability
  const thOn = await call(
    ['--thinking', 'enabled', '--thinking-budget', '1024', '--system-prompt', 'Reply with ONLY the number.'],
    '19 * 27 = ?'
  );
  const thOff = await call(
    ['--thinking', 'disabled', '--system-prompt', 'Reply with ONLY the number.'],
    '19 * 27 = ?'
  );
  const reasoning = Boolean(base.hasThinkingBlock || thOn.hasThinkingBlock || existing?.reasoning || !thOn.isError);
  const thinkingControllable = !thOff.isError && !thOff.hasThinkingBlock;

  // 4. Context window check (200K vs 1M)
  const ctx200 = await call(['--debug', '--context-window', '200000', '--system-prompt', 'Reply ONLY OK.'], 'hi');
  const ctx1m = await call(['--debug', '--context-window', '1000000', '--system-prompt', 'Reply ONLY OK.'], 'hi');
  const ctx200Ignored = /Ignoring context window/i.test(ctx200.stderr || '');
  const ctx1mIgnored = /Ignoring context window/i.test(ctx1m.stderr || '');
  const acceptedWindows = [];
  if (!ctx200.isError && !ctx200Ignored && ctx200.ratio) acceptedWindows.push(200_000);
  if (!ctx1m.isError && !ctx1mIgnored && ctx1m.ratio) {
    if (!ctx200.ratio || ctx1m.ratio < ctx200.ratio * 0.5) acceptedWindows.push(1_000_000);
  }
  if (!acceptedWindows.length) {
    acceptedWindows.push(...(existing?.context_windows?.length ? existing.context_windows : [200_000]));
  }
  const maxCtx = acceptedWindows[acceptedWindows.length - 1];

  // 5. Output token ceiling check (preset 32k + model.preferences tiers)
  const internalKey = base.internalKey || thOn.internalKey || ctx200.internalKey || existing?.internal_key || null;
  let outputOptions = [16384, 32768];
  if (internalKey && process.platform === 'darwin') {
    const testOutputCap = async lim => {
      const dir = makeTempConfigDir(internalKey, lim);
      try {
        const extra = [
          '--debug',
          ...(lim > 200_000 && acceptedWindows.includes(1_000_000) ? ['--context-window', '1000000'] : []),
          '--system-prompt', 'Reply ONLY OK.',
        ];
        const res = await call(extra, 'hi', { configDir: dir });
        return !res.isError;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    if (maxCtx >= 1_000_000 && await testOutputCap(393_216)) {
      outputOptions = [16384, 32768, 65536, 131072, 262144, 393216];
    } else if (maxCtx > 131_072 && await testOutputCap(131_072)) {
      if (maxCtx > 262_144 && await testOutputCap(262_144)) {
        outputOptions = [16384, 32768, 65536, 131072, 262144];
      } else {
        outputOptions = [16384, 32768, 65536, 131072];
      }
    } else if (maxCtx > 65_536 && await testOutputCap(65_536)) {
      outputOptions = [16384, 32768, 65536];
    }
  } else if (existing?.output_options?.length) {
    outputOptions = existing.output_options.filter(n => n <= maxCtx);
    if (!outputOptions.length) outputOptions = [16384, 32768];
  }

  // 6. Tool call dialect check
  const toolSys = '[Tool Protocol] 以下工具可供调用：\n[{"name":"ping","description":"Return pong","parameters":{"type":"object","properties":{"msg":{"type":"string"}},"required":["msg"]}}]\n调用工具时，整条回复只能是一个合法的 JSON 对象：{"tool_calls":[{"name":"工具名称","arguments":{}}]}';
  const tc = await call(['--system-prompt', toolSys], '请调用 ping 工具，msg 传 "hi"。');
  let toolFormat = existing?.tool_format || 'json';
  if (!tc.isError && tc.text) {
    if (/"tool_calls"\s*:/.test(tc.text)) toolFormat = 'json';
    else if (/<[｜|]{1,2}DSML/i.test(tc.text)) toolFormat = 'dsml';
    else if (/<tool_call>/i.test(tc.text)) toolFormat = 'hermes_xml';
    else toolFormat = 'other';
  }

  const category = inferCategory(model, existing?.category);
  const rawEntry = {
    ...(internalKey ? { internal_key: internalKey } : {}),
    category,
    vision: visionVerified,
    reasoning,
    thinking_controllable: thinkingControllable,
    context_windows: acceptedWindows,
    output_options: outputOptions,
    max_output_tokens: outputOptions[outputOptions.length - 1],
    tool_format: toolFormat,
    ...(Number.isSafeInteger(base.ms) && base.ms > 0 ? { latency_ms: base.ms } : {}),
  };
  rawEntry.summary = generateSummary(model, rawEntry, existing?.summary);
  const clean = sanitizeModelCap(rawEntry);
  if (!clean) {
    return { ok: false, preserved: Boolean(existing), entry: existing || null };
  }
  return {
    ok: !base.isError,
    preserved: false,
    entry: { ...clean, max_output_tokens: clean.output_options[clean.output_options.length - 1] },
  };
}

function isCheckDue({ state, now = Date.now(), intervalMs = DAILY_CHECK_INTERVAL_MS } = {}) {
  const lastChecked = parseTimestamp(state?.last_checked_at);
  if (lastChecked == null) return true;
  return now - lastChecked >= intervalMs;
}

function evaluateProbeNeed({
  cliVersion,
  modelIds,
  capabilities,
  state,
  now = Date.now(),
  cooldownMs = FAILURE_COOLDOWN_MS,
  force = false,
}) {
  const models = Array.isArray(modelIds) ? [...new Set(modelIds)] : [];
  if (!models.length) {
    return { shouldProbe: false, mode: 'none', reason: 'no_models', targetModels: [] };
  }
  if (force) {
    return { shouldProbe: true, mode: 'full', reason: 'manual', targetModels: models };
  }

  const failedAt = parseTimestamp(state?.last_failed_at);
  const inFailureCooldown =
    failedAt != null &&
    now - failedAt < cooldownMs &&
    state?.last_failed_version === cliVersion;

  const existingModels = capabilities?.models && typeof capabilities.models === 'object' ? capabilities.models : {};
  const probedVersion = capabilities?.cli_version || null;

  if (!probedVersion || probedVersion !== cliVersion) {
    if (inFailureCooldown) {
      return { shouldProbe: false, mode: 'none', reason: 'failure_cooldown', targetModels: [] };
    }
    return {
      shouldProbe: true,
      mode: 'full',
      reason: probedVersion ? 'cli_version_changed' : 'capabilities_missing',
      targetModels: models,
    };
  }

  const missing = models.filter(id => !Object.hasOwn(existingModels, id));
  if (missing.length) {
    if (inFailureCooldown) {
      return { shouldProbe: false, mode: 'none', reason: 'failure_cooldown', targetModels: [] };
    }
    return {
      shouldProbe: true,
      mode: 'incremental',
      reason: 'new_models_detected',
      targetModels: missing,
    };
  }

  return { shouldProbe: false, mode: 'none', reason: 'up_to_date', targetModels: [] };
}

function createAutoProber({
  stateDir = path.join(os.homedir(), '.local/state/qorder-local'),
  cliCommand = process.env.CLI_COMMAND || path.join(os.homedir(), '.local/bin/qodercli'),
  intervalMs = Number(process.env.QODER_PROBE_CHECK_INTERVAL_MS) || DAILY_CHECK_INTERVAL_MS,
  tickMs = SCHEDULER_TICK_MS,
  cooldownMs = FAILURE_COOLDOWN_MS,
  concurrency = DEFAULT_CONCURRENCY,
  readCliInfo = null,
  probeModel = null,
  onCapabilitiesUpdated = null,
  nowFn = () => Date.now(),
  logger = console,
} = {}) {
  const capFile = path.join(stateDir, 'model-capabilities.json');
  const stateFile = path.join(stateDir, 'probe-state.json');
  const getCliInfo = readCliInfo || defaultReadCliInfo(cliCommand);
  const runModelProbe = probeModel || ((model, ctx) => probeSingleModel(model, { cliCommand, ...ctx }));

  let state = loadInitialState();
  let activeRun = null;
  let timer = null;

  function loadInitialState() {
    const saved = readJsonSafe(stateFile) || {};
    const caps = readJsonSafe(capFile);
    const lastChecked = parseTimestamp(saved.last_checked_at);
    return {
      check_interval_seconds: Math.round(intervalMs / 1000),
      last_checked_at: saved.last_checked_at || null,
      next_check_at: lastChecked != null
        ? new Date(lastChecked + intervalMs).toISOString()
        : null,
      last_cli_version: saved.last_cli_version || caps?.cli_version || null,
      probed_cli_version: caps?.cli_version || saved.probed_cli_version || null,
      probed_at: caps?.probed_at || saved.probed_at || null,
      last_probed_at: saved.last_probed_at || null,
      last_reason: saved.last_reason || (caps ? 'up_to_date' : 'never_checked'),
      status: 'idle',
      probing: false,
      progress: null,
      last_error: saved.last_error || null,
      last_failed_version: saved.last_failed_version || null,
      last_failed_at: saved.last_failed_at || null,
    };
  }

  function persistState() {
    try {
      atomicWriteJson(stateFile, state);
    } catch {
      // State persistence is best-effort.
    }
  }

  function getStatus() {
    const caps = readJsonSafe(capFile);
    return {
      ...state,
      check_interval_seconds: Math.round(intervalMs / 1000),
      probed_cli_version: caps?.cli_version || state.probed_cli_version || null,
      probed_at: caps?.probed_at || state.probed_at || null,
      probed_model_count: caps?.models ? Object.keys(caps.models).length : 0,
    };
  }

  async function runProbe({ cliVersion, modelIds, mode, reason, targetModels, existingCaps }) {
    const now = nowFn();
    const total = targetModels.length;
    let completed = 0;
    let succeeded = 0;
    const prevModels = existingCaps?.models && typeof existingCaps.models === 'object' ? existingCaps.models : {};
    const nextModels = mode === 'incremental' ? { ...prevModels } : {};

    state = {
      ...state,
      status: 'probing',
      probing: true,
      last_cli_version: cliVersion,
      last_reason: reason,
      last_error: null,
      progress: { mode, reason, completed: 0, total, current: null },
    };
    persistState();
    logger.log?.(`[qoder-auto-probe] starting ${mode} probe (${reason}): cli=${cliVersion}, targets=${total}`);

    let cursor = 0;
    const workerCount = Math.max(1, Math.min(concurrency, total));
    async function worker() {
      while (cursor < total) {
        const model = targetModels[cursor++];
        state.progress = { mode, reason, completed, total, current: model };
        try {
          const existing = prevModels[model] || null;
          const res = await runModelProbe(model, { cliVersion, existing });
          if (res?.entry) {
            nextModels[model] = res.entry;
            if (res.ok) succeeded++;
          } else if (existing) {
            nextModels[model] = existing;
          }
        } catch (err) {
          logger.warn?.(`[qoder-auto-probe] probe failed for ${model}:`, err?.message || err);
          if (prevModels[model]) nextModels[model] = prevModels[model];
        } finally {
          completed++;
          state.progress = { mode, reason, completed, total, current: null };
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: workerCount }, worker));
      // Prune removed models only on a full re-probe with at least one successful result
      if (succeeded === 0) {
        throw new Error('All model probes failed; keeping previous capabilities.');
      }
      if (mode === 'full') {
        for (const id of modelIds) {
          if (!nextModels[id] && prevModels[id]) nextModels[id] = prevModels[id];
        }
      }
      const doneAt = nowFn();
      const probedDate = new Date(doneAt).toISOString().slice(0, 10);
      const payload = {
        cli_version: cliVersion,
        probed_at: probedDate,
        models: nextModels,
      };
      atomicWriteJson(capFile, payload);
      state = {
        ...state,
        status: 'idle',
        probing: false,
        probed_cli_version: cliVersion,
        probed_at: probedDate,
        last_probed_at: new Date(doneAt).toISOString(),
        last_checked_at: new Date(doneAt).toISOString(),
        next_check_at: new Date(doneAt + intervalMs).toISOString(),
        last_reason: reason,
        progress: null,
        last_error: null,
        last_failed_version: null,
        last_failed_at: null,
      };
      persistState();
      logger.log?.(`[qoder-auto-probe] finished ${mode} probe: cli=${cliVersion}, ok=${succeeded}/${total}, saved=${Object.keys(nextModels).length} models`);
      if (typeof onCapabilitiesUpdated === 'function') {
        await onCapabilitiesUpdated({ cliVersion, probedDate, modelCount: Object.keys(nextModels).length });
      }
      return { probed: true, mode, reason, cliVersion, succeeded, total };
    } catch (err) {
      const failAt = nowFn();
      state = {
        ...state,
        status: 'error',
        probing: false,
        progress: null,
        last_checked_at: new Date(failAt).toISOString(),
        next_check_at: new Date(failAt + intervalMs).toISOString(),
        last_error: String(err?.message || err).slice(0, 300),
        last_failed_version: cliVersion,
        last_failed_at: new Date(failAt).toISOString(),
      };
      persistState();
      logger.warn?.('[qoder-auto-probe] probe aborted:', state.last_error);
      return { probed: false, mode, reason, cliVersion, error: state.last_error };
    }
  }

  async function check({ force = false, ignoreSchedule = false, background = false } = {}) {
    if (activeRun) {
      return { started: false, running: true, status: getStatus() };
    }
    const now = nowFn();
    if (!force && !ignoreSchedule && !isCheckDue({ state, now, intervalMs })) {
      return { started: false, running: false, skipped: 'not_due', status: getStatus() };
    }

    let cliInfo;
    try {
      cliInfo = await getCliInfo();
    } catch (err) {
      const failAt = nowFn();
      state = {
        ...state,
        last_checked_at: new Date(failAt).toISOString(),
        next_check_at: new Date(failAt + intervalMs).toISOString(),
        last_error: `CLI check failed: ${err?.message || err}`.slice(0, 300),
      };
      persistState();
      logger.warn?.('[qoder-auto-probe] CLI version check failed:', err?.message || err);
      return { started: false, running: false, error: state.last_error, status: getStatus() };
    }

    const existingCaps = readJsonSafe(capFile);
    const decision = evaluateProbeNeed({
      cliVersion: cliInfo.cliVersion,
      modelIds: cliInfo.modelIds,
      capabilities: existingCaps,
      state,
      now: nowFn(),
      cooldownMs,
      force,
    });

    const checkedAt = nowFn();
    state = {
      ...state,
      last_cli_version: cliInfo.cliVersion,
      last_checked_at: new Date(checkedAt).toISOString(),
      next_check_at: new Date(checkedAt + intervalMs).toISOString(),
      last_reason: decision.reason,
      ...(decision.reason === 'up_to_date' ? { status: 'idle', last_error: null } : {}),
    };
    persistState();

    if (!decision.shouldProbe) {
      return { started: false, running: false, decision, status: getStatus() };
    }

    const task = runProbe({
      cliVersion: cliInfo.cliVersion,
      modelIds: cliInfo.modelIds,
      mode: decision.mode,
      reason: decision.reason,
      targetModels: decision.targetModels,
      existingCaps,
    }).finally(() => {
      activeRun = null;
    });
    activeRun = task;

    if (background) {
      task.catch(() => {});
      return { started: true, running: true, decision, status: getStatus() };
    }
    const result = await task;
    return { started: true, running: false, decision, result, status: getStatus() };
  }

  function startScheduler() {
    if (timer) return;
    // Check immediately if a daily check is due (or if capabilities are stale/missing),
    // then wake periodically to handle macOS sleep/wake without 24h setInterval drift.
    check({ background: true }).catch(() => {});
    timer = setInterval(() => {
      check({ background: true }).catch(() => {});
    }, Math.min(tickMs, intervalMs));
    timer.unref();
  }

  function stopScheduler() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    check,
    getStatus,
    startScheduler,
    stopScheduler,
    waitForActive: () => activeRun,
    paths: { capFile, stateFile },
  };
}

module.exports = {
  DAILY_CHECK_INTERVAL_MS,
  SCHEDULER_TICK_MS,
  FAILURE_COOLDOWN_MS,
  KNOWN_ROUTE_IDS,
  KNOWN_MODEL_SUMMARIES,
  makeSolidRedPng,
  generateSummary,
  inferCategory,
  isCheckDue,
  evaluateProbeNeed,
  probeSingleModel,
  runCliProbe,
  createAutoProber,
};
