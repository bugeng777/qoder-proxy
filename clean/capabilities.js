'use strict';
const fs = require('node:fs');
const { cliVersionAtLeast } = require('./version');

const VALID_KEY = /^[a-zA-Z0-9_.-]{1,64}$/;

function sanitizeModelCap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cap = {};
  if (typeof raw.internal_key === 'string' && VALID_KEY.test(raw.internal_key)) {
    cap.internal_key = raw.internal_key;
  }
  if (raw.category === 'route' || raw.category === 'model') cap.category = raw.category;
  if (typeof raw.summary === 'string' && raw.summary.trim()) cap.summary = raw.summary.trim().slice(0, 160);
  if (typeof raw.vision === 'boolean') cap.vision = raw.vision;
  if (typeof raw.reasoning === 'boolean') cap.reasoning = raw.reasoning;
  if (typeof raw.thinking_controllable === 'boolean') cap.thinking_controllable = raw.thinking_controllable;
  if (Array.isArray(raw.context_windows) && raw.context_windows.length &&
      raw.context_windows.every(n => Number.isSafeInteger(n) && n > 0)) {
    cap.context_windows = [...raw.context_windows].sort((a, b) => a - b);
  }
  if (Array.isArray(raw.output_options) && raw.output_options.length &&
      raw.output_options.every(n => Number.isSafeInteger(n) && n > 0 && n <= 393216)) {
    cap.output_options = [...raw.output_options].sort((a, b) => a - b);
  }
  if (typeof raw.tool_format === 'string' && /^[a-z0-9_-]{1,32}$/i.test(raw.tool_format)) {
    cap.tool_format = raw.tool_format;
  }
  if (Number.isSafeInteger(raw.latency_ms) && raw.latency_ms > 0) cap.latency_ms = raw.latency_ms;
  return Object.keys(cap).length ? cap : null;
}

function loadCapabilities(file, cliVersion) {
  if (!file) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || !data.models || typeof data.models !== 'object') return null;
    if (cliVersion && data.cli_version && !cliVersionAtLeast(cliVersion, data.cli_version)) return null;
    const models = {};
    for (const [id, entry] of Object.entries(data.models)) {
      const clean = sanitizeModelCap(entry);
      if (clean) models[id] = clean;
    }
    return {
      cli_version: typeof data.cli_version === 'string' ? data.cli_version : null,
      probed_at: typeof data.probed_at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.probed_at) ? data.probed_at : null,
      models,
    };
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Model capabilities unavailable');
    return null;
  }
}

module.exports = { loadCapabilities, sanitizeModelCap, VALID_KEY };
