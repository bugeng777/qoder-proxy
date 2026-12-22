'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { coerceToolArguments, validators } = require('../clean/validate-tools');
const { prepareCachedOutputConfig } = require('../clean/output-config');
const { sanitizeStatusJson, parseUpdateCheckOutput, createCliStatusController } = require('../clean/cli-status');
const { localApp } = require('../clean/local');
const { preferences } = require('../clean/preferences');

test('coerceToolArguments fixes numeric strings, boolean strings, JSON arrays, and optional nulls', () => {
  const schema = {
    type: 'object',
    properties: {
      query: { type: 'string' },
      limit: { type: 'integer' },
      score: { type: 'number' },
      exact: { type: 'boolean' },
      tags: { type: 'array', items: { type: 'integer' } },
      optionalFilter: { type: 'string' },
    },
    required: ['query'],
  };

  const coerced = coerceToolArguments({
    query: '123',
    limit: '5',
    score: '0.75',
    exact: 'true',
    tags: '["1","2",3]',
    optionalFilter: null,
  }, schema);

  assert.deepEqual(coerced, {
    query: '123',
    limit: 5,
    score: 0.75,
    exact: true,
    tags: [1, 2, 3],
  });

  const check = validators([{ name: 'web_search', parameters: schema }]);
  const parsed = {
    type: 'tool_calls',
    toolCalls: [{ name: 'web_search', arguments: { query: 'hermes', limit: '5', optionalFilter: null } }],
  };
  assert.equal(check(parsed), null);
  assert.deepEqual(parsed.toolCalls[0].arguments, { query: 'hermes', limit: 5 });
});

test('prepareCachedOutputConfig reuses warm profile directory across calls without deleting runtime cache', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-warm-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(path.join(home, '.auth'), { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), '{}');

  const first = prepareCachedOutputConfig(home, 'dfmodel', 393216, cache);
  // Simulate Qoder CLI unpacked cache file
  const marker = path.join(first.dir, 'umid-cache.json');
  fs.writeFileSync(marker, '{"warm":true}');

  const second = prepareCachedOutputConfig(home, 'dfmodel', 393216, cache);
  assert.equal(second.dir, first.dir);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(second.dir, 'settings.json'), 'utf8')).model.preferences.dfmodel.maxTokens,
    393216
  );
});

test('cli-status redacts PII and parses update availability cleanly', async () => {
  const clean = sanitizeStatusJson({
    logged_in: true,
    version: '1.1.114',
    auth_source: 'local',
    account_type: 'user',
    user_type: 'teams',
    login_method: 'browser',
    username: 'secret_user',
    email: 'secret@example.com',
    org_id: 'org_secret',
    avatar_url: 'https://example.com/a.png',
  });
  assert.equal(clean.logged_in, true);
  assert.equal(clean.version, '1.1.114');
  assert.equal(clean.user_type, 'teams');
  assert.equal('email' in clean, false);
  assert.equal('username' in clean, false);
  assert.equal('org_id' in clean, false);

  const upd = parseUpdateCheckOutput('Checking...\nUpdate available: 1.1.114 -> 1.2.2\n', '1.1.114');
  assert.deepEqual(upd, { update_available: true, current_version: '1.1.114', latest_version: '1.2.2' });

  const ctrl = createCliStatusController({
    execFn: async (_cmd, args) => {
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ logged_in: true, version: '1.1.114', user_type: 'teams', email: 'leak@example.com' }) };
      }
      if (args[0] === 'update' && args[1] === '--check') {
        return { stdout: 'Update available: 1.1.114 -> 1.2.2\n', stderr: '' };
      }
      throw new Error('unexpected');
    },
  });
  const st = await ctrl.fetchStatus({ checkUpdate: true });
  assert.equal(st.logged_in, true);
  assert.equal(st.update_available, true);
  assert.equal(st.latest_version, '1.2.2');
  assert.equal('email' in st, false);
});

test('localApp supports ultracode/xhigh effort, reasoning_content, credits, cached_tokens, and file attachments', async t => {
  const prefs = preferences();
  let capturedReq = null;
  let attachmentContent = null;
  const runner = {
    runQoderCnCli: async req => {
      capturedReq = req;
      if (req.attachments?.length) {
        attachmentContent = fs.readFileSync(req.attachments[0], 'utf8');
      }
      req.onThinking?.('先分析问题…');
      req.onUsage?.({
        input_tokens: 100,
        cache_read_input_tokens: 400,
        output_tokens: 50,
        total_credits: 0.125,
      });
      return '最终结论';
    },
    runQoderCnCliStream: async req => {
      req.onThinking?.('流式思考');
      req.onDelta?.('流式回答');
      req.onUsage?.({ input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 5, total_credits: 0.05 });
      return '流式回答';
    },
  };
  const cliStatus = createCliStatusController({
    execFn: async () => ({ stdout: JSON.stringify({ logged_in: true, version: '1.1.114', user_type: 'teams' }) }),
  });

  const server = localApp('test-key', runner, prefs, null, cliStatus).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer test-key', 'content-type': 'application/json' };

  const b64Doc = Buffer.from('Hello attachment doc!', 'utf8').toString('base64');
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'auto',
      reasoning_effort: 'ultracode',
      max_retries: 2,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '读一下附件' },
          { type: 'file', file: { filename: 'notes.md', file_data: `data:text/markdown;base64,${b64Doc}` } },
        ],
      }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-qoder-credits'), '0.125');
  assert.equal(capturedReq.reasoningEffort, 'ultracode');
  assert.equal(capturedReq.maxRetries, 2);
  assert.equal(attachmentContent, 'Hello attachment doc!');
  // Temporary attachment cleaned up after request completes
  assert.equal(fs.existsSync(capturedReq.attachments[0]), false);

  const data = await res.json();
  assert.equal(data.choices[0].message.reasoning_content, '先分析问题…');
  assert.equal(data.choices[0].message.content, '最终结论');
  assert.equal(data.usage.prompt_tokens, 500);
  assert.equal(data.usage.prompt_tokens_details.cached_tokens, 400);

  // Anthropic /v1/messages streaming also receives thinking_delta + text_delta
  const anthRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'auto',
      max_tokens: 1024,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(anthRes.status, 200);
  const sse = await anthRes.text();
  assert.match(sse, /thinking_delta/);
  assert.match(sse, /流式思考/);
  assert.match(sse, /text_delta/);

  // CLI status endpoint works
  const cliRes = await fetch(`${base}/v1/qoder/cli-status`, { headers });
  assert.equal(cliRes.status, 200);
  assert.equal((await cliRes.json()).logged_in, true);
});
