'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const {
  DAILY_CHECK_INTERVAL_MS,
  isCheckDue,
  evaluateProbeNeed,
  generateSummary,
  probeSingleModel,
  createAutoProber,
} = require('../clean/auto-probe');
const { localApp } = require('../clean/local');
const { MODELS } = require('../clean/models');

function sampleCap(overrides = {}) {
  return {
    internal_key: 'dfmodel',
    category: 'model',
    summary: 'DeepSeek 快速主力 · 思考可控',
    vision: true,
    reasoning: true,
    thinking_controllable: true,
    context_windows: [200000, 1000000],
    output_options: [16384, 32768, 65536, 131072, 262144, 393216],
    max_output_tokens: 393216,
    tool_format: 'json',
    latency_ms: 4200,
    ...overrides,
  };
}

test('isCheckDue enforces 24-hour daily check cadence', () => {
  const t0 = Date.parse('2026-12-21T00:00:00.000Z');
  assert.equal(isCheckDue({ state: {}, now: t0 }), true);
  assert.equal(
    isCheckDue({ state: { last_checked_at: '2026-12-21T00:00:00.000Z' }, now: t0 + DAILY_CHECK_INTERVAL_MS - 1 }),
    false
  );
  assert.equal(
    isCheckDue({ state: { last_checked_at: '2026-12-21T00:00:00.000Z' }, now: t0 + DAILY_CHECK_INTERVAL_MS }),
    true
  );
});

test('evaluateProbeNeed distinguishes up_to_date, version change, new models, and cooldown', () => {
  const now = Date.parse('2026-12-21T12:00:00.000Z');
  const caps = {
    cli_version: '1.1.114',
    probed_at: '2026-12-21',
    models: { 'DeepSeek-Flash': sampleCap(), auto: sampleCap({ internal_key: 'auto', category: 'route' }) },
  };

  // Up to date
  let d = evaluateProbeNeed({ cliVersion: '1.1.114', modelIds: ['DeepSeek-Flash', 'auto'], capabilities: caps, state: {}, now });
  assert.equal(d.shouldProbe, false);
  assert.equal(d.reason, 'up_to_date');

  // CLI version changed -> full re-probe
  d = evaluateProbeNeed({ cliVersion: '1.1.115', modelIds: ['DeepSeek-Flash', 'auto'], capabilities: caps, state: {}, now });
  assert.equal(d.shouldProbe, true);
  assert.equal(d.mode, 'full');
  assert.equal(d.reason, 'cli_version_changed');
  assert.deepEqual(d.targetModels, ['DeepSeek-Flash', 'auto']);

  // New model added on same CLI version -> incremental probe only for missing model
  d = evaluateProbeNeed({ cliVersion: '1.1.114', modelIds: ['DeepSeek-Flash', 'auto', 'Qwen5-Max'], capabilities: caps, state: {}, now });
  assert.equal(d.shouldProbe, true);
  assert.equal(d.mode, 'incremental');
  assert.equal(d.reason, 'new_models_detected');
  assert.deepEqual(d.targetModels, ['Qwen5-Max']);

  // Failure cooldown blocks repeated retries on same version within 24h
  d = evaluateProbeNeed({
    cliVersion: '1.1.115',
    modelIds: ['DeepSeek-Flash'],
    capabilities: caps,
    state: { last_failed_version: '1.1.115', last_failed_at: new Date(now - 60_000).toISOString() },
    now,
  });
  assert.equal(d.shouldProbe, false);
  assert.equal(d.reason, 'failure_cooldown');

  // Force bypasses cooldown and up_to_date
  d = evaluateProbeNeed({
    cliVersion: '1.1.114',
    modelIds: ['DeepSeek-Flash'],
    capabilities: caps,
    state: { last_failed_version: '1.1.114', last_failed_at: new Date(now - 60_000).toISOString() },
    now,
    force: true,
  });
  assert.equal(d.shouldProbe, true);
  assert.equal(d.mode, 'full');
  assert.equal(d.reason, 'manual');
});

test('createAutoProber respects daily schedule, re-probes on CLI upgrade, and probes incrementally on new models', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-autoprober-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const capFile = path.join(dir, 'model-capabilities.json');
  fs.writeFileSync(capFile, JSON.stringify({
    cli_version: '1.1.114',
    probed_at: '2026-12-20',
    models: {
      'DeepSeek-Flash': sampleCap(),
    },
  }, null, 2));

  let now = Date.parse('2026-12-21T00:00:00.000Z');
  let cliVersion = '1.1.114';
  let modelIds = ['DeepSeek-Flash'];
  const probedCalls = [];
  let updatedCount = 0;

  const prober = createAutoProber({
    stateDir: dir,
    intervalMs: DAILY_CHECK_INTERVAL_MS,
    nowFn: () => now,
    logger: { log() {}, warn() {} },
    readCliInfo: async () => ({ cliVersion, modelIds }),
    probeModel: async (model, ctx) => {
      probedCalls.push({ model, cliVersion: ctx.cliVersion });
      return {
        ok: true,
        entry: sampleCap({
          internal_key: model === 'Qwen5-Max' ? 'qmodel_v5' : 'dfmodel',
          summary: generateSummary(model, { category: 'model', vision: true, thinking_controllable: true, context_windows: [200000, 1000000], output_options: [16384, 32768, 65536, 131072, 262144, 393216] }, ctx.existing?.summary),
        }),
      };
    },
    onCapabilitiesUpdated: async () => { updatedCount++; },
  });

  // Day 1: same CLI version & same model -> 0 probes run, state persisted
  const r1 = await prober.check();
  assert.equal(r1.started, false);
  assert.equal(r1.decision.reason, 'up_to_date');
  assert.equal(probedCalls.length, 0);
  assert.equal(updatedCount, 0);

  // 12 hours later: daily schedule skips check without even running CLI
  now += 12 * 3600 * 1000;
  const r2 = await prober.check();
  assert.equal(r2.skipped, 'not_due');
  assert.equal(probedCalls.length, 0);

  // Day 2 (+12h = 24h total): new model appears on same CLI version -> incremental probe ONLY for Qwen5-Max
  now += 12 * 3600 * 1000;
  modelIds = ['DeepSeek-Flash', 'Qwen5-Max'];
  const r3 = await prober.check();
  assert.equal(r3.started, true);
  assert.equal(r3.decision.mode, 'incremental');
  assert.deepEqual(probedCalls.map(c => c.model), ['Qwen5-Max']);
  assert.equal(updatedCount, 1);
  let saved = JSON.parse(fs.readFileSync(capFile, 'utf8'));
  assert.equal(saved.cli_version, '1.1.114');
  assert.ok(saved.models['DeepSeek-Flash']);
  assert.ok(saved.models['Qwen5-Max']);
  assert.match(saved.models['Qwen5-Max'].summary, /Qwen5-Max/);

  // Day 3 (+24h): CLI version upgraded to 1.1.115 -> full re-probe of both models
  now += DAILY_CHECK_INTERVAL_MS;
  cliVersion = '1.1.115';
  probedCalls.length = 0;
  const r4 = await prober.check();
  assert.equal(r4.started, true);
  assert.equal(r4.decision.mode, 'full');
  assert.equal(r4.decision.reason, 'cli_version_changed');
  assert.deepEqual(probedCalls.map(c => c.model).sort(), ['DeepSeek-Flash', 'Qwen5-Max']);
  assert.equal(updatedCount, 2);
  saved = JSON.parse(fs.readFileSync(capFile, 'utf8'));
  assert.equal(saved.cli_version, '1.1.115');
  assert.equal(saved.probed_at, '2026-12-23');
});

test('createAutoProber preserves existing capabilities when all probes fail and enters cooldown', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-autoprober-fail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const capFile = path.join(dir, 'model-capabilities.json');
  const original = {
    cli_version: '1.1.114',
    probed_at: '2026-12-20',
    models: { 'DeepSeek-Flash': sampleCap() },
  };
  fs.writeFileSync(capFile, JSON.stringify(original, null, 2));

  let now = Date.parse('2026-12-21T00:00:00.000Z');
  const prober = createAutoProber({
    stateDir: dir,
    nowFn: () => now,
    logger: { log() {}, warn() {} },
    readCliInfo: async () => ({ cliVersion: '1.1.115', modelIds: ['DeepSeek-Flash'] }),
    probeModel: async () => { throw new Error('auth expired'); },
  });

  const res = await prober.check();
  assert.equal(res.started, true);
  assert.equal(res.result.probed, false);
  assert.match(res.result.error, /All model probes failed/);
  // Previous file untouched
  assert.deepEqual(JSON.parse(fs.readFileSync(capFile, 'utf8')), original);

  // Even with ignoreSchedule=true within cooldown window, does not burn quota retrying same broken version
  now += 60_000;
  const retry = await prober.check({ ignoreSchedule: true });
  assert.equal(retry.started, false);
  assert.equal(retry.decision.reason, 'failure_cooldown');
});

test('probeSingleModel classifies vision, thinking, context windows, and output tiers accurately', async () => {
  const res = await probeSingleModel('Qwen3.8-Max', {
    cliCommand: 'mock-qodercli',
    runCall: async (_cmd, _model, extraArgs, stdinStr, opts) => {
      if (opts?.configDir) {
        const cfg = JSON.parse(fs.readFileSync(path.join(opts.configDir, 'settings.json'), 'utf8'));
        const maxTokens = cfg.model.preferences.qmodel_38max.maxTokens;
        return { isError: maxTokens > 131072, text: maxTokens > 131072 ? '' : 'OK', ms: 800 };
      }
      if (extraArgs.includes('--input-format')) {
        return { isError: false, text: '红色', ms: 1200 };
      }
      if (extraArgs.includes('enabled')) {
        return { isError: false, text: '513', hasThinkingBlock: true, internalKey: 'qmodel_38max', ms: 1500 };
      }
      if (extraArgs.includes('disabled')) {
        return { isError: false, text: '513', hasThinkingBlock: false, ms: 1100 };
      }
      if (extraArgs.includes('200000')) {
        return { isError: false, text: 'OK', ratio: 0.001, stderr: '', ms: 900 };
      }
      if (extraArgs.includes('1000000')) {
        return { isError: false, text: 'OK', ratio: 0.0002, stderr: '', ms: 900 };
      }
      if (stdinStr.includes('ping')) {
        return { isError: false, text: '{"tool_calls":[{"name":"ping","arguments":{"msg":"hi"}}]}', ms: 1000 };
      }
      return { isError: false, text: '391', hasThinkingBlock: true, internalKey: 'qmodel_38max', ms: 2100 };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.entry.internal_key, 'qmodel_38max');
  assert.equal(res.entry.vision, true);
  assert.equal(res.entry.reasoning, true);
  assert.equal(res.entry.thinking_controllable, true);
  assert.deepEqual(res.entry.context_windows, [200000, 1000000]);
  if (process.platform === 'darwin') {
    assert.deepEqual(res.entry.output_options, [16384, 32768, 65536, 131072]);
  }
  assert.equal(res.entry.tool_format, 'json');
});

test('HTTP /v1/qoder/probe and /v1/qoder/compat expose probe status without ETag churn', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-probe-http-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prevModels = [...MODELS];
  t.after(() => MODELS.splice(0, MODELS.length, ...prevModels));

  MODELS.splice(0, MODELS.length, {
    id: 'DeepSeek-Flash',
    cliModel: 'DeepSeek-Flash',
    cliVersion: '1.1.114',
    probedAt: '2026-12-21',
    capabilities: sampleCap(),
  });

  fs.writeFileSync(path.join(dir, 'model-capabilities.json'), JSON.stringify({
    cli_version: '1.1.114',
    probed_at: '2026-12-21',
    models: { 'DeepSeek-Flash': sampleCap() },
  }));

  const prober = createAutoProber({
    stateDir: dir,
    logger: { log() {}, warn() {} },
    readCliInfo: async () => ({ cliVersion: '1.1.114', modelIds: ['DeepSeek-Flash'] }),
    probeModel: async () => ({ ok: true, entry: sampleCap() }),
  });

  const key = 'test-probe-key';
  const server = localApp(key, undefined, undefined, prober).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

  const compat1 = await fetch(`${base}/v1/qoder/compat`, { headers });
  assert.equal(compat1.status, 200);
  const etag1 = compat1.headers.get('etag');
  const body1 = await compat1.json();
  assert.equal(body1.probe.check_interval_seconds, 86400);
  assert.equal(body1.probe.probed_cli_version, '1.1.114');

  // Trigger check (same version -> up_to_date, updates last_checked_at only)
  const checkRes = await fetch(`${base}/v1/qoder/probe`, { method: 'POST', headers, body: JSON.stringify({ force: false }) });
  assert.equal(checkRes.status, 200);
  const checkBody = await checkRes.json();
  assert.equal(checkBody.started, false);
  assert.equal(checkBody.decision.reason, 'up_to_date');

  // ETag remains identical -> 304 Not Modified!
  const compat2 = await fetch(`${base}/v1/qoder/compat`, { headers: { ...headers, 'if-none-match': etag1 } });
  assert.equal(compat2.status, 304);

  const statusRes = await fetch(`${base}/v1/qoder/probe`, { headers });
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.check_interval_seconds, 86400);
  assert.ok(statusBody.last_checked_at);
  assert.ok(statusBody.next_check_at);
});
