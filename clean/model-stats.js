'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_RECENT_SAMPLES = 50;
const LOG_LINE_RE = /^(\S+)\s+POST\s+\/v1\/(?:chat\/completions|responses)\s+(\d{3})\s+(\{.*\})\s*$/;

function round1(value) {
  return Math.round(value * 10) / 10;
}

function median(samples) {
  if (!Array.isArray(samples) || !samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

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

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function emptyModelBucket() {
  return {
    success: 0,
    failed: 0,
    total_ms: 0,
    min_ms: null,
    max_ms: null,
    recent_ms: [],
    tool_requests: 0,
    tool_retries: 0,
    total_retries: 0,
    total_credits: 0,
    last_credits: null,
    last_ms: null,
    last_ok: null,
    last_at: null,
  };
}

function sanitizeBucket(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const b = emptyModelBucket();
  if (Number.isSafeInteger(raw.success) && raw.success >= 0) b.success = raw.success;
  if (Number.isSafeInteger(raw.failed) && raw.failed >= 0) b.failed = raw.failed;
  if (Number.isSafeInteger(raw.total_ms) && raw.total_ms >= 0) b.total_ms = raw.total_ms;
  if (Number.isSafeInteger(raw.min_ms) && raw.min_ms >= 0) b.min_ms = raw.min_ms;
  if (Number.isSafeInteger(raw.max_ms) && raw.max_ms >= 0) b.max_ms = raw.max_ms;
  if (Array.isArray(raw.recent_ms)) {
    b.recent_ms = raw.recent_ms
      .filter(n => Number.isSafeInteger(n) && n >= 0)
      .slice(-MAX_RECENT_SAMPLES);
  }
  if (Number.isSafeInteger(raw.tool_requests) && raw.tool_requests >= 0) b.tool_requests = raw.tool_requests;
  if (Number.isSafeInteger(raw.tool_retries) && raw.tool_retries >= 0) b.tool_retries = raw.tool_retries;
  if (Number.isSafeInteger(raw.total_retries) && raw.total_retries >= 0) b.total_retries = raw.total_retries;
  if (typeof raw.total_credits === 'number' && Number.isFinite(raw.total_credits) && raw.total_credits >= 0) {
    b.total_credits = raw.total_credits;
  }
  if (typeof raw.last_credits === 'number' && Number.isFinite(raw.last_credits) && raw.last_credits >= 0) {
    b.last_credits = raw.last_credits;
  }
  if (Number.isSafeInteger(raw.last_ms) && raw.last_ms >= 0) b.last_ms = raw.last_ms;
  if (typeof raw.last_ok === 'boolean') b.last_ok = raw.last_ok;
  if (typeof raw.last_at === 'string' && raw.last_at.trim()) b.last_at = raw.last_at;
  if (b.success + b.failed === 0) return null;
  return b;
}

function summarizeBucket(id, b) {
  const total = b.success + b.failed;
  const successRate = total > 0 ? round1((b.success / total) * 100) : null;
  const avgMs = total > 0 ? Math.round(b.total_ms / total) : null;
  const p50Ms = median(b.recent_ms);
  const toolRetryRate = b.tool_requests > 0 ? round1((b.tool_retries / b.tool_requests) * 100) : null;
  return {
    id,
    total,
    success: b.success,
    failed: b.failed,
    successRate,
    avgMs,
    p50Ms,
    minMs: b.min_ms,
    maxMs: b.max_ms,
    lastMs: b.last_ms,
    lastOk: b.last_ok,
    lastAt: b.last_at,
    toolRequests: b.tool_requests,
    toolRetries: b.tool_retries,
    totalRetries: b.total_retries,
    toolRetryRate,
    totalCredits: round4(b.total_credits || 0),
    avgCredits: total > 0 && b.total_credits > 0 ? round4(b.total_credits / total) : null,
    lastCredits: b.last_credits != null ? round4(b.last_credits) : null,
  };
}

function parseServerLogEntries(logFile) {
  if (!logFile) return [];
  try {
    const content = fs.readFileSync(logFile, 'utf8');
    const entries = [];
    for (const line of content.split(/\r?\n/)) {
      const m = LOG_LINE_RE.exec(line);
      if (!m) continue;
      const at = m[1];
      const status = Number(m[2]);
      let meta;
      try {
        meta = JSON.parse(m[3]);
      } catch {
        continue;
      }
      if (!meta || typeof meta.model !== 'string' || !meta.model.trim()) continue;
      const ms = Number.isFinite(meta.ms) && meta.ms >= 0 ? Math.round(meta.ms) : 0;
      entries.push({
        model: meta.model.trim(),
        ok: status < 400,
        ms,
        tools: Number.isSafeInteger(meta.tools) && meta.tools > 0 ? meta.tools : 0,
        retries: Number.isSafeInteger(meta.retries) && meta.retries > 0 ? meta.retries : 0,
        at,
      });
    }
    return entries;
  } catch {
    return [];
  }
}

function createModelStats({ file = null, seedLogFile = null, nowFn = () => Date.now() } = {}) {
  let store = {
    version: 1,
    since: new Date(nowFn()).toISOString(),
    updated_at: null,
    models: {},
  };

  function persist() {
    if (!file) return;
    try {
      atomicWriteJson(file, store);
    } catch {
      // Best-effort persistence.
    }
  }

  function applyRecord({ model, ok, ms, tools = 0, retries = 0, credits = null, at = null }) {
    if (!model || typeof model !== 'string') return;
    const elapsed = Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : 0;
    const toolCount = Number.isSafeInteger(tools) && tools > 0 ? tools : 0;
    const retryCount = Number.isSafeInteger(retries) && retries > 0 ? retries : 0;
    const timestamp = at || new Date(nowFn()).toISOString();

    let b = store.models[model];
    if (!b) {
      b = emptyModelBucket();
      store.models[model] = b;
    }
    if (ok) b.success += 1;
    else b.failed += 1;

    b.total_ms += elapsed;
    b.min_ms = b.min_ms == null ? elapsed : Math.min(b.min_ms, elapsed);
    b.max_ms = b.max_ms == null ? elapsed : Math.max(b.max_ms, elapsed);
    b.recent_ms.push(elapsed);
    if (b.recent_ms.length > MAX_RECENT_SAMPLES) b.recent_ms.shift();

    if (toolCount > 0) {
      b.tool_requests += 1;
      if (retryCount > 0) b.tool_retries += 1;
    }
    if (retryCount > 0) b.total_retries += retryCount;
    if (typeof credits === 'number' && Number.isFinite(credits) && credits >= 0) {
      b.total_credits = (b.total_credits || 0) + credits;
      b.last_credits = credits;
    }

    b.last_ms = elapsed;
    b.last_ok = Boolean(ok);
    b.last_at = timestamp;
    store.updated_at = timestamp;
  }

  // Load persisted stats if present; otherwise seed once from existing server.log when available.
  let loadedFromDisk = false;
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object' && raw.models && typeof raw.models === 'object') {
        const cleanModels = {};
        for (const [id, entry] of Object.entries(raw.models)) {
          const clean = sanitizeBucket(entry);
          if (clean) cleanModels[id] = clean;
        }
        store = {
          version: 1,
          since: typeof raw.since === 'string' && raw.since.trim() ? raw.since : store.since,
          updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : null,
          models: cleanModels,
        };
        loadedFromDisk = true;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('Model stats unavailable');
    }
  }

  if (!loadedFromDisk && seedLogFile) {
    const entries = parseServerLogEntries(seedLogFile);
    if (entries.length) {
      store.since = entries[0].at || store.since;
      for (const entry of entries) applyRecord(entry);
      persist();
    }
  }

  function record(event) {
    applyRecord(event);
    persist();
  }

  function reset() {
    store = {
      version: 1,
      since: new Date(nowFn()).toISOString(),
      updated_at: new Date(nowFn()).toISOString(),
      models: {},
    };
    persist();
  }

  function snapshot() {
    const rows = Object.entries(store.models)
      .map(([id, b]) => summarizeBucket(id, b))
      .sort((a, b) => b.total - a.total || (a.avgMs ?? Infinity) - (b.avgMs ?? Infinity) || a.id.localeCompare(b.id));

    let total = 0;
    let success = 0;
    let failed = 0;
    let totalMs = 0;
    let toolRequests = 0;
    let toolRetries = 0;
    let totalCredits = 0;
    for (const [id, b] of Object.entries(store.models)) {
      void id;
      const count = b.success + b.failed;
      total += count;
      success += b.success;
      failed += b.failed;
      totalMs += b.total_ms;
      toolRequests += b.tool_requests;
      toolRetries += b.tool_retries;
      totalCredits += b.total_credits || 0;
    }

    return {
      since: store.since,
      updatedAt: store.updated_at,
      totals: {
        total,
        success,
        failed,
        successRate: total > 0 ? round1((success / total) * 100) : null,
        avgMs: total > 0 ? Math.round(totalMs / total) : null,
        toolRequests,
        toolRetries,
        toolRetryRate: toolRequests > 0 ? round1((toolRetries / toolRequests) * 100) : null,
        totalCredits: round4(totalCredits),
      },
      models: rows,
    };
  }

  return { record, reset, snapshot };
}

module.exports = {
  MAX_RECENT_SAMPLES,
  createModelStats,
  parseServerLogEntries,
  median,
};
