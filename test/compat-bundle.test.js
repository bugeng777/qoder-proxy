'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { localApp } = require('../clean/local');
const { MODELS } = require('../clean/models');

function startTestServer() {
  const key = 'test-compat-secret-key';
  const app = localApp(key);
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        key,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

async function reqJson(base, path, key, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

test('GET /v1/qoder/compat returns versioned bundle with 1h refresh & ETag 304 support', async () => {
  const prev = MODELS.splice(0, MODELS.length,
    { id: 'auto', cliModel: 'auto', cliVersion: '1.1.114', capabilities: { internal_key: 'auto', category: 'route', summary: '自动路由', vision: true, reasoning: true, thinking_controllable: false, context_windows: [200000, 1000000], output_options: [16384, 32768, 65536, 131072, 262144, 393216], max_output_tokens: 393216 } },
    { id: 'Efficient', cliModel: 'Efficient', cliVersion: '1.1.114', capabilities: { internal_key: 'efficient', category: 'route', summary: '省额路由', vision: true, reasoning: true, thinking_controllable: true, context_windows: [200000], output_options: [16384, 32768, 65536, 131072], max_output_tokens: 131072 } },
    { id: 'Qwen4-Max', cliModel: 'Qwen4-Max', cliVersion: '1.1.114', capabilities: { internal_key: 'qmodel_latest', category: 'model', summary: '千问旗舰', vision: true, reasoning: true, thinking_controllable: true, context_windows: [200000, 1000000], output_options: [16384, 32768, 65536, 131072, 262144, 393216], max_output_tokens: 393216 } },
    { id: 'GLM-5.4', cliModel: 'GLM-5.4', cliVersion: '1.1.114', capabilities: { internal_key: 'gmodel_latest', category: 'model', summary: '纯文本', vision: false, reasoning: true, thinking_controllable: true, context_windows: [200000, 1000000], output_options: [16384, 32768, 65536, 131072, 262144, 393216], max_output_tokens: 393216 } },
  );
  const srv = await startTestServer();
  try {
    const r1 = await reqJson(srv.url, '/v1/qoder/compat', srv.key);
    assert.equal(r1.status, 200);
    assert.equal(r1.json.schema_version, 1);
    assert.equal(r1.json.refresh_interval_seconds, 3600);
    assert.equal(r1.json.models.length, 4);
    assert.equal(r1.json.filters.find(f => f.key === 'vision').count, 3);
    assert.equal(r1.json.filters.find(f => f.key === 'ctx_1m').count, 3);
    assert.equal(r1.json.filters.find(f => f.key === 'out_384k').count, 3);
    assert.equal(r1.json.filters.find(f => f.key === 'thinking').count, 3);
    assert.equal(r1.json.filters.find(f => f.key === 'route').count, 2);
    assert.ok(Array.isArray(r1.json.output_sanitizers) && r1.json.output_sanitizers.length >= 1);

    const etag = r1.headers.get('etag');
    assert.ok(etag);
    const r304 = await reqJson(srv.url, '/v1/qoder/compat', srv.key, { headers: { 'If-None-Match': etag } });
    assert.equal(r304.status, 304);

    // Interactive chat-command flow: open menu -> filter -> numbered pick with clamping
    const naturalOpen = await reqJson(srv.url, '/v1/qoder/chat-command', srv.key, {
      method: 'POST',
      body: { text: '现在切换一下模型，把列表给我', session_key: 's_nat', current: { model: 'auto' } },
    });
    assert.equal(naturalOpen.status, 200);
    assert.equal(naturalOpen.json.handled, true);
    assert.match(naturalOpen.json.reply, /\[全部\(4\)\]/);

    const open = await reqJson(srv.url, '/v1/qoder/chat-command', srv.key, {
      method: 'POST',
      body: { text: '我要切换模型', session_key: 's1', current: { model: 'auto', context_length: 1000000, max_tokens: 393216 } },
    });
    assert.equal(open.status, 200);
    assert.equal(open.json.handled, true);
    assert.equal(open.json.apply, null);
    assert.match(open.json.reply, /\[全部\(4\)\]/);

    const filt = await reqJson(srv.url, '/v1/qoder/chat-command', srv.key, {
      method: 'POST',
      body: { text: '路由档位', session_key: 's1', current: { model: 'auto' } },
    });
    assert.equal(filt.json.handled, true);
    assert.match(filt.json.reply, /\[路由档位\(2\)\]/);
    assert.match(filt.json.reply, /2\. `Efficient`/);

    const pick = await reqJson(srv.url, '/v1/qoder/chat-command', srv.key, {
      method: 'POST',
      body: { text: '2 1m 384k 思考关', session_key: 's1', current: { model: 'auto' } },
    });
    assert.equal(pick.json.handled, true);
    assert.deepEqual(pick.json.apply, {
      model: 'Efficient',
      context_length: 200000,
      max_tokens: 131072,
      supports_vision: true,
      qoder_thinking: 'disabled',
    });
    assert.match(pick.json.reply, /仅支持上下文 200K/);
    assert.match(pick.json.reply, /最大输出上限为 128K/);

    // Ordinary chat is never intercepted
    const chat = await reqJson(srv.url, '/v1/qoder/chat-command', srv.key, {
      method: 'POST',
      body: { text: '帮我写一个排序算法', session_key: 's1' },
    });
    assert.deepEqual(chat.json, { handled: false });
  } finally {
    await srv.close();
    MODELS.splice(0, MODELS.length, ...prev);
  }
});

test('direct streaming (tools=0) with usage/ratio does not throw ERR_HTTP_HEADERS_SENT', async () => {
  const prev = MODELS.splice(0, MODELS.length, { id: 'DeepSeek-Flash', cliModel: 'DeepSeek-Flash', cliVersion: '1.1.114' });
  const fakeRunner = {
    async runQoderCnCliStream({ onDelta, onUsage }) {
      onDelta('OK');
      if (onUsage) onUsage({ input_tokens: 0, output_tokens: 0, context_usage_ratio: 0.01 });
      return 'OK';
    },
  };
  const key = 'test-stream-key';
  const app = localApp(key, fakeRunner);
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'DeepSeek-Flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.doesNotMatch(sse, /ERR_HTTP_HEADERS_SENT|"error"/);
    assert.match(sse, /"content":"OK"/);
    assert.match(sse, /"finish_reason":"stop"/);
    assert.match(sse, /data: \[DONE\]/);
  } finally {
    await new Promise(r => server.close(r));
    MODELS.splice(0, MODELS.length, ...prev);
  }
});
