'use strict';
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { bearer, loadKey } = require('./access');
const cli = require('./qodercn-cli');
const { MODELS } = require('./models');
const { validateChatRequest, createChatCompletion } = require('./app');
const { normalizeOpenAiTools, parseToolCallOutput, isUnfulfilledToolPromise } = require('./tool-parser');
const { AppError, openAiError } = require('./errors');
const { modelInfo } = require('./model-info');
const { splitImages } = require('./images');
const { responsesInput, responsesWriter } = require('./responses');

const {preferences, resolveRequest, connectMenu} = require('./preferences');
const { validators, compileSchema } = require('./validate-tools');
const { loadCapabilities } = require('./capabilities');
const { buildCompatBundle, createChatCommandController } = require('./compat-bundle');
const { createAutoProber } = require('./auto-probe');
const { createCliStatusController } = require('./cli-status');

function invalid(message) {
  throw new AppError(400, 'invalid_request', message, 'invalid_request_error');
}

function parseResponseFormat(body, responses) {
  const fmt = responses ? body.text?.format : body.response_format;
  if (!fmt || fmt.type === 'text') return null;
  if (fmt.type === 'json_object') return { type: 'json_object' };
  if (fmt.type === 'json_schema') {
    const spec = responses ? fmt : fmt.json_schema;
    if (!spec || typeof spec !== 'object' || !spec.schema || typeof spec.schema !== 'object') {
      invalid('json_schema requires a schema object.');
    }
    return { type: 'json_schema', name: spec.name || 'response', schema: spec.schema, validate: compileSchema(spec.schema, spec.name || 'response_format') };
  }
  invalid('Unsupported response_format type.');
}

function validateStructuredOutput(text, format) {
  if (typeof text !== 'string') return null;
  let candidate = text.trim();
  const fenced = /^`{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n`{3}$/i.exec(candidate);
  if (fenced) candidate = fenced[1].trim();
  try {
    const parsed = JSON.parse(candidate);
    if (format.type === 'json_object') {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return candidate;
    }
    if (format.type === 'json_schema') {
      if (!format.validate(parsed)) return null;
      return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

function parseStopSequences(stop) {
  if (stop == null) return [];
  if (typeof stop === 'string') {
    if (!stop.length) invalid('stop must be a non-empty string or array of strings.');
    return [stop];
  }
  if (!Array.isArray(stop) || stop.length > 4 || stop.some(s => typeof s !== 'string' || !s.length)) {
    invalid('stop must be a string or an array of up to 4 non-empty strings.');
  }
  return stop;
}

function applyStopSequences(text, stops) {
  if (!stops.length || typeof text !== 'string') return text;
  let cut = -1;
  for (const seq of stops) {
    const idx = text.indexOf(seq);
    if (idx !== -1 && (cut === -1 || idx < cut)) cut = idx;
  }
  return cut === -1 ? text : text.slice(0, cut);
}

function queue(prefs, capacity) {
  const stats = prefs.stats;
  const waiting = [];
  function drain() {
    while (stats.active < prefs.config.concurrency && waiting.length) waiting.shift()();
    stats.waiting = waiting.length;
  }
  prefs.drain = drain;
  return (req, res, next) => {
    if (waiting.length >= capacity) return next(new AppError(429, 'busy', 'Request queue is full.'));
    function start() {
      if (res.destroyed) return;
      stats.active++;
      res.once('close', () => { stats.active--; drain(); });
      next();
    }
    waiting.push(start);
    res.once('close', () => {
      const index = waiting.indexOf(start);
      if (index >= 0) waiting.splice(index, 1);
      stats.waiting = waiting.length;
    });
    drain();
  };
}

function chatWriter(res, model) {
  const base = { id: 'chatcmpl-' + randomUUID(), object: 'chat.completion.chunk',
    created: Math.floor(Date.now()/1000), model };
  function send(delta, finish_reason = null) {
    const choices = [{ index: 0, delta, finish_reason }];
    res.write('data: ' + JSON.stringify({ ...base, choices }) + '\n\n');
  }
  send({ role: 'assistant' });
  return {
    delta: content => send({ content }),
    reasoning: reasoning_content => send({ reasoning_content }),
    finish({ message, finish_reason }, usage) {
      if (message.tool_calls) {
        send({ tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) });
      }
      send({}, finish_reason);
      if (usage) res.write('data: ' + JSON.stringify({...base,choices:[],usage}) + '\n\n');
      res.end('data: [DONE]\n\n');
    },
  };
}

function localApp(key, runner = cli, prefs = preferences(), prober = null, cliStatus = null) {
  if (!key) throw new Error('API key required');
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_,res) => res.json({ ok: true }));
  if (require.main===module) app.use((req,res,next)=>{
    const pathName=req.path;
    const t0=Date.now();
    res.once('finish',()=>{
      const meta=res.locals.obs;
      const suffix=meta ? ' '+JSON.stringify({...meta,ms:Date.now()-t0}) : '';
      console.log(new Date().toISOString(),req.method,pathName,res.statusCode+suffix);
    });
    next();
  });
  app.use(bearer(key));
  require('./messages').installMessages(app);
  const describe = model => modelInfo(model, prefs.config);
  const chatCommands = createChatCommandController();
  app.get('/v1/models', (_,res) => res.set('Cache-Control','no-store').json({
    object:'list', data:MODELS.map(describe)
  }));
  app.get('/v1/models/:id', (req,res,next) => {
    const model = MODELS.find(m => m.id.toLowerCase() === req.params.id.toLowerCase());
    if (!model) return next(new AppError(404,'model_not_found','Unknown model.','invalid_request_error'));
    const info = describe(model);
    res.set('X-Qoder-Model-Revision',info.model_revision).set('Cache-Control','no-store').json(info);
  });
  app.get('/v1/qoder/compat', (req, res) => {
    const bundle = buildCompatBundle(MODELS, describe, prober ? prober.getStatus() : null);
    const etag = `"${bundle.revision}"`;
    res.set('ETag', etag).set('Cache-Control', 'no-cache');
    if (req.get('if-none-match') === etag) return res.status(304).end();
    return res.json(bundle);
  });
  app.get('/v1/qoder/stats', (_, res) => {
    return res.set('Cache-Control', 'no-store').json(prefs.stats);
  });
  app.post('/v1/qoder/stats/reset', (_, res) => {
    prefs.resetStats?.();
    return res.set('Cache-Control', 'no-store').json({ ok: true, stats: prefs.stats });
  });
  app.get('/v1/qoder/probe', (_, res) => {
    if (!prober) return res.status(503).json({ error: { type: 'service_unavailable', code: 'prober_unavailable', message: 'Auto-prober is not enabled.' } });
    return res.set('Cache-Control', 'no-store').json(prober.getStatus());
  });
  app.post('/v1/qoder/probe', express.json({ limit: '16kb' }), async (req, res) => {
    if (!prober) return res.status(503).json({ error: { type: 'service_unavailable', code: 'prober_unavailable', message: 'Auto-prober is not enabled.' } });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const outcome = await prober.check({ force: body.force === true, ignoreSchedule: true, background: true });
    const code = outcome.started ? 202 : 200;
    return res.status(code).set('Cache-Control', 'no-store').json(outcome);
  });
  app.get('/v1/qoder/cli-status', async (req, res) => {
    const ctrl = cliStatus || createCliStatusController();
    const checkUpdate = req.query.check_update === '1' || req.query.check_update === 'true';
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    const info = await ctrl.fetchStatus({ checkUpdate, force });
    return res.set('Cache-Control', 'no-store').json(info);
  });
  app.post('/v1/qoder/cli-update', async (_, res) => {
    const ctrl = cliStatus || createCliStatusController();
    const result = await ctrl.runUpdate();
    return res.status(result.ok ? 200 : 502).set('Cache-Control', 'no-store').json(result);
  });
  app.post('/v1/qoder/chat-command', express.json({ limit: '64kb' }), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const outcome = chatCommands.handle(body, MODELS.map(describe));
    return res.set('Cache-Control', 'no-store').json(outcome);
  });
  app.post(['/v1/chat/completions','/v1/responses'], prefs.track, queue(prefs, 8), express.json({limit:'20mb'}), async (req,res,next) => {
    const controller = new AbortController();
    let keepalive;
    function stopKeepalive() {
      if (keepalive) { clearInterval(keepalive); keepalive = null; }
    }
    res.once('close', () => {
      stopKeepalive();
      if (!res.writableEnded) controller.abort();
    });
    const responses = req.path === '/v1/responses';
    let cleanupAttachments = () => {};
    try {
      const body = req.body;
      if(!body || Array.isArray(body) || typeof body!=='object') invalid('Expected a JSON object.');
      if(body.n!=null && body.n!==1) invalid('Only n=1 is supported.');
      if(body.tools!=null && (!Array.isArray(body.tools) || body.tools.some(t=>!t || (t.type && t.type!=='function')))) invalid('Only function tools are supported.');
      if(body.stream!=null && typeof body.stream!=='boolean') invalid('Invalid stream flag.');
      if(body.max_retries!=null && (!Number.isSafeInteger(body.max_retries) || body.max_retries < 0 || body.max_retries > 5)) invalid('max_retries must be an integer between 0 and 5.');
      const structuredFormat = parseResponseFormat(body, responses);
      const stopSequences = parseStopSequences(body.stop);
      if (responses) body.messages = responsesInput(body);
      validateChatRequest(body);
      const route = MODELS.find(m => m.id.toLowerCase() === String(body.model || prefs.config.defaultModel).toLowerCase());
      const model = route?.id;
      if (!model) invalid('Unknown model. See /v1/models.');
      const split = splitImages(body.messages, model, route);
      const { messages, images, attachments = [] } = split;
      if (typeof split.cleanupAttachments === 'function') cleanupAttachments = split.cleanupAttachments;
      if (images.length && prefs.config.profiles[model]?.images === false) invalid('Image input disabled for this model.');
      const claudeCode = /^claude-cli\//i.test(req.get('user-agent') || '') &&
        !!req.get('x-claude-code-session-id') && !responses;
      const {opts,output} = resolveRequest(prefs.config, route, body, claudeCode);
      res.set('X-Qoder-Model-Revision',describe(route).model_revision);
      res.set('X-Qoder-Output-Mode', output.mode);
      res.set('X-Qoder-Thinking',opts.thinking ?? 'default');
      if (opts.thinkingBudget) res.set('X-Qoder-Thinking-Budget',String(opts.thinkingBudget));
      if (opts.contextWindow) res.set('X-Qoder-Context-Window',String(opts.contextWindow));
      if (output.expected) res.set('X-Qoder-Expected-Max-Tokens', String(output.expected));
      res.locals.model = model;
      res.locals.options = opts;
      const obs = { model, stream: !!body.stream, tools: 0, retries: 0 };
      res.locals.obs = obs;
      const choice = body.tool_choice ?? 'auto';
      if(!['auto','none','required'].includes(choice) && !(choice?.type==='function' && (choice.name || choice.function?.name))) invalid('Invalid tool_choice.');
      let tools = choice === 'none' ? [] : normalizeOpenAiTools(body.tools);
      obs.tools = tools.length;
      if (tools.some(t => !/^[a-zA-Z0-9_.:-]{1,128}$/.test(t.name || ''))) invalid('Invalid function name.');
      if (typeof choice === 'object') tools = tools.filter(t => t.name === (choice.function?.name || choice.name));
      const forced = choice === 'required' || typeof choice === 'object';
      const forbidTools = choice === 'none' && Array.isArray(body.tools) && body.tools.length > 0;
      if (forced && !tools.length) invalid('Requested function unavailable.');
      const check = validators(tools);
      const contract = 'Act as a JSON serializer for client-side function requests. No local tool execution is needed. ' +
        'Return only a JSON object of the form {"tool_calls":[{"name":"FUNCTION_NAME","arguments":{}}]}. ' +
        'Replace FUNCTION_NAME with one of ' + JSON.stringify(tools.map(t=>t.name)) +
        ' and fill arguments from the user request using the parameter schema. No explanation or markdown.';
      if (forced) messages.push({role:'user',content:contract});
      if (forbidTools) messages.unshift({role:'system',content:'Tool calling is disabled for this turn (tool_choice="none"). Reply in plain text only. Do not call any tools or output DSML, XML, or JSON tool calls.'});
      if (structuredFormat) {
        const schemaRule = structuredFormat.type === 'json_schema'
          ? 'Your final response (when not calling a tool) MUST be a single valid JSON value strictly matching this JSON Schema: ' + JSON.stringify(structuredFormat.schema) + '. Output raw JSON only, with no markdown fences or extra text.'
          : 'Your final response (when not calling a tool) MUST be a single valid JSON object. Output raw JSON only, with no markdown fences or extra text.';
        messages.unshift({ role: 'system', content: schemaRule });
      }
      let usage;
      let ratioUsage;
      let credits;
      const thinkingParts = [];
      function onUsage(raw) {
        if (!raw) return;
        if (typeof raw.total_credits === 'number' && Number.isFinite(raw.total_credits) && raw.total_credits >= 0) {
          credits = raw.total_credits;
          obs.credits = credits;
        }
        const cached_tokens = raw.cache_read_input_tokens || 0;
        const prompt_tokens = (raw.input_tokens || 0) + cached_tokens + (raw.cache_creation_input_tokens || 0);
        const completion_tokens = raw.output_tokens || 0;
        const total_tokens = prompt_tokens + completion_tokens;
        if (total_tokens > 0) {
          usage = {
            prompt_tokens,
            completion_tokens,
            total_tokens,
            ...(cached_tokens > 0 ? { prompt_tokens_details: { cached_tokens } } : {}),
          };
          ratioUsage = undefined;
        } else if (typeof raw.context_usage_ratio === 'number' && raw.context_usage_ratio > 0) {
          ratioUsage = raw.context_usage_ratio;
        }
      }
      let limited = false;
      const request = {
        onLimit:()=>{limited=true;},
        onUsage,
        images,
        attachments,
        messages,
        model,
        maxRetries: body.max_retries,
        outputPreference:output.preference,
        tools,
        signal: controller.signal,
        ...opts
      };
      // Keep the HTTP status mutable until the first real delta or validated result.
      let writer;
      function startWriter() {
        if (writer) return writer;
        if (body.stream) {
          res.set({'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache'});
          keepalive = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n');
          }, 15000);
          keepalive.unref();
        }
        writer = responses ? responsesWriter(res, model, body.stream) : chatWriter(res,model);
        return writer;
      }
      // Buffer function-enabled, structured-output, stop-sequence, and tool_choice=none answers until validated.
      const direct = body.stream && !tools.length && !forbidTools && !structuredFormat && !stopSequences.length;
      const onThinking = chunk => {
        thinkingParts.push(chunk);
        if (direct && !responses) startWriter().reasoning?.(chunk);
      };
      // Qoder accepts inline images only with stream-json input and output.
      const generate = options => direct || images.length || output.preference
        ? runner.runQoderCnCliStream({...options, onThinking, onDelta: direct ? text => startWriter().delta(text) : () => {}})
        : runner.runQoderCnCli({...options, onThinking});
      let content = await generate(request);
      if (!limited && forbidTools && !controller.signal.aborted) {
        const leaked = parseToolCallOutput(content);
        if (leaked.type === 'tool_calls' || leaked.type === 'invalid') {
          obs.retries++;
          console.warn('[qoder-next] tool_choice=none leaked tool markup, retrying plain text', { model, type: leaked.type });
          content = await generate({...request, messages:[
            ...messages,
            {role:'user',content:'Tools are disabled for this turn. Reply directly in plain text without any DSML, XML, or JSON tool calls.'}
          ]});
          usage = undefined;
          credits = undefined;
          thinkingParts.length = 0;
        }
      }
      let parsedOutput = !limited && tools.length ? parseToolCallOutput(content) : null;
      let problem = check(parsedOutput);
      const promisedWithoutTool = !limited && !problem && !forced && !forbidTools &&
        tools.length > 0 && parsedOutput?.type === 'text' && isUnfulfilledToolPromise(content);
      if (!limited && (problem || promisedWithoutTool || (forced && parsedOutput?.type !== 'tool_calls')) && !controller.signal.aborted) {
        obs.retries++;
        const echoed = parsedOutput?.reason === 'echoed_protocol';
        const fenced = parsedOutput?.reason === 'fenced_tool_block';
        const softRetry = echoed || fenced || promisedWithoutTool;
        const retryReason = promisedWithoutTool
          ? 'unfulfilled_tool_promise'
          : (parsedOutput?.reason || problem || 'missing_function');
        console.warn('[qoder-next] tool output retry', { model, reason: retryReason, forced });
        const retryPrompt = promisedWithoutTool
          ? '你刚才只回复了一句准备去查/处理的过渡语，没有输出任何工具调用 JSON（原生工具通道已关闭）。如果确实需要调用工具，现在立刻只输出合法 JSON：{"tool_calls":[{"name":"FUNCTION_NAME","arguments":{}}]}，不要附加任何开场白或说明文字；如果不需要调用工具，请直接给出完整最终答复。'
          : echoed
            ? 'Do not repeat [Tool Protocol] or tool definitions. Either reply to the user directly in plain text, or output only {"tool_calls":[{"name":"FUNCTION_NAME","arguments":{}}]}.'
            : fenced
              ? 'Do not output fenced tool blocks like ```terminal. To invoke tools, output only {"tool_calls":[{"name":"FUNCTION_NAME","arguments":{}}]}, or reply in plain text if no tool call is needed.'
              : 'The previous response failed JSON validation. Generate the raw JSON now.';
        const retry = await generate({...request, messages:[
          ...(softRetry && !forced ? [] : [{role:'system',content:contract}]),
          ...messages,
          ...(promisedWithoutTool ? [{role:'assistant',content}] : []),
          {role:'user',content:retryPrompt}
        ]});
        content = retry;
        parsedOutput = limited ? null : parseToolCallOutput(retry);
        problem = check(parsedOutput);
        if (!forced && !softRetry && parsedOutput?.type !== 'tool_calls') problem = 'invalid_tool_output';
        if (softRetry && !forced && parsedOutput?.type === 'invalid') problem = 'invalid_tool_output';
        // A retry can consume additional tokens not reflected in the final CLI result.
        usage = undefined;
        credits = undefined;
        thinkingParts.length = 0;
      }
      if (problem) {
        console.warn('[qoder-next] tool output failed after retry', { model, reason: problem, forced });
        throw new AppError(502, problem, 'Model returned an invalid tool call after one retry.');
      }
      if (parsedOutput?.type === 'tool_calls') {
        if (parsedOutput.toolCalls.some(c => !tools.some(t => t.name === c.name))) throw new AppError(502,'invalid_function','Undeclared function.');
        if (body.parallel_tool_calls === false) parsedOutput.toolCalls = parsedOutput.toolCalls.slice(0,1);
      } else if (forced && !limited) {
        throw new AppError(502,'missing_function','Model did not return a function.');
      } else if (structuredFormat && !limited) {
        let validJson = validateStructuredOutput(content, structuredFormat);
        if (validJson == null && !controller.signal.aborted) {
          obs.retries++;
          console.warn('[qoder-next] structured output retry', { model, format: structuredFormat.type });
          const retry = await generate({...request, messages:[
            ...messages,
            {role:'user',content:'Your previous response was not valid JSON matching the required format. Return ONLY the raw valid JSON with no markdown fences or explanation.'}
          ]});
          content = retry;
          validJson = limited ? null : validateStructuredOutput(retry, structuredFormat);
          usage = undefined;
          ratioUsage = undefined;
          credits = undefined;
          thinkingParts.length = 0;
        }
        if (validJson == null && !limited) {
          throw new AppError(502, 'invalid_structured_output', 'Model returned invalid structured JSON after one retry.');
        }
        if (validJson != null) content = validJson;
      }
      if (stopSequences.length && parsedOutput?.type !== 'tool_calls') {
        content = applyStopSequences(content, stopSequences);
      }
      if (!usage && ratioUsage && !obs.retries) {
        const prompt_tokens = Math.max(1, Math.round(ratioUsage * (opts.contextWindow || 200000)));
        const completion_tokens = Math.max(1, Math.ceil(Buffer.byteLength(content || '', 'utf8') / 4));
        usage = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
        if (!res.headersSent) res.set('X-Qoder-Usage-Source', 'ratio_estimate');
      } else if (usage) {
        if (!res.headersSent) res.set('X-Qoder-Usage-Source', 'exact');
      }
      if (typeof credits === 'number' && !res.headersSent) {
        res.set('X-Qoder-Credits', String(Math.round(credits * 1000000) / 1000000));
      }
      const reasoningContent = thinkingParts.length ? thinkingParts.join('') : null;
      const result = createChatCompletion({model,content,parsedOutput,reasoningContent});
      if (limited) result.choices[0].finish_reason = 'length';
      result.usage = usage;
      obs.finish = result.choices[0].finish_reason;
      obs.parser = parsedOutput?.type === 'tool_calls'
        ? (/<[｜|]{1,2}DSML/i.test(content) ? 'dsml' : /<tool_call>/i.test(content) ? 'hermes_xml' : 'json')
        : (structuredFormat ? structuredFormat.type : 'text');
      if (!responses && !body.stream) return res.json(result);
      startWriter();
      stopKeepalive();
      const answer = result.choices[0];
      if (!direct && !responses && reasoningContent) writer.reasoning?.(reasoningContent);
      if (!direct && answer.message.content) writer.delta(answer.message.content);
      writer.finish(answer, responses || body.stream_options?.include_usage ? usage : undefined);
    } catch (err) {
      stopKeepalive();
      res.locals.failed = true;
      if (res.destroyed) return;
      if (!res.headersSent) return next(err);
      const error = {type:'error',code:err.code || 'upstream_error', message:'Qoder request failed.'};
      res.end((responses ? 'event: error\n' : '')+'data: '+JSON.stringify(responses ? error : {error})+'\n\n');
    } finally {
      cleanupAttachments();
    }
  });
  app.use((err,req,res,next) => openAiError(res,err instanceof AppError ? err :
    new AppError(err.status || 500,'request_error','Request failed.')));
  return app;
}

function loadModelCache(cacheFile) {
  if (!cacheFile) return false;
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (Array.isArray(cached) && cached.length && cached.every(m => m && typeof m.id === 'string' && typeof m.cliModel === 'string')) {
      MODELS.splice(0, MODELS.length, ...cached);
      return true;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Model cache unavailable');
  }
  return false;
}

function saveModelCache(cacheFile, models) {
  if (!cacheFile) return;
  const tmp = cacheFile + '.' + randomUUID();
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(models), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, cacheFile);
  } catch {
    // Cache persistence is best-effort.
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function refresh(cacheFile) {
  const {stdout} = await promisify(execFile)(process.env.CLI_COMMAND,['--list-models'],{timeout:20000});
  const names = stdout.trim().split(/\r?\n/).map(s=>s.trim());
  if (names.shift() !== 'MODEL' || !names.length) throw Error('Invalid model list');
  const models = names.filter(s=>/^[\w][\w.:-]*$/.test(s)).map(s=>{
    const id = s.toLowerCase() === 'auto' ? 'auto' : s;
    return { id, cliModel:id };
  });
  if (!models.length) throw Error('No models');
  // Optional local measurements & probed capabilities only apply when CLI version matches.
  const stateDir = path.join(os.homedir(),'.local/state/qorder-local');
  const file = path.join(stateDir,'model-observation.json');
  const capFile = path.join(stateDir,'model-capabilities.json');
  try {
    const {stdout:version} = await promisify(execFile)(process.env.CLI_COMMAND,['--version'],{timeout:5000});
    const cliVersion = version.trim();
    for (const model of models) model.cliVersion = cliVersion;
    const caps = loadCapabilities(capFile, cliVersion);
    if (caps) {
      for (const model of models) {
        if (caps.models[model.id]) {
          model.capabilities = caps.models[model.id];
          if (caps.probed_at) model.probedAt = caps.probed_at;
        }
      }
    }
    const sample = JSON.parse(await fs.promises.readFile(file,'utf8'));
    if (sample.cli_version === cliVersion && /^\d{4}-\d{2}-\d{2}$/.test(sample.date) &&
        Array.isArray(sample.model_ids) && [sample.request_max_tokens,sample.context_accounting_tokens]
          .every(n => Number.isSafeInteger(n) && n > 0)) {
      for (const model of models) if (sample.model_ids.includes(model.id)) model.observation = sample;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Model observation unavailable');
  }
  MODELS.splice(0,MODELS.length,...models);
  saveModelCache(cacheFile, models);
}
if (require.main === module) {
  process.umask(0o077);
  process.env.CLI_BACKEND = 'global';
  process.env.CLI_COMMAND = process.env.HOME + '/.local/bin/qodercli';
  delete process.env.QODERCN_MODEL;
  const key = loadKey();
  const stateDir = path.join(os.homedir(),'.local/state/qorder-local');
  const cacheFile = path.join(stateDir,'models-cache.json');
  const warmed = loadModelCache(cacheFile);
  if (!warmed) MODELS.splice(0,MODELS.length,{id:'auto',cliModel:'auto'});
  const update = () => refresh(cacheFile).catch(()=>console.warn('Model refresh failed'));
  const prefs = preferences(path.join(stateDir,'preferences.json'), {
    statsFile: path.join(stateDir,'model-stats.json'),
    seedLogFile: path.join(stateDir,'server.log'),
  });
  const prober = createAutoProber({
    stateDir,
    cliCommand: process.env.CLI_COMMAND,
    onCapabilitiesUpdated: () => update().then(() => prefs.notifyMenu?.()),
  });
  const cliStatus = createCliStatusController({
    cliCommand: process.env.CLI_COMMAND,
    onVersionChanged: () => prober.check({ ignoreSchedule: true, background: true }),
  });
  const startServer = () => {
    const server = localApp(key, cli, prefs, prober, cliStatus).listen(8317,'127.0.0.1', () => {
      console.log('Listening on loopback 8317');
      prober.startScheduler();
      if (process.platform !== 'darwin') return;
      const helper = path.join(stateDir, 'QorderStatus.app/Contents/MacOS/QorderStatus');
      const icon = spawn(helper, [], {stdio: ['pipe', 'pipe', 'inherit']});
      connectMenu(icon, prefs, prober, cliStatus);
      icon.on('error', err => console.warn('Menu bar helper unavailable:', err.code));
      server.once('close', () => {
        prober.stopScheduler();
        icon.stdin?.end();
      });
    });
    setInterval(update, 3600000).unref();
  };
  if (warmed) {
    startServer();
    update();
  } else {
    update().finally(startServer);
  }
}
module.exports = {localApp,refresh,loadModelCache,saveModelCache};
