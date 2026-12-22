'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const RUST_BIN = path.join(ROOT, 'rust', 'target', 'release', 'qorder-proxyd');
const API_KEY = 'test-rust-daemon-secret-key-1234567890';

// Minimal valid 1x1 transparent PNG
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeFakeQoderCli(dir) {
  const cliPath = path.join(dir, 'fake-qodercli');
  const logFile = path.join(dir, 'cli-invocations.jsonl');
  const counterFile = path.join(dir, 'promise-counter.txt');
  const script = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args }) + '\\n');

if (args[0] === '--version') {
  process.stdout.write('1.1.114\\n');
  process.exit(0);
}
if (args[0] === '--list-models') {
  process.stdout.write('MODEL\\nauto\\nQwen4-Max\\nDeepSeek-V4-Pro\\nEfficient\\n');
  process.exit(0);
}
if (args[0] === 'status') {
  process.stdout.write(JSON.stringify({
    logged_in: true,
    version: '1.1.114',
    user_type: 'pro',
    login_method: 'oauth',
    username: 'sensitive_user_do_not_leak',
    email: 'secret@private-corp.invalid',
    org_id: 'org_secret_999'
  }) + '\\n');
  process.exit(0);
}
if (args[0] === 'update' && args.includes('--check')) {
  process.stdout.write('Checking updates...\\nUpdate available: 1.1.114 -> 1.2.2\\n');
  process.exit(0);
}

let systemPrompt = '';
const attachments = [];
let effort = '';
let retries = '';
let inputFormat = 'text';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--system-prompt') systemPrompt = args[++i] || '';
  else if (args[i] === '--attachment') attachments.push(args[++i] || '');
  else if (args[i] === '--reasoning-effort') effort = args[++i] || '';
  else if (args[i] === '--max-model-request-retries') retries = args[++i] || '';
  else if (args[i] === '--input-format') inputFormat = args[++i] || 'text';
}

let stdinRaw = '';
try { stdinRaw = fs.readFileSync(0, 'utf8'); } catch {}
const prompt = systemPrompt + '\\n' + stdinRaw;

let imageBlocks = 0;
if (inputFormat === 'stream-json' && stdinRaw.trim()) {
  try {
    const parsed = JSON.parse(stdinRaw.trim());
    const content = parsed?.message?.content || [];
    imageBlocks = content.filter(b => b.type === 'image').length;
  } catch {}
}

const attInfo = attachments.map(p => ({
  exists: fs.existsSync(p),
  ext: p.split('.').pop(),
  size: fs.existsSync(p) ? fs.statSync(p).size : 0,
  preview: fs.existsSync(p) ? fs.readFileSync(p, 'utf8').slice(0, 40) : ''
}));

function emitStream(thinkingText, replyText, credits = 1.75) {
  const events = [
    { type: 'stream_event', event: { type: 'message_start' } }
  ];
  if (thinkingText) {
    events.push({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'thinking_delta', thinking: thinkingText }
      }
    });
  }
  events.push({
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: replyText }
    }
  });
  events.push({
    type: 'assistant',
    message: {
      content: [
        ...(thinkingText ? [{ type: 'thinking', thinking: thinkingText }] : []),
        { type: 'text', text: replyText }
      ]
    }
  });
  events.push({
    type: 'result',
    result: replyText,
    total_credits: credits,
    usage: {
      input_tokens: 120,
      output_tokens: 34,
      cache_read_input_tokens: 48
    }
  });
  for (const ev of events) {
    process.stdout.write(JSON.stringify(ev) + '\\n');
  }
}

if (prompt.includes('[CASE:COERCE_TOOL]')) {
  emitStream(
    'Need to search with coerced args',
    '<|DSML|function_calls><|DSML|invoke name="web_search"><|DSML|parameter name="query">rust tokio single thread</|DSML|parameter><|DSML|parameter name="limit">5</|DSML|parameter><|DSML|parameter name="include_raw">true</|DSML|parameter><|DSML|parameter name="tags">["rust","perf"]</|DSML|parameter><|DSML|parameter name="domain" string="false">null</|DSML|parameter></|DSML|invoke></|DSML|function_calls>'
  );
  process.exit(0);
}

if (prompt.includes('[CASE:PROMISE_RETRY]')) {
  let n = 0;
  try { n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) || 0; } catch {}
  n += 1;
  fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
  if (n === 1) {
    emitStream('', '好的，我先去搜索一下最新进展。');
  } else {
    emitStream('', '{"tool_calls":[{"name":"web_search","arguments":{"query":"qoder rust proxy","limit":3}}]}');
  }
  process.exit(0);
}

if (prompt.includes('[CASE:ATTACHMENTS]')) {
  emitStream('', JSON.stringify({ effort, retries, imageBlocks, attachments: attInfo }));
  process.exit(0);
}

if (prompt.includes('[CASE:JSON_STOP]')) {
  emitStream('', '{"status":"ok","engine":"rust"}<<STOP>>trailing_ignored');
  process.exit(0);
}

emitStream('Thinking step 1. ', 'Hello from native Rust proxy!');
`;
  fs.writeFileSync(cliPath, script, { mode: 0o755 });
  return { cliPath, logFile };
}

async function waitForFile(filePath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const txt = fs.readFileSync(filePath, 'utf8').trim();
      if (txt) return txt;
    }
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test('Native Rust qorder-proxyd full protocol & CLI feature parity suite', async (t) => {
  assert.ok(fs.existsSync(RUST_BIN), `Expected compiled binary at ${RUST_BIN}`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-rust-test-'));
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'api-key'), API_KEY, { mode: 0o600 });

  const capDefs = {
    auto: {
      internal_key: 'auto',
      category: 'route',
      vision: true,
      reasoning: true,
      thinking_controllable: false,
      context_windows: [200000, 1000000],
      max_output_tokens: 393216,
      output_options: [32768, 65536, 131072, 393216],
      summary: '默认智能路由'
    },
    'Qwen4-Max': {
      internal_key: 'qmodel_latest',
      category: 'model',
      vision: true,
      reasoning: true,
      thinking_controllable: true,
      context_windows: [200000, 1000000],
      max_output_tokens: 393216,
      output_options: [32768, 65536, 131072, 393216],
      summary: '通义千问旗舰'
    },
    'DeepSeek-V4-Pro': {
      internal_key: 'dmodel',
      category: 'model',
      vision: true,
      reasoning: true,
      thinking_controllable: true,
      context_windows: [200000, 1000000],
      max_output_tokens: 393216,
      output_options: [32768, 65536, 131072, 393216],
      tool_format: 'dsml',
      summary: 'DeepSeek 深度推理'
    },
    Efficient: {
      internal_key: 'efficient',
      category: 'route',
      vision: true,
      reasoning: false,
      thinking_controllable: true,
      context_windows: [200000],
      max_output_tokens: 131072,
      output_options: [32768, 65536, 131072],
      summary: '经济省积分档'
    }
  };

  fs.writeFileSync(
    path.join(stateDir, 'model-capabilities.json'),
    JSON.stringify({
      schema_version: 1,
      cli_version: '1.1.114',
      probed_at: '2026-12-22',
      models: capDefs
    }),
    'utf8'
  );

  fs.writeFileSync(
    path.join(stateDir, 'models-cache.json'),
    JSON.stringify(
      Object.entries(capDefs).map(([id, capabilities]) => ({
        id,
        cliModel: id,
        cliVersion: '1.1.114',
        probedAt: '2026-12-22',
        capabilities
      }))
    ),
    'utf8'
  );

  const { cliPath } = makeFakeQoderCli(tmpDir);
  const portFile = path.join(tmpDir, 'port.txt');

  const proc = spawn(
    RUST_BIN,
    [
      '--port', '0',
      '--port-file', portFile,
      '--state-dir', stateDir,
      '--cli-command', cliPath,
      '--repo-root', ROOT,
      '--no-menubar',
      '--quiet'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  t.after(() => {
    try { proc.kill('SIGTERM'); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const port = Number(await waitForFile(portFile));
  assert.ok(port > 0, 'Daemon bound ephemeral port');
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = {
    Authorization: `Bearer ${API_KEY}`,
    'Content-Type': 'application/json'
  };

  await t.test('health & constant-time authentication', async () => {
    const h = await fetch(`${base}/health`).then(r => r.json());
    assert.equal(h.ok, true);

    const unauth = await fetch(`${base}/v1/models`);
    assert.equal(unauth.status, 401);

    const xKeyOk = await fetch(`${base}/v1/models`, {
      headers: { 'x-api-key': API_KEY }
    });
    assert.equal(xKeyOk.status, 200);
    const modelsJson = await xKeyOk.json();
    assert.equal(modelsJson.data.length, 4);

    const detailResp = await fetch(`${base}/v1/models/DeepSeek-V4-Pro`, {
      headers: authHeaders
    });
    assert.equal(detailResp.status, 200);
    assert.ok(detailResp.headers.get('x-qoder-model-revision'));
    const ds = await detailResp.json();
    assert.equal(ds.capabilities.tools, true);
    assert.ok(ds.supported_parameters.includes('max_retries'));
    assert.ok(ds.reasoning_effort_options.includes('ultracode'));
  });

  await t.test('OpenAI /v1/chat/completions sync + reasoning_content + credits + cached_tokens', async () => {
    const resp = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'DeepSeek-V4-Pro',
        messages: [{ role: 'user', content: 'Say hello' }]
      })
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('x-qoder-credits'), '1.75');
    const data = await resp.json();
    assert.equal(data.choices[0].message.content, 'Hello from native Rust proxy!');
    assert.equal(data.choices[0].message.reasoning_content, 'Thinking step 1. ');
    assert.equal(data.usage.prompt_tokens_details.cached_tokens, 48);
  });

  await t.test('OpenAI /v1/chat/completions SSE streaming with reasoning_content & usage', async () => {
    const resp = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'DeepSeek-V4-Pro',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'Stream hello' }]
      })
    });
    assert.equal(resp.status, 200);
    const raw = await resp.text();
    assert.ok(raw.includes('[DONE]'));
    const lines = raw
      .split('\n')
      .filter(l => l.startsWith('data: ') && l !== 'data: [DONE]')
      .map(l => JSON.parse(l.slice(6)));
    const reasoning = lines.map(c => c.choices?.[0]?.delta?.reasoning_content || '').join('');
    const content = lines.map(c => c.choices?.[0]?.delta?.content || '').join('');
    assert.equal(reasoning, 'Thinking step 1. ');
    assert.equal(content, 'Hello from native Rust proxy!');
    const usageChunk = lines.find(c => c.usage);
    assert.equal(usageChunk.usage.prompt_tokens_details.cached_tokens, 48);
  });

  await t.test('DSML tool extraction + schema-guided argument coercion (DeepSeek-V4-Pro fix)', async () => {
    const resp = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'DeepSeek-V4-Pro',
        messages: [{ role: 'user', content: '[CASE:COERCE_TOOL]' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'web_search',
              description: 'Search the web',
              parameters: {
                type: 'object',
                properties: {
                  query: { type: 'string' },
                  limit: { type: 'integer' },
                  include_raw: { type: 'boolean' },
                  tags: { type: 'array', items: { type: 'string' } },
                  domain: { type: 'string' }
                },
                required: ['query', 'limit'],
                additionalProperties: false
              }
            }
          }
        ]
      })
    });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.choices[0].finish_reason, 'tool_calls');
    const tc = data.choices[0].message.tool_calls[0];
    assert.equal(tc.function.name, 'web_search');
    const args = JSON.parse(tc.function.arguments);
    assert.equal(args.query, 'rust tokio single thread');
    assert.strictEqual(args.limit, 5);
    assert.strictEqual(args.include_raw, true);
    assert.deepEqual(args.tags, ['rust', 'perf']);
    assert.equal(Object.hasOwn(args, 'domain'), false);
  });

  await t.test('unfulfilled tool promise auto-retry (Kimi narration drop fix)', async () => {
    const resp = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'Qwen4-Max',
        messages: [{ role: 'user', content: '[CASE:PROMISE_RETRY]' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'web_search',
              parameters: {
                type: 'object',
                properties: { query: { type: 'string' }, limit: { type: 'integer' } },
                required: ['query']
              }
            }
          }
        ]
      })
    });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.choices[0].finish_reason, 'tool_calls');
    assert.equal(data.choices[0].message.tool_calls[0].function.name, 'web_search');
  });

  await t.test('image + inline file attachments, reasoning_effort=ultracode, max_retries=3 & RAII cleanup', async () => {
    const fileContentB64 = Buffer.from('# Spec Document\n100x faster proxy\n', 'utf8').toString('base64');
    const resp = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'Qwen4-Max',
        reasoning_effort: 'ultracode',
        max_retries: 3,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '[CASE:ATTACHMENTS]' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
              {
                type: 'file',
                file: {
                  filename: 'spec.md',
                  file_data: `data:text/markdown;base64,${fileContentB64}`
                }
              }
            ]
          }
        ]
      })
    });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    const echoed = JSON.parse(data.choices[0].message.content);
    assert.equal(echoed.effort, 'ultracode');
    assert.equal(echoed.retries, '3');
    assert.equal(echoed.imageBlocks, 1);
    assert.equal(echoed.attachments.length, 1);
    assert.equal(echoed.attachments[0].exists, true);
    assert.equal(echoed.attachments[0].ext, 'md');
    assert.ok(echoed.attachments[0].preview.includes('# Spec Document'));
  });

  await t.test('response_format json_object & stop sequence trimming', async () => {
    const resp = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'Qwen4-Max',
        response_format: { type: 'json_object' },
        stop: ['<<STOP>>'],
        messages: [{ role: 'user', content: '[CASE:JSON_STOP]' }]
      })
    });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.deepEqual(JSON.parse(data.choices[0].message.content), { status: 'ok', engine: 'rust' });
  });

  await t.test('OpenAI /v1/responses & Anthropic /v1/messages + /v1/messages/count_tokens', async () => {
    const rResp = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'Qwen4-Max',
        input: 'Hello responses'
      })
    });
    assert.equal(rResp.status, 200);
    const rJson = await rResp.json();
    assert.equal(rJson.status, 'completed');

    const ctResp = await fetch(`${base}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'x-api-key': API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'Qwen4-Max',
        messages: [{ role: 'user', content: 'Count these tokens please' }]
      })
    });
    assert.equal(ctResp.status, 200);
    const ctJson = await ctResp.json();
    assert.ok(ctJson.input_tokens > 0);

    const aResp = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'Qwen4-Max',
        max_tokens: 1024,
        stream: true,
        messages: [{ role: 'user', content: 'Anthropic stream test' }]
      })
    });
    assert.equal(aResp.status, 200);
    const aSse = await aResp.text();
    assert.ok(aSse.includes('thinking_delta'));
    assert.ok(aSse.includes('text_delta'));
    assert.ok(aSse.includes('Hello from native Rust proxy!'));
  });

  await t.test('compat ETag/304, chat-command effort switch, stats credits, and PII-redacted cli-status', async () => {
    const c1 = await fetch(`${base}/v1/qoder/compat`, { headers: authHeaders });
    assert.equal(c1.status, 200);
    const etag = c1.headers.get('etag');
    assert.ok(etag);

    const c2 = await fetch(`${base}/v1/qoder/compat`, {
      headers: { ...authHeaders, 'If-None-Match': etag }
    });
    assert.equal(c2.status, 304);

    const cmd = await fetch(`${base}/v1/qoder/chat-command`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        text: '切换模型 Qwen4-Max 200k 思考关 effort=high',
        session_key: 'test-sess'
      })
    }).then(r => r.json());
    assert.equal(cmd.handled, true);
    assert.equal(cmd.apply.model, 'Qwen4-Max');
    assert.equal(cmd.apply.context_length, 200000);
    assert.equal(cmd.apply.qoder_thinking, 'disabled');
    assert.equal(cmd.apply.qoder_reasoning_effort, 'high');

    const stats = await fetch(`${base}/v1/qoder/stats`, { headers: authHeaders }).then(r => r.json());
    assert.ok(stats.totals.total >= 6);
    assert.ok(stats.totals.totalCredits > 5);
    const qwenStats = stats.models.find(m => m.id === 'Qwen4-Max');
    assert.ok(qwenStats.totalRetries >= 1);

    const cliStResp = await fetch(`${base}/v1/qoder/cli-status?check_update=true`, {
      headers: authHeaders
    });
    assert.equal(cliStResp.status, 200);
    const cliStText = await cliStResp.text();
    assert.ok(!cliStText.includes('sensitive_user_do_not_leak'));
    assert.ok(!cliStText.includes('private-corp.invalid'));
    assert.ok(!cliStText.includes('org_secret_999'));
    const cliSt = JSON.parse(cliStText);
    assert.equal(cliSt.logged_in, true);
    assert.equal(cliSt.version, '1.1.114');
    assert.equal(cliSt.update_available, true);
    assert.equal(cliSt.latest_version, '1.2.2');

    const probeGet = await fetch(`${base}/v1/qoder/probe`, { headers: authHeaders }).then(r => r.json());
    assert.equal(typeof probeGet.status, 'string');
    const probePost = await fetch(`${base}/v1/qoder/probe`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ force: false })
    }).then(r => r.json());
    assert.equal(probePost.started, false);
  });
});
