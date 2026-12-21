const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  buildCliArgs,
  buildPrompt,
  buildSpawnCommand,
  createPromptAttachment,
  extractAssistantContent,
  extractStreamDelta,
  fixLongAppendSystemPrompt,
  resolveCliCommand,
} = require('../clean/qodercn-cli');
const { resolveModelRoute } = require('../clean/models');

test('prompt preserves multi-turn messages', () => {
  const prompt = buildPrompt([
    { role: 'system', content: 'Be terse.' },
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'second' },
    { role: 'user', content: 'third' },
  ]);

  assert.match(prompt, /Be terse/);
  assert.match(prompt, /first/);
  assert.match(prompt, /second/);
  assert.match(prompt, /third/);
});

test('extracts final assistant content from JSON output', () => {
  const output = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'draft' }] } }),
    JSON.stringify({ type: 'result', result: 'OK' }),
  ].join('\n');

  assert.equal(extractAssistantContent(output), 'OK');
});

test('rejects unstructured text output', () => {
  assert.throws(() => extractAssistantContent('Thinking...\nOK'), /structured JSON/);
});

test('builds qoderclicn print-mode args without unsupported flags', () => {
  const args = buildCliArgs({ prompt: 'hello', model: 'auto' });

  assert.deepEqual(args.slice(0, 5), ['--print', '--output-format', 'json', '--model', 'auto']);
  assert.equal(args.at(-2), '--');
  assert.equal(args.at(-1), 'hello');
  assert.equal(args.includes('--max-turns=1'), false);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});

test('builds qoderclicn reasoning effort args when requested', () => {
  const args = buildCliArgs({ prompt: 'hello', model: 'Qwen3.7-Max', reasoningEffort: 'high' });

  assert.equal(args.includes('--reasoning-effort'), true);
  assert.equal(args[args.indexOf('--reasoning-effort') + 1], 'high');
  assert.equal(args.at(-1), 'hello');
});

test('resolves effort model aliases to base qoderclicn model and effort', () => {
  assert.deepEqual(resolveModelRoute('qwen3.7-max-effort-high'), {
    baseModelId: 'qwen3.7-max',
    cliModel: 'Qwen3.7-Max',
    reasoningEffort: 'high',
  });
});

test('builds qoderclicn context and output token args when requested', () => {
  const args = buildCliArgs({
    prompt: 'hello',
    model: 'Qwen3.7-Max',
    contextWindow: 200000,
    maxOutputTokens: 4096,
  });

  assert.equal(args[args.indexOf('--context-window') + 1], '200000');
  assert.equal(args[args.indexOf('--max-output-tokens') + 1], '4096');
});

test('builds qoderclicn attachment args without putting long prompt on command line', () => {
  const longPrompt = 'x'.repeat(100000);
  const args = buildCliArgs({
    prompt: longPrompt,
    model: 'Qwen3.7-Max',
    attachmentPath: '/tmp/prompt.txt',
  });

  assert.equal(args.includes('--attachment'), true);
  assert.equal(args[args.indexOf('--attachment') + 1], '/tmp/prompt.txt');
  assert.equal(args.includes(longPrompt), false);
  assert.match(args.at(-1), /attached OpenAI-compatible/);
});

test('creates prompt attachment under project runtime directory', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qodercn-prompt-'));
  try {
    const filePath = createPromptAttachment(temp, 'hello');
    assert.equal(filePath.startsWith(path.join(temp, '.runtime', 'prompts')), true);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'hello');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('wraps Windows cmd shims for spawning', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const spec = buildSpawnCommand('C:\\bin\\qoderclicn.cmd', ['--version']);
    assert.match(spec.command, /cmd\.exe$/i);
    assert.deepEqual(spec.args.slice(0, 4), ['/d', '/s', '/c', 'C:\\bin\\qoderclicn.cmd']);
    assert.equal(spec.args.at(-1), '--version');
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
});

test('uses qoderclicn JS bundle directly when npm cmd shim is available', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qodercn-spawn-'));
  const shim = path.join(temp, 'qoderclicn.cmd');
  const bundle = path.join(
    temp,
    'node_modules',
    '@qodercn-ai',
    'qoderclicn',
    'bundle',
    'qoderclicn.js'
  );
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.writeFileSync(shim, '@echo off\n');
  fs.writeFileSync(bundle, 'console.log("ok")\n');

  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const spec = buildSpawnCommand(shim, ['--print', 'hello']);
    assert.equal(spec.command, process.execPath);
    assert.equal(spec.args[0], bundle);
    assert.equal(spec.args.at(-1), 'hello');
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('resolves bare qoderclicn command to Windows npm cmd shim on PATH', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qodercn-path-'));
  const shim = path.join(temp, 'qoderclicn.cmd');
  fs.writeFileSync(shim, '@echo off\n');

  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const command = resolveCliCommand('qoderclicn', { PATH: temp, PATHEXT: '.EXE;.BAT;.CMD' });
    assert.equal(command, shim);
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('resolveCliCommand keeps explicit CLI paths unchanged', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    assert.equal(resolveCliCommand('C:\\bin\\qoderclicn.cmd', { PATH: '' }), 'C:\\bin\\qoderclicn.cmd');
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
});

test('builds stream-json output format when stream is requested', () => {
  const args = buildCliArgs({ prompt: 'hello', model: 'auto', stream: true });
  assert.deepEqual(args.slice(0, 5), ['--print', '--output-format', 'stream-json', '--model', 'auto']);
});

test('defaults to non-streaming json format when stream is not set', () => {
  const args = buildCliArgs({ prompt: 'hello', model: 'auto' });
  assert.deepEqual(args.slice(0, 5), ['--print', '--output-format', 'json', '--model', 'auto']);
});

test('extractStreamDelta extracts text from assistant message with content array', () => {
  const record = {
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'Hello world' }] },
  };
  assert.equal(extractStreamDelta(record), 'Hello world');
});

test('extractStreamDelta extracts text from assistant message with delta field', () => {
  const record = { type: 'assistant', delta: 'partial text' };
  assert.equal(extractStreamDelta(record), 'partial text');
});

test('extractStreamDelta extracts text from assistant message with text field', () => {
  const record = { type: 'assistant', text: 'some text' };
  assert.equal(extractStreamDelta(record), 'some text');
});

test('extractStreamDelta returns null for non-assistant types', () => {
  assert.equal(extractStreamDelta({ type: 'system' }), null);
  assert.equal(extractStreamDelta({ type: 'result', result: 'done' }), null);
  assert.equal(extractStreamDelta({ type: 'user', content: 'hi' }), null);
});

test('extractStreamDelta returns null for tool_use content blocks', () => {
  const record = {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] },
  };
  assert.equal(extractStreamDelta(record), null);
});

test('extractStreamDelta returns null for null or non-object input', () => {
  assert.equal(extractStreamDelta(null), null);
  assert.equal(extractStreamDelta(undefined), null);
  assert.equal(extractStreamDelta('string'), null);
});

test('extractStreamDelta joins multiple text blocks', () => {
  const record = {
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text: 'first ' },
        { type: 'tool_use', name: 'X', input: {} },
        { type: 'text', text: 'second' },
      ],
    },
  };
  assert.equal(extractStreamDelta(record), 'first second');
});

test('fixLongAppendSystemPrompt returns original args on non-Windows', () => {
  const args = ['--print', '--append-system-prompt', 'sys', '--model', 'auto'];
  const result = fixLongAppendSystemPrompt(args, '/tmp/prompt.txt', 'qoderclicn');
  assert.deepEqual(result, args);
});

test('fixLongAppendSystemPrompt moves long system prompt into attachment on Windows', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qodercn-fix-'));
    const attachmentPath = path.join(tempDir, 'prompt.txt');
    fs.writeFileSync(attachmentPath, 'original content', 'utf8');

    const longSystemPrompt = 'x'.repeat(40000);
    const args = ['--print', '--append-system-prompt', longSystemPrompt, '--model', 'auto'];
    const result = fixLongAppendSystemPrompt(args, attachmentPath, 'qoderclicn');

    // --append-system-prompt should be removed from args
    assert.equal(result.includes('--append-system-prompt'), false);
    assert.equal(result.includes(longSystemPrompt), false);

    // system prompt should be prepended to attachment
    const newContent = fs.readFileSync(attachmentPath, 'utf8');
    assert.equal(newContent.startsWith(longSystemPrompt + '\n\noriginal content'), true);

    fs.rmSync(tempDir, { recursive: true, force: true });
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
});

test('fixLongAppendSystemPrompt keeps args when command line is short', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qodercn-short-'));
    const attachmentPath = path.join(tempDir, 'prompt.txt');
    fs.writeFileSync(attachmentPath, 'original content', 'utf8');

    const shortSystemPrompt = 'be helpful';
    const args = ['--print', '--append-system-prompt', shortSystemPrompt, '--model', 'auto'];
    const result = fixLongAppendSystemPrompt(args, attachmentPath, 'qoderclicn');

    // args should remain unchanged because total length is below threshold
    assert.deepEqual(result, args);

    // attachment should remain unchanged
    const content = fs.readFileSync(attachmentPath, 'utf8');
    assert.equal(content, 'original content');

    fs.rmSync(tempDir, { recursive: true, force: true });
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
});

test('international CLI receives exact output presets without rounding other limits', t => {
  const previous = process.env.CLI_BACKEND;
  t.after(() => {
    if (previous === undefined) delete process.env.CLI_BACKEND;
    else process.env.CLI_BACKEND = previous;
  });
  function output(maxOutputTokens) {
    const args = buildCliArgs({model:'DeepSeek-Flash', prompt:null, maxOutputTokens});
    return args[args.indexOf('--max-output-tokens') + 1];
  }
  process.env.CLI_BACKEND='global';
  assert.equal(output(16384),'16k');
  assert.equal(output('32768'),'32k');
  assert.equal(output(128000),'128000');
  process.env.CLI_BACKEND='cn';
  assert.equal(output(32768),'32768');
});

test('413 diagnostics are not emitted as assistant answers before a failed result',()=>{
  const {streamRecords}=require('../clean/qodercn-cli');
  const diagnostic='inference.remoteChat.stream failed (413): Error in upstream response';
  const line=JSON.stringify({type:'assistant',message:{content:[{type:'text',text:diagnostic}]}});
  const output=[];
  const records=streamRecords(delta=>output.push(delta));
  records.read(line);
  assert.deepEqual(output,[]);
  assert.throws(()=>records.read(JSON.stringify({type:'result',is_error:true})),
    {status:413,code:'upstream_request_too_large'});
  assert.deepEqual(output,[]);
  assert.throws(()=>extractAssistantContent(JSON.stringify({type:'result',is_error:true,result:diagnostic})),{status:413});
  const valid=streamRecords(delta=>output.push(delta));
  valid.read(line);
  valid.read(JSON.stringify({type:'result',is_error:false}));
  valid.flush();
  assert.deepEqual(output,[diagnostic]);
});

test('global single user input avoids JSON escaping and preserves special characters',()=>{
  const text='const s = "A";\nfoo("B");\n'.repeat(30000);
  const prompt=content=>buildPrompt([{role:'user',content}],[],true);
  assert.equal(prompt(text),text);
  for(const cmd of [' /clear','!command','@file','#memory'])assert.notEqual(prompt(cmd),cmd);
  assert.match(buildPrompt([{role:'user',content:text}],[{name:'lookup'}],true),/Tool Protocol/);
  const turns=[{role:'user',content:'a'},{role:'assistant',content:'b'},{role:'user',content:'c'}];
  assert.deepEqual(JSON.parse(buildPrompt(turns,[],true).split('\n\n').at(-1)).messages,turns);
});
test('CLI result errors array preserves 413 without exposing upstream detail',()=>{
  const r={type:'result',is_error:true,errors:['inference.remoteChat.stream failed (413): Error in upstream response']};
  assert.throws(()=>extractAssistantContent(JSON.stringify(r)),{status:413,code:'upstream_request_too_large'});
});

test('normalizeMessages preserves tool name and serializes object tool_call arguments', () => {
  const { normalizeMessages } = require('../clean/qodercn-cli');
  const out = normalizeMessages([
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: { q: 'hi' } } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'lookup', content: 'ok' },
  ]);
  assert.match(out[0].content, /with arguments: \{"q":"hi"\}/);
  assert.equal(out[1].content, '<tool_result id="c1" name="lookup">\nok\n</tool_result>');
});

test('prepareCliPrompts places Tool Protocol in system prompt for global CLI when under limit', () => {
  const { prepareCliPrompts } = require('../clean/qodercn-cli');
  const msgs = [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'hi' }];
  const tools = [{ name: 'terminal', description: 'Run shell', parameters: { type: 'object' } }];
  const small = prepareCliPrompts(msgs, tools, { name: 'global' });
  assert.match(small.appendSystemPrompt, /You are helpful\./);
  assert.match(small.appendSystemPrompt, /\[Tool Protocol\]/);
  assert.equal(small.prompt, 'hi');

  const huge = prepareCliPrompts(msgs, [{ name: 'big', description: 'x'.repeat(140000), parameters: {} }], { name: 'global' });
  assert.equal(huge.appendSystemPrompt, 'You are helpful.');
  assert.match(huge.prompt, /\[Tool Protocol\]/);
});

test('buildCliArgs supports --system-prompt override and --setting-sources', () => {
  const args = buildCliArgs({ prompt: null, model: 'DeepSeek-Flash', systemPrompt: 'sys', settingSources: 'user' });
  assert.equal(args[args.indexOf('--system-prompt') + 1], 'sys');
  assert.equal(args.includes('--append-system-prompt'), false);
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
});
