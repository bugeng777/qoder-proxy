const { imageInput } = require('./images');
const fs = require('fs');
const path = require('path');
const { spawnQoder } = require('./output-config');
const { AppError } = require('./errors');
const { redactString } = require('./redact');
const { resolveModelRoute } = require('./models');
const { buildToolSystemPrompt, formatToolResultForPrompt } = require('./tool-parser');

const DEFAULT_TIMEOUT_MS = 300000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const ATTACHMENT_INSTRUCTION =
  'Answer the attached OpenAI-compatible chat completion request. Return only the final assistant message content.';

/**
 * Resolve the CLI backend configuration.
 *
 * Supports two backends:
 *   - "cn"     → qoderclicn  (Qoder CN, auth in .qoderworkcn)
 *   - "global" → qodercli    (Qoder international, auth in .qoder)
 *
 * The backend is selected via CLI_BACKEND env var (default: "cn").
 * Individual fields can be overridden with CLI_COMMAND and CLI_TOKEN.
 */
function getCliBackend() {
  const backend = (process.env.CLI_BACKEND || 'cn').toLowerCase();

  if (backend === 'global') {
    return {
      name: 'global',
      command: process.env.CLI_COMMAND || 'qodercli',
      bundlePackage: '@qoder-ai/qodercli',
      bundlePath: path.join('bundle', 'qodercli.js'),
      homeDir: path.join(process.env.USERPROFILE || process.env.HOME || '~', '.qoder'),
      tokenEnvVar: 'QODER_PAT',
    };
  }

  // Default: cn
  return {
    name: 'cn',
    command: process.env.CLI_COMMAND || 'qoderclicn',
    bundlePackage: '@qodercn-ai/qoderclicn',
    bundlePath: path.join('bundle', 'qoderclicn.js'),
    homeDir: path.join(process.env.USERPROFILE || process.env.HOME || '~', '.qoderworkcn'),
    tokenEnvVar: 'QODERCN_PERSONAL_ACCESS_TOKEN',
  };
}

function normalizeContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') return part.text || part.content || '';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

function normalizeMessages(messages) {
  return messages.map((message) => {
    if (message.role === 'tool') {
      // Format tool results with their call ID (and tool name when supplied) for context continuity
      const id = message.tool_call_id || 'unknown';
      const nameAttr = message.name ? ` name="${String(message.name).replace(/"/g, '&quot;')}"` : '';
      const content = normalizeContent(message.content);
      return {
        role: 'tool',
        content: `<tool_result id="${id}"${nameAttr}>\n${content}\n</tool_result>`,
      };
    }
    if (message.role === 'assistant' && message.tool_calls) {
      // Format previous assistant tool_calls for context continuity
      const parts = [];
      if (message.content) {
        parts.push(normalizeContent(message.content));
      }
      for (const call of message.tool_calls) {
        const name = call.function?.name || call.name || 'unknown';
        const rawArgs = call.function?.arguments;
        const args = typeof rawArgs === 'string'
          ? rawArgs
          : JSON.stringify(rawArgs ?? call.arguments ?? {});
        parts.push(`[assistant called tool: ${name} (id=${call.id}) with arguments: ${args}]`);
      }
      return { role: 'assistant', content: parts.join('\n') };
    }
    return {
      role: message.role,
      content: normalizeContent(message.content),
    };
  });
}

function buildPrompt(messages, tools, directText = false) {
  const normalized = normalizeMessages(messages);
  const parts = [];

  const hasSystemPrompt = normalized.some((m) => ['system','developer'].includes(m.role));
  const hasTools = tools && tools.length > 0;

  // Preserve single-turn source text on stdin. Keep CLI command-like inputs
  // inside the conversation envelope, as well as history and tool protocols.
  if (directText && !hasTools && normalized.length === 1 && normalized[0].role === 'user') {
    const content = normalized[0].content;
    if (content.trim() && !/^\s*[!/@#]/.test(content)) return content;
  }

  if (hasTools) {
    parts.push(buildToolSystemPrompt(tools));
  } else if (hasSystemPrompt) {
    // Client already told the model who to be — don't add anything.
    // The JSON conversation blob below is enough context.
  } else {
    // No system prompt, no tools — bare request. Add minimal guidance.
    parts.push('Answer the latest user message in the conversation context below.');
  }

  parts.push('');
  parts.push(JSON.stringify({ messages: normalized }));
  return parts.join('\n');
}

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function parseMaybeJsonLines(text) {
  const trimmed = stripAnsi(text).trim();
  if (!trimmed) return [];

  try {
    return [JSON.parse(trimmed)];
  } catch (_) {
    const parsed = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const candidate = line.trim();
      if (!candidate || (!candidate.startsWith('{') && !candidate.startsWith('['))) continue;
      try {
        parsed.push(JSON.parse(candidate));
      } catch (_) {
        // Ignore non-JSON status lines; unstructured-only output is rejected.
      }
    }
    return parsed;
  }
}

function textFromContentParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') return part.text || part.content || '';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function extractText(record) {
  if (record == null) return '';
  if (typeof record === 'string') return record;
  if (Array.isArray(record)) {
    for (let i = record.length - 1; i >= 0; i -= 1) {
      const text = extractText(record[i]);
      if (text) return text;
    }
    return '';
  }
  if (typeof record !== 'object') return '';

  if (record.type === 'result' && typeof record.result === 'string') return record.result;
  if (typeof record.content === 'string') return record.content;
  if (typeof record.text === 'string') return record.text;
  if (typeof record.result === 'string') return record.result;
  if (typeof record.response === 'string') return record.response;
  if (typeof record.output === 'string') return record.output;

  const message = record.message;
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object') {
    const fromContent = textFromContentParts(message.content);
    if (fromContent) return fromContent;
    if (typeof message.text === 'string') return message.text;
  }

  return '';
}

// Qoder can emit this diagnostic as assistant text before the final error record.
const sizeDiagnostic = 'inference.remoteChat.stream failed (413): Error in upstream response';
function resultError(record, pending) {
  const errors = Array.isArray(record.errors) ? record.errors : [];
  if (pending || [extractText(record), ...errors].some(text =>
    typeof text === 'string' && text.includes('inference.remoteChat.stream failed (413)'))) {
    return new AppError(413, 'upstream_request_too_large', 'Qoder rejected the request as too large. Reduce the input size.', 'invalid_request_error');
  }
  return new AppError(502, 'cli_error', 'Qoder returned an error.');
}

function extractAssistantContent(stdout) {
  const records = parseMaybeJsonLines(stdout);
  if (!records.length) {
    throw new AppError(
      502,
      'invalid_upstream_output',
      'Qoder CN CLI did not return structured JSON output.'
    );
  }

  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i]?.is_error) throw resultError(records[i]);
    const text = extractText(records[i]).trim();
    if (text) return text;
  }

  throw new AppError(502, 'empty_upstream_output', 'Qoder CN CLI returned no assistant content.');
}

function ensureRuntimeHome(rootDir) {
  const runtimeHome = path.join(rootDir, '.runtime', 'qodercn-home');
  fs.mkdirSync(path.join(runtimeHome, 'AppData', 'Roaming'), { recursive: true });
  fs.mkdirSync(path.join(runtimeHome, 'AppData', 'Local'), { recursive: true });
  return runtimeHome;
}

/**
 * Return true when the CLI has usable stored OAuth credentials on this
 * machine (login-based auth), so a possibly-stale PAT can be omitted from
 * the child environment. PAT auth preempts stored-credential auth inside
 * qoderclicn, so injecting an expired PAT would fail the whole request even
 * though a working OAuth session exists on disk.
 */
function hasStoredCredentials(backend) {
  const cfg = backend || getCliBackend();
  try {
    if (cfg.name === 'global') {
      const oauthDir = path.join(cfg.homeDir, '.auth');
      return fs.existsSync(oauthDir) && fs.readdirSync(oauthDir).length > 0;
    }
    const userFile = path.join(cfg.homeDir, '.auth-cn', 'user');
    return fs.existsSync(userFile) && fs.statSync(userFile).size > 0;
  } catch (_) {
    return false;
  }
}

function buildChildEnv(rootDir, token, backend) {
  ensureRuntimeHome(rootDir);
  const cfg = backend || getCliBackend();
  // Don't override HOME/USERPROFILE — let the CLI find its auth config
  // in the real home directory (same as running the CLI directly).
  const env = { ...process.env };
  // Drop any stale PAT inherited from the parent process so the CLI can
  // fall back to stored OAuth credentials when we decide not to inject one.
  delete env[cfg.tokenEnvVar];
  if (token && !hasStoredCredentials(cfg)) {
    env[cfg.tokenEnvVar] = token;
  }
  return env;
}

function appendChunk(chunks, chunk, currentBytes) {
  const nextBytes = currentBytes + chunk.length;
  if (nextBytes > MAX_OUTPUT_BYTES) {
    throw new AppError(502, 'upstream_output_too_large', 'Qoder CN CLI output exceeded the limit.');
  }
  chunks.push(chunk);
  return nextBytes;
}

function buildCliArgs({
  prompt,
  model,
  reasoningEffort,
  thinking,
  thinkingBudget,
  contextWindow,
  maxOutputTokens,
  maxRetries,
  attachmentPath,
  extraAttachments = [],
  appendSystemPrompt,
  systemPrompt,
  settingSources,
  stream,
}) {
  const args = [
    '--print',
    '--output-format',
    stream ? 'stream-json' : 'json',
    '--model',
    model,
    '--tools', '', '--strict-mcp-config', '--permission-mode', 'dont_ask',
    // Qoder CLI 1.1.114 still advertises these after --tools ''.
    '--disallowed-tools', 'ImageUnderstand,mcp_call,mcp_get,mcp_list',
    '--no-session-persistence',
  ];

  if (settingSources) {
    args.push('--setting-sources', settingSources);
  }

  if (attachmentPath) {
    args.push('--attachment', attachmentPath);
  }
  if (Array.isArray(extraAttachments)) {
    for (const file of extraAttachments) {
      if (typeof file === 'string' && file) args.push('--attachment', file);
    }
  }
  if (Number.isSafeInteger(maxRetries) && maxRetries >= 0 && maxRetries <= 5) {
    args.push('--max-model-request-retries', String(maxRetries));
  }

  if (systemPrompt) {
    args.push('--system-prompt', systemPrompt);
  } else if (appendSystemPrompt) {
    args.push('--append-system-prompt', appendSystemPrompt);
  }

  if (thinking) args.push('--thinking', thinking);
  if (thinkingBudget) args.push('--thinking-budget', String(thinkingBudget));
  if (reasoningEffort && thinking !== 'disabled') {
    args.push('--reasoning-effort', reasoningEffort);
  }

  if (contextWindow) {
    args.push('--context-window', String(contextWindow));
  }

  if (maxOutputTokens) {
    // International CLI 1.1.114 parses only these two literal presets.
    const value = String(maxOutputTokens);
    const preset = getCliBackend().name === 'global' &&
      (value === '16384' ? '16k' : value === '32768' ? '32k' : null);
    args.push('--max-output-tokens', preset || value);
  }

  if (prompt !== null) args.push('--', attachmentPath ? ATTACHMENT_INSTRUCTION : prompt);
  return args;
}

function buildSpawnCommand(command, args, backend) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const cfg = backend || getCliBackend();
    const bundle = path.join(
      path.dirname(command),
      'node_modules',
      cfg.bundlePackage,
      cfg.bundlePath
    );
    if (fs.existsSync(bundle)) {
      return {
        command: process.execPath,
        args: [bundle, ...args],
      };
    }
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', command, ...args],
    };
  }
  return { command, args };
}

function hasPathSeparator(command) {
  return /[\\/]/.test(command);
}

function pathEnv(env = process.env) {
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path');
  return key ? env[key] || '' : '';
}

function executableExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function resolveCliCommand(command, env = process.env) {
  if (process.platform !== 'win32' || hasPathSeparator(command)) return command;

  const commandExt = path.extname(command);
  const defaultExts = ['.cmd', '.exe', '.bat', '.com'];
  const envExts = (env.PATHEXT || '')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  const candidateExts = commandExt
    ? ['']
    : [...defaultExts, ...envExts.filter((ext) => !defaultExts.includes(ext))];

  for (const dir of pathEnv(env).split(';').filter(Boolean)) {
    for (const ext of candidateExts) {
      const candidate = path.join(dir, command + ext);
      if (executableExists(candidate)) return candidate;
    }
  }

  return command;
}

/**
 * Windows command line has a ~32,767 character limit (CreateProcessW).
 * When --append-system-prompt is too long, prepend it to the attachment
 * file and remove it from CLI args to avoid spawn ENAMETOOLONG.
 */
function fixLongAppendSystemPrompt(args, attachmentPath, command) {
  if (process.platform !== 'win32' || !attachmentPath) return args;

  const idx = args.indexOf('--append-system-prompt');
  if (idx === -1) return args;

  const systemPrompt = args[idx + 1];
  if (!systemPrompt) return args;

  // Rough estimate: include command name and a safety margin
  const totalLength = (command?.length || 10) + args.reduce((acc, s) => acc + s.length + 1, 0);
  if (totalLength < 30000) return args;

  try {
    const original = fs.readFileSync(attachmentPath, 'utf8');
    fs.writeFileSync(attachmentPath, systemPrompt + '\n\n' + original, 'utf8');
  } catch (e) {
    // If we can't modify the file, keep original args and hope for the best
    return args;
  }

  const newArgs = [...args];
  newArgs.splice(idx, 2);
  return newArgs;
}

function createPromptAttachment(rootDir, prompt) {
  const promptDir = path.join(rootDir, '.runtime', 'prompts');
  fs.mkdirSync(promptDir, { recursive: true });
  const filePath = path.join(
    promptDir,
    `prompt-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`
  );
  fs.writeFileSync(filePath, prompt, 'utf8');
  return filePath;
}

function prepareCliPrompts(messages, tools, backend) {
  const systemMessages = messages.filter((m) => ['system', 'developer'].includes(m.role));
  const nonSystemMessages = messages.filter((m) => !['system', 'developer'].includes(m.role));
  const baseSystem = systemMessages
    .map((m) => normalizeContent(m.content))
    .filter(Boolean)
    .join('\n\n');
  const directText = backend.name === 'global';
  const toolPrompt = directText && tools?.length ? buildToolSystemPrompt(tools) : '';
  const combinedSystem = toolPrompt
    ? (baseSystem ? `${baseSystem}\n\n${toolPrompt}` : toolPrompt)
    : baseSystem;
  // Place [Tool Protocol] in --append-system-prompt when safely under ARG_MAX so the
  // model sees tool schemas as system instructions instead of echoing user-turn text.
  const toolInSystem = Boolean(toolPrompt) && Buffer.byteLength(combinedSystem, 'utf8') <= 131072;
  const appendSystemPrompt = toolInSystem ? combinedSystem : baseSystem;
  const prompt = buildPrompt(nonSystemMessages, toolInSystem ? [] : tools, directText);
  return { appendSystemPrompt, prompt };
}

function runQoderCnCli({
  messages,
  attachments = [],
  model,
  tools,
  reasoningEffort,
  thinking,
  thinkingBudget,
  contextWindow,
  maxOutputTokens,
  maxRetries,
  outputPreference,
  timeoutMs = Number(process.env.QODERCN_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
  signal,
  onUsage,
  onThinking,
  rootDir = process.cwd(),
}) {
  const backend = getCliBackend();
  const token = process.env[backend.tokenEnvVar];
  if (!token && !hasStoredCredentials(backend)) {
    throw new AppError(
      401,
      'cli_token_missing',
      `${backend.tokenEnvVar} is not configured and no stored login credentials were found. Set it in .env or run \`${backend.command} login\` first.`,
      'authentication_error'
    );
  }

  const { appendSystemPrompt, prompt } = prepareCliPrompts(messages, tools, backend);

  const command = resolveCliCommand(process.env.CLI_COMMAND || process.env.QODERCN_CLI_PATH || backend.command);
  const modelRoute = resolveModelRoute(model);
  const cliModel = modelRoute.cliModel;
  const effort = reasoningEffort || modelRoute.reasoningEffort || process.env.QODERCN_REASONING_EFFORT;
  const windowSize = contextWindow || process.env.QODERCN_CONTEXT_WINDOW;
  const outputTokens = maxOutputTokens || process.env.QODERCN_MAX_OUTPUT_TOKENS;
  const attachmentPath = backend.name === "global" ? null : createPromptAttachment(rootDir, prompt);
  const args = buildCliArgs({
    prompt: attachmentPath ? prompt : null,
    model: cliModel,
    reasoningEffort: effort,
    thinking, thinkingBudget,
    contextWindow: windowSize,
    maxOutputTokens: outputPreference ? undefined : outputTokens,
    maxRetries,
    attachmentPath,
    extraAttachments: attachments,
    systemPrompt: backend.name === 'global' ? (appendSystemPrompt || 'Follow the user instructions directly.') : undefined,
    appendSystemPrompt: backend.name === 'global' ? undefined : (appendSystemPrompt || undefined),
    settingSources: backend.name === 'global' ? 'user' : undefined,
  });
  const spawnSpec = buildSpawnCommand(command, args, backend);
  const finalArgs = fixLongAppendSystemPrompt(spawnSpec.args, attachmentPath, spawnSpec.command);

  return new Promise((resolve, reject) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;

    const child = spawnQoder(spawnSpec.command, finalArgs, {
      cwd: rootDir,
      env: buildChildEnv(rootDir, token, backend),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }, backend, outputPreference, outputTokens);

    child.stdin.on('error', () => {});
    child.stdin.end(attachmentPath ? undefined : prompt);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (attachmentPath) fs.rmSync(attachmentPath, { force: true });
      fn(value);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    const onAbort = () => {
      child.kill();
      finish(
        reject,
        new AppError(499, 'request_cancelled', 'Request was cancelled by the client.')
      );
    };

    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.('abort', onAbort, { once: true });

    child.on('error', (error) => {
      const code = error.code === 'ENOENT' ? 'cli_not_found' : 'cli_error';
      const message =
        error.code === 'ENOENT'
          ? `${backend.command} is not installed or not on PATH.`
          : `Failed to start ${backend.command}.`;
      finish(reject, new AppError(502, code, message));
    });

    child.stdout.on('data', (chunk) => {
      try {
        stdoutBytes = appendChunk(stdoutChunks, chunk, stdoutBytes);
      } catch (error) {
        child.kill();
        finish(reject, error);
      }
    });

    child.stderr.on('data', (chunk) => {
      try {
        stderrBytes = appendChunk(stderrChunks, chunk, stderrBytes);
      } catch (error) {
        child.kill();
        finish(reject, error);
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      if (timedOut) {
        finish(reject, new AppError(504, 'upstream_timeout', `${backend.command} request timed out.`));
        return;
      }
      if (code !== 0) {
        const record = parseMaybeJsonLines(Buffer.concat(stdoutChunks).toString('utf8')).at(-1);
        if (record?.is_error) return finish(reject, resultError(record));
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        const detail = redactString(stderr).trim();
        const suffix = detail ? ` ${detail.slice(0, 240)}` : '';
        finish(reject, new AppError(502, 'upstream_error', `${backend.command} failed.${suffix}`));
        return;
      }

      try {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const parsedLines = parseMaybeJsonLines(stdout);
        const last = parsedLines.at(-1);
        if (onUsage && last) {
          onUsage(last.usage ? { ...last.usage, ...(typeof last.total_credits === 'number' ? { total_credits: last.total_credits } : {}) } : undefined);
        }
        if (onThinking) {
          for (const rec of parsedLines) {
            const th = extractThinkingDelta(rec);
            if (th) onThinking(th);
          }
        }
        finish(resolve, extractAssistantContent(stdout));
      } catch (error) {
        finish(reject, error);
      }
    });
  });
}

/**
 * Extract a text delta from a single stream-json line.
 *
 * The CLI's `--output-format stream-json` emits one JSON object per line with
 * various `type` values.  Only `assistant`-type messages carry incremental
 * text that should be forwarded to the client.
 *
 * Returns a non-empty string when text is available, or `null` to skip.
 */
function extractStreamDelta(record) {
  if (!record || typeof record !== 'object') return null;

  if (record.type === 'assistant') {
    if (record.message && Array.isArray(record.message.content)) {
      const texts = record.message.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text);
      if (texts.length) return texts.join('');
    }
    if (typeof record.delta === 'string') return record.delta;
    if (typeof record.text === 'string') return record.text;
  }

  return null;
}

function extractThinkingDelta(record) {
  if (!record || typeof record !== 'object') return null;
  if (record.type === 'assistant' && record.message && Array.isArray(record.message.content)) {
    const parts = record.message.content
      .filter((b) => b && b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking)
      .map((b) => b.thinking);
    if (parts.length) return parts.join('');
  }
  return null;
}

function streamRecords(onDelta, onUsage, onLimit, onThinking = null) {
  let pending = '';
  let partialText = false;
  let partialThinking = false;
  function flush() {
    if (pending) onDelta(pending);
    pending = '';
  }
  function read(line) {
    let record;
    try { record = JSON.parse(line); } catch { return; }
    if (record?.type === 'result') {
      const u = record.usage
        ? { ...record.usage, ...(typeof record.total_credits === 'number' ? { total_credits: record.total_credits } : {}) }
        : (typeof record.total_credits === 'number' ? { total_credits: record.total_credits } : undefined);
      onUsage?.(u);
    }
    if (onLimit && record?.type === 'result' && record.stop_reason === 'max_tokens') {
      pending = '';
      onLimit();
      return;
    }
    if (record?.is_error) throw resultError(record, pending.trim() === sizeDiagnostic);
    if (record?.type === 'stream_event') {
      const event = record.event;
      if (event?.type === 'message_start') {
        partialText = false;
        partialThinking = false;
      }
      if (event?.type === 'content_block_delta' && event.delta?.type === 'thinking_delta' &&
          typeof event.delta.thinking === 'string' && event.delta.thinking) {
        partialThinking = true;
        onThinking?.(event.delta.thinking);
        return;
      }
      if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' &&
          typeof event.delta.text === 'string' && event.delta.text) {
        partialText = true;
        onDelta(event.delta.text);
      }
      return;
    }
    if (onThinking && record?.type === 'assistant') {
      const th = extractThinkingDelta(record);
      if (th && !partialThinking) onThinking(th);
      if (th) partialThinking = false;
    }
    // The CLI repeats the completed text in an assistant record.
    if (partialText && record?.type === 'assistant' && extractStreamDelta(record)) {
      partialText = false;
      return;
    }
    const delta = extractStreamDelta(record);
    if (!delta) return;
    flush();
    if (delta.trim() === sizeDiagnostic ||
        (onLimit && delta.startsWith('The model reached its output token limit and the response is incomplete.'))) pending = delta;
    else onDelta(delta);
  }
  return {read,flush};
}

function runQoderCnCliStream({
  messages,
  images = [],
  attachments = [],
  model,
  tools,
  reasoningEffort,
  thinking,
  thinkingBudget,
  contextWindow,
  maxOutputTokens,
  maxRetries,
  outputPreference,
  timeoutMs = Number(process.env.QODERCN_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
  signal,
  onUsage,
  onThinking,
  rootDir = process.cwd(),
  onLimit,
  onDelta,
}) {
  const backend = getCliBackend();
  const token = process.env[backend.tokenEnvVar];
  if (!token && !hasStoredCredentials(backend)) {
    throw new AppError(
      401,
      'cli_token_missing',
      `${backend.tokenEnvVar} is not configured and no stored login credentials were found. Set it in .env or run \`${backend.command} login\` first.`,
      'authentication_error'
    );
  }

  const { appendSystemPrompt, prompt } = prepareCliPrompts(messages, tools, backend);

  const command = resolveCliCommand(process.env.CLI_COMMAND || process.env.QODERCN_CLI_PATH || backend.command);
  const modelRoute = resolveModelRoute(model);
  const cliModel = modelRoute.cliModel;
  const effort = reasoningEffort || modelRoute.reasoningEffort || process.env.QODERCN_REASONING_EFFORT;
  const windowSize = contextWindow || process.env.QODERCN_CONTEXT_WINDOW;
  const outputTokens = maxOutputTokens || process.env.QODERCN_MAX_OUTPUT_TOKENS;
  const attachmentPath = backend.name === "global" ? null : createPromptAttachment(rootDir, prompt);
  const args = buildCliArgs({
    prompt: attachmentPath ? prompt : null,
    model: cliModel,
    reasoningEffort: effort,
    thinking, thinkingBudget,
    contextWindow: windowSize,
    maxOutputTokens: outputPreference ? undefined : outputTokens,
    maxRetries,
    attachmentPath,
    extraAttachments: attachments,
    systemPrompt: backend.name === 'global' ? (appendSystemPrompt || 'Follow the user instructions directly.') : undefined,
    appendSystemPrompt: backend.name === 'global' ? undefined : (appendSystemPrompt || undefined),
    settingSources: backend.name === 'global' ? 'user' : undefined,
    stream: true,
  });
  const extendedStream = !!outputPreference && outputTokens > 32768;
  if (extendedStream) args.push('--include-partial-messages');
  if (images.length) args.push('--input-format', 'stream-json');
  const spawnSpec = buildSpawnCommand(command, args, backend);
  const finalArgs = fixLongAppendSystemPrompt(spawnSpec.args, attachmentPath, spawnSpec.command);

  return new Promise((resolve, reject) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;
    const decoder = new (require('node:string_decoder').StringDecoder)('utf8');
    let lineBuffer = '';
    const fullTextParts = [];
    let limited = false;
    let textBytes = 0;
    const records = streamRecords(delta => {
      textBytes += Buffer.byteLength(delta);
      if (textBytes > MAX_OUTPUT_BYTES) throw new AppError(502,'upstream_output_too_large','Output exceeded the limit.');
      if (extendedStream && !settled && !timedOut) timer.refresh();
      fullTextParts.push(delta);
      onDelta(delta);
    }, onUsage, onLimit && (() => { limited = true; onLimit(); }), onThinking);

    const child = spawnQoder(spawnSpec.command, finalArgs, {
      cwd: rootDir,
      env: buildChildEnv(rootDir, token, backend),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }, backend, outputPreference, outputTokens);

    child.stdin.on('error', () => {});
    child.stdin.end(images.length ? imageInput(prompt, images) : attachmentPath ? undefined : prompt);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (attachmentPath) fs.rmSync(attachmentPath, { force: true });
      fn(value);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    const onAbort = () => {
      child.kill();
      finish(
        reject,
        new AppError(499, 'request_cancelled', 'Request was cancelled by the client.')
      );
    };

    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.('abort', onAbort, { once: true });

    child.on('error', (error) => {
      const code = error.code === 'ENOENT' ? 'cli_not_found' : 'cli_error';
      const message =
        error.code === 'ENOENT'
          ? `${backend.command} is not installed or not on PATH.`
          : `Failed to start ${backend.command}.`;
      finish(reject, new AppError(502, code, message));
    });

    child.stdout.on('data', (chunk) => {
      if (settled || timedOut) return;
      try {
        const nextBytes = stdoutBytes + chunk.length;
        // Hundreds of thousands of individual JSON events dwarf the actual answer.
        if (nextBytes > (extendedStream ? 256 * 1024 * 1024 : MAX_OUTPUT_BYTES)) {
          throw new AppError(502, 'upstream_output_too_large', `${backend.command} output exceeded the limit.`);
        }
        stdoutBytes = nextBytes;
      } catch (error) {
        child.kill();
        finish(reject, error);
        return;
      }

      lineBuffer += decoder.write(chunk);
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() || '';

      try {
        if (lineBuffer.length > MAX_OUTPUT_BYTES) throw new AppError(502,'upstream_output_too_large','CLI record too large.');
        for (const line of lines) if (line.trim()) records.read(line);
      } catch (error) {
        child.kill();
        finish(reject, error);
      }
    });

    child.stderr.on('data', (chunk) => {
      try {
        stderrBytes = appendChunk(stderrChunks, chunk, stderrBytes);
      } catch (error) {
        child.kill();
        finish(reject, error);
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      if (timedOut) {
        return finish(reject, new AppError(504, 'upstream_timeout', 'Qoder CLI timed out.'));
      }
      lineBuffer += decoder.end();
      try {
        if (lineBuffer.trim()) records.read(lineBuffer);
        if (!timedOut && code === 0) records.flush();
      } catch (error) {
        return finish(reject, error);
      }
      if (limited && fullTextParts.length) return finish(resolve, fullTextParts.join(''));
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        const detail = images.length ? '' : redactString(stderr).trim();
        const suffix = detail ? ` ${detail.slice(0, 240)}` : '';
        finish(reject, new AppError(502, 'upstream_error', `${backend.command} failed.${suffix}`));
        return;
      }

      if (!fullTextParts.length) return finish(reject, new AppError(502, 'empty_output', 'CLI returned no text.'));
      finish(resolve, fullTextParts.join(''));
    });
  });
}

module.exports = {
  ATTACHMENT_INSTRUCTION,
  buildCliArgs,
  buildPrompt,
  buildSpawnCommand,
  createPromptAttachment,
  extractAssistantContent,
  extractStreamDelta,
  streamRecords,
  fixLongAppendSystemPrompt,
  getCliBackend,
  hasStoredCredentials,
  normalizeMessages,
  prepareCliPrompts,
  resolveCliCommand,
  runQoderCnCli,
  runQoderCnCliStream,
};
