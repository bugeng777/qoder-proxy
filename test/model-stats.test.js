'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createModelStats, parseServerLogEntries, median } = require('../clean/model-stats');
const { preferences } = require('../clean/preferences');
const { localApp } = require('../clean/local');
const { MODELS } = require('../clean/models');

test('median handles empty, odd, and even arrays', () => {
  assert.equal(median([]), null);
  assert.equal(median([500]), 500);
  assert.equal(median([900, 100, 500]), 500);
  assert.equal(median([1000, 200, 400, 800]), 600);
});

test('createModelStats persists per-model latency, success rate, and tool retry rate across restarts', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-stats-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'model-stats.json');

  const s1 = createModelStats({ file });
  s1.record({ model: 'DeepSeek-Flash', ok: true, ms: 4000, tools: 20, retries: 0 });
  s1.record({ model: 'DeepSeek-Flash', ok: true, ms: 6000, tools: 20, retries: 1 });
  s1.record({ model: 'DeepSeek-Flash', ok: false, ms: 8000, tools: 20, retries: 1 });
  s1.record({ model: 'DeepSeek-Flash', ok: true, ms: 2000, tools: 0, retries: 0 });
  s1.record({ model: 'Kimi-K3.1-Pro', ok: true, ms: 12000, tools: 20, retries: 0 });

  // Reload from disk to verify persistence
  const s2 = createModelStats({ file });
  const snap = s2.snapshot();

  assert.equal(snap.totals.total, 5);
  assert.equal(snap.totals.success, 4);
  assert.equal(snap.totals.failed, 1);
  assert.equal(snap.totals.successRate, 80);
  assert.equal(snap.totals.avgMs, 6400);
  assert.equal(snap.totals.toolRequests, 4);
  assert.equal(snap.totals.toolRetries, 2);
  assert.equal(snap.totals.toolRetryRate, 50);

  const ds = snap.models.find(m => m.id === 'DeepSeek-Flash');
  assert.equal(ds.total, 4);
  assert.equal(ds.successRate, 75);
  assert.equal(ds.avgMs, 5000);
  assert.equal(ds.p50Ms, 5000);
  assert.equal(ds.minMs, 2000);
  assert.equal(ds.maxMs, 8000);
  assert.equal(ds.toolRequests, 3);
  assert.equal(ds.toolRetries, 2);
  assert.equal(ds.toolRetryRate, 66.7);

  const kimi = snap.models.find(m => m.id === 'Kimi-K3.1-Pro');
  assert.equal(kimi.successRate, 100);
  assert.equal(kimi.toolRetryRate, 0);

  // Reset persists empty models and does not resurrect old data
  s2.reset();
  const s3 = createModelStats({ file });
  assert.equal(s3.snapshot().totals.total, 0);
  assert.equal(s3.snapshot().models.length, 0);
});

test('createModelStats seeds once from server.log when stats file is absent, and respects reset afterwards', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-stats-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'server.log');
  const statsFile = path.join(dir, 'model-stats.json');

  fs.writeFileSync(logFile, [
    'Listening on loopback 8317',
    '2026-12-21T03:54:25.294Z GET /v1/models 200',
    '2026-12-21T03:55:00.000Z POST /v1/chat/completions 200 {"model":"DeepSeek-Flash","stream":true,"tools":20,"retries":0,"finish":"tool_calls","parser":"dsml","ms":5000}',
    '2026-12-21T03:56:00.000Z POST /v1/chat/completions 200 {"model":"DeepSeek-Flash","stream":true,"tools":20,"retries":1,"finish":"tool_calls","parser":"json","ms":9000}',
    '2026-12-21T03:57:00.000Z POST /v1/chat/completions 502 {"model":"Qwen4-Max","stream":true,"tools":10,"retries":1,"ms":15000}',
  ].join('\n') + '\n');

  assert.equal(parseServerLogEntries(logFile).length, 3);

  const s1 = createModelStats({ file: statsFile, seedLogFile: logFile });
  const snap = s1.snapshot();
  assert.equal(snap.since, '2026-12-21T03:55:00.000Z');
  assert.equal(snap.totals.total, 3);
  assert.equal(snap.totals.success, 2);
  assert.equal(snap.totals.failed, 1);
  assert.equal(snap.models.find(m => m.id === 'DeepSeek-Flash').toolRetryRate, 50);
  assert.equal(snap.models.find(m => m.id === 'Qwen4-Max').successRate, 0);

  // After reset, re-opening with seedLogFile must NOT re-import old log lines
  s1.reset();
  const s2 = createModelStats({ file: statsFile, seedLogFile: logFile });
  assert.equal(s2.snapshot().totals.total, 0);
});

test('HTTP /v1/qoder/stats tracks tool retries and supports reset', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-stats-http-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prevModels = [...MODELS];
  t.after(() => MODELS.splice(0, MODELS.length, ...prevModels));
  MODELS.splice(0, MODELS.length, { id: 'DeepSeek-Flash', cliModel: 'DeepSeek-Flash', cliVersion: '1.1.114' });

  const prefs = preferences(null, { statsFile: path.join(dir, 'model-stats.json') });
  let callNum = 0;
  const runner = {
    runQoderCnCli: async () => {
      callNum++;
      // First call returns invalid tool JSON to force 1 retry; second call succeeds
      if (callNum === 1) return '{"tool_calls":[{"name":"ping","arguments":}';
      return '{"tool_calls":[{"name":"ping","arguments":{"msg":"ok"}}]}';
    },
  };

  const key = 'stats-test-key';
  const server = localApp(key, runner, prefs).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

  const chatRes = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'DeepSeek-Flash',
      messages: [{ role: 'user', content: 'ping' }],
      tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: { msg: { type: 'string' } } } } }],
    }),
  });
  assert.equal(chatRes.status, 200);
  await chatRes.json();
  // Wait a tick for res 'close' handler to record
  await new Promise(r => setTimeout(r, 20));

  const statsRes = await fetch(`${base}/v1/qoder/stats`, { headers });
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.equal(stats.totals.total, 1);
  assert.equal(stats.totals.success, 1);
  assert.equal(stats.totals.toolRequests, 1);
  assert.equal(stats.totals.toolRetries, 1);
  assert.equal(stats.totals.toolRetryRate, 100);
  const row = stats.models.find(m => m.id === 'DeepSeek-Flash');
  assert.equal(row.toolRetryRate, 100);
  assert.equal(typeof row.avgMs, 'number');

  const resetRes = await fetch(`${base}/v1/qoder/stats/reset`, { method: 'POST', headers });
  assert.equal(resetRes.status, 200);
  const resetBody = await resetRes.json();
  assert.equal(resetBody.stats.totals.total, 0);
  assert.equal(resetBody.stats.models.length, 0);
});
