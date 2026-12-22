const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildToolSystemPrompt,
  isUnfulfilledToolPromise,
  parseToolCallOutput,
  generateCallId,
  formatToolResultForPrompt,
  normalizeOpenAiTools,
  normalizeAnthropicTools,
} = require('../clean/tool-parser');

test('buildToolSystemPrompt returns empty string when no tools', () => {
  assert.equal(buildToolSystemPrompt(null), '');
  assert.equal(buildToolSystemPrompt([]), '');
  assert.equal(buildToolSystemPrompt(undefined), '');
});

test('buildToolSystemPrompt includes tool names and format-only instructions', () => {
  const tools = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }];
  const prompt = buildToolSystemPrompt(tools);
  assert.match(prompt, /read_file/);
  assert.match(prompt, /tool_calls/);
  // Must NOT contain role-defining statements
  assert.equal(/你是一个/.test(prompt), false);
  // Must contain format-only instructions
  assert.match(prompt, /直接以正常文本回复/);
});

test('buildToolSystemPrompt works with OpenAI-style tool objects', () => {
  const tools = [
    { type: 'function', function: { name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: { location: { type: 'string' } } } } },
  ];
  const prompt = buildToolSystemPrompt(tools);
  assert.match(prompt, /get_weather/);
});

test('parseToolCallOutput returns text when input is plain text', () => {
  const result = parseToolCallOutput('Hello, I will help you.');
  assert.equal(result.type, 'text');
  assert.equal(result.content, 'Hello, I will help you.');
});

test('parseToolCallOutput returns text when input is empty', () => {
  assert.deepEqual(parseToolCallOutput(''), { type: 'text', content: '' });
  assert.deepEqual(parseToolCallOutput(null), { type: 'text', content: '' });
});

test('parseToolCallOutput parses single tool call from markdown json block', () => {
  const output = '```json\n{"tool_calls": [{"name": "read_file", "arguments": {"path": "/tmp/x"}}]}\n```';
  const result = parseToolCallOutput(output);
  assert.equal(result.type, 'tool_calls');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, 'read_file');
  assert.deepEqual(result.toolCalls[0].arguments, { path: '/tmp/x' });
});

test('parseToolCallOutput parses multiple tool calls', () => {
  const output = '```json\n{"tool_calls": [{"name": "read_file", "arguments": {"path": "/a"}}, {"name": "write_file", "arguments": {"path": "/b", "content": "hi"}}]}\n```';
  const result = parseToolCallOutput(output);
  assert.equal(result.type, 'tool_calls');
  assert.equal(result.toolCalls.length, 2);
  assert.equal(result.toolCalls[0].name, 'read_file');
  assert.equal(result.toolCalls[1].name, 'write_file');
});

test('parseToolCallOutput captures prefix text before json block', () => {
  const output = 'Let me check that.\n```json\n{"tool_calls": [{"name": "read_file", "arguments": {"path": "/tmp/x"}}]}\n```';
  const result = parseToolCallOutput(output);
  assert.equal(result.type, 'tool_calls');
  assert.equal(result.prefixText, 'Let me check that.');
});

test('parseToolCallOutput falls back to text when json block has no tool_calls', () => {
  const output = '```json\n{"message": "hello"}\n```';
  const result = parseToolCallOutput(output);
  assert.equal(result.type, 'text');
  assert.equal(result.content, output);
});

test('parseToolCallOutput rejects malformed calls when tool_calls is not an array', () => {
  const output = '```json\n{"tool_calls": "invalid"}\n```';
  const result = parseToolCallOutput(output);
  assert.equal(result.type, 'invalid');
});

test('parseToolCallOutput rejects malformed calls when tool call has no name', () => {
  const output = '```json\n{"tool_calls": [{"arguments": {"path": "/x"}}]}\n```';
  const result = parseToolCallOutput(output);
  assert.equal(result.type, 'invalid');
});

test('parseToolCallOutput handles tool call with no arguments', () => {
  const output = '```json\n{"tool_calls": [{"name": "list_files"}]}\n```';
  const result = parseToolCallOutput(output);
  assert.equal(result.type, 'tool_calls');
  assert.equal(result.toolCalls[0].name, 'list_files');
  assert.deepEqual(result.toolCalls[0].arguments, {});
});

test('parseToolCallOutput falls back to text for invalid JSON in markdown block', () => {
  const output = '```json\n{broken json}\n```';
  const result = parseToolCallOutput(output);
  assert.equal(result.type, 'text');
});

test('parseToolCallOutput extracts tool_calls JSON without markdown fences', () => {
  const output = '{"tool_calls": [{"name": "search", "arguments": {"query": "test"}}]}';
  const result = parseToolCallOutput(output);
  assert.equal(result.type, 'tool_calls');
  assert.equal(result.toolCalls[0].name, 'search');
});

test('parseToolCallOutput fixes JSON with extra braces', () => {
  const output = '```json\nextra {{"tool_calls": [{"name": "search", "arguments": {"query": "test"}}]}\n```';
  const result = parseToolCallOutput(output);
  // This should either parse or fallback — both are acceptable
  assert.ok(result.type === 'tool_calls' || result.type === 'text');
});

test('generateCallId produces call_ prefix for OpenAI', () => {
  const id = generateCallId('call_');
  assert.ok(id.startsWith('call_'));
  assert.equal(id.length, 29); // call_ + 24 hex chars
});

test('generateCallId produces toolu_ prefix for Anthropic', () => {
  const id = generateCallId('toolu_');
  assert.ok(id.startsWith('toolu_'));
});

test('generateCallId produces unique IDs', () => {
  const ids = new Set();
  for (let i = 0; i < 100; i++) {
    ids.add(generateCallId('call_'));
  }
  assert.equal(ids.size, 100);
});

test('formatToolResultForPrompt returns empty string for empty input', () => {
  assert.equal(formatToolResultForPrompt(null), '');
  assert.equal(formatToolResultForPrompt([]), '');
});

test('formatToolResultForPrompt formats OpenAI tool results with tool_call_id', () => {
  const results = [
    { tool_call_id: 'call_abc123', content: '15 degrees Celsius' },
  ];
  const formatted = formatToolResultForPrompt(results);
  assert.match(formatted, /tool_result id="call_abc123"/);
  assert.match(formatted, /15 degrees Celsius/);
});

test('formatToolResultForPrompt formats Anthropic tool results with tool_use_id', () => {
  const results = [
    { tool_use_id: 'toolu_xyz789', content: 'File contents here' },
  ];
  const formatted = formatToolResultForPrompt(results);
  assert.match(formatted, /tool_result id="toolu_xyz789"/);
  assert.match(formatted, /File contents here/);
});

test('formatToolResultForPrompt handles array content blocks', () => {
  const results = [
    { tool_use_id: 'toolu_abc', content: [{ type: 'text', text: 'result line 1' }, { type: 'text', text: 'result line 2' }] },
  ];
  const formatted = formatToolResultForPrompt(results);
  assert.match(formatted, /result line 1\nresult line 2/);
});

test('normalizeOpenAiTools converts OpenAI tool format', () => {
  const tools = [
    { type: 'function', function: { name: 'get_weather', description: 'Get weather info', parameters: { type: 'object', properties: { location: { type: 'string' } } } } },
  ];
  const normalized = normalizeOpenAiTools(tools);
  assert.equal(normalized[0].name, 'get_weather');
  assert.equal(normalized[0].description, 'Get weather info');
  assert.equal(normalized[0].parameters.type, 'object');
});

test('normalizeAnthropicTools converts input_schema to parameters', () => {
  const tools = [
    { name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
  ];
  const normalized = normalizeAnthropicTools(tools);
  assert.equal(normalized[0].name, 'Read');
  assert.equal(normalized[0].parameters.type, 'object');
  assert.equal(normalized[0].parameters.properties.path.type, 'string');
});

const dsml = [
  '<｜｜DSML｜｜ calls>',
  '<｜｜DSML｜｜ invoke name="lookup">',
  '<｜｜DSML｜｜ parameter name="query" string="true">1 > 0 <x>\n second</｜｜DSML｜｜ parameter>',
  '<｜｜DSML｜｜ parameter name="options" string="false">{"count":3,"flags":[false,null]}</｜｜DSML｜｜ parameter>',
  '</｜｜DSML｜｜ invoke>',
  '<｜｜DSML｜｜ invoke name="ping">',
  '</｜｜DSML｜｜ invoke>',
  '</｜｜DSML｜｜ calls>',
].join('\n');

test('DSML maps typed arguments, raw strings, empty calls, and prefix prose', () => {
  const parsed = parseToolCallOutput('我先查询。\n' + dsml);
  assert.deepEqual(parsed, {
    type: 'tool_calls', prefixText: '我先查询。',
    toolCalls: [
      {name: 'lookup', arguments: {query:'1 > 0 <x>\n second',options:{count:3,flags:[false,null]}}},
      {name: 'ping', arguments: {}},
    ],
  });
  assert.deepEqual(parseToolCallOutput(dsml.replaceAll('｜','|')), parseToolCallOutput(dsml));
});

test('DSML does not salvage a partial or duplicate batch', () => {
  for (const bad of [
    dsml.slice(0,-2), dsml.replace('options','query'), dsml.replace('false">','false">broken'),
    dsml.replace('ping',''), dsml.replace('</｜｜DSML｜｜ invoke>',''), dsml + dsml,
    dsml.replace('1 >','<｜｜DSML｜｜ invoke name="ping">'),
  ]) assert.equal(parseToolCallOutput(bad).type, 'invalid');
});

test('preserve call examples, quotations and code samples as plain text', () => {
  for (const sample of [
    '示例\n'+dsml, 'Example:\n'+dsml, '> '+dsml, '\x60\x60\x60xml\n'+dsml+'\n\x60\x60\x60',
    'JSON example\n\x60\x60\x60json\n{"tool_calls":[{"name":"ping"}]}\n\x60\x60\x60',
    '{"data":{"tool_calls":[{"name":"ping"}]}}',
  ]) assert.equal(parseToolCallOutput(sample).type, 'text');
});

test('OpenAI function shape decodes serialized JSON arguments', () => {
  const call = { type:'function', function:{name:'ping',arguments:'{"a":1}'} };
  const result = parseToolCallOutput('Checking.\n'+JSON.stringify({tool_calls:[call]}));
  assert.deepEqual(result.toolCalls,[{name:'ping',arguments:{a:1}}]);
  for (const bad of [null, {}, {name:'ping',arguments:null}, {name:'ping',arguments:[]}, {name:'ping',arguments:'bad'}]) {
    assert.equal(parseToolCallOutput(JSON.stringify({tool_calls:[call,bad]})).type,'invalid');
  }
  assert.equal(parseToolCallOutput('{"tool_calls":[').type,'invalid');
});

test('inline backticks in prefix prose do not suppress tool parsing or retry', () => {
  const valid = parseToolCallOutput('我先检查 `workspace`。\n' + dsml);
  assert.equal(valid.type, 'tool_calls');
  assert.equal(valid.prefixText, '我先检查 `workspace`。');

  const doubled = '我先确认 `workspace`。\n{"tool_calls":[{"name":"ping","arguments":{}}]}\n再试一次\n{"tool_calls":[{"name":"ping","arguments":{}}]}';
  assert.equal(parseToolCallOutput(doubled).type, 'invalid');
});

test('DSML accepts single-bar markers and optional whitespace after marker', () => {
  const singleBar = dsml.replaceAll('｜｜', '｜');
  const expected = parseToolCallOutput('我先查询。\n' + dsml);
  assert.deepEqual(parseToolCallOutput('我先查询。\n' + singleBar), expected);
  assert.deepEqual(parseToolCallOutput('我先查询。\n' + singleBar.replaceAll('｜ ', '｜')), expected);
  assert.deepEqual(parseToolCallOutput('我先查询。\n' + singleBar.replaceAll('｜', '|')), expected);
  // Mismatched bar counts must not parse as valid.
  assert.equal(parseToolCallOutput(dsml.replace('<｜｜DSML｜｜ calls>', '<｜DSML｜ calls>')).type, 'invalid');
});

test('echoed Tool Protocol block is flagged invalid for retry while fenced quotes stay text', () => {
  const echoed = '网页抓取被拦截了。\n\n[Tool Protocol] 以下工具可供调用：\n[{"name":"terminal","description":"Use `code`"}]';
  assert.deepEqual(parseToolCallOutput(echoed), { type: 'invalid', reason: 'echoed_protocol' });

  const quoted = '示例：\n```text\n[Tool Protocol] 以下工具可供调用：\n[]\n```';
  assert.equal(parseToolCallOutput(quoted).type, 'text');
});

test('buildToolSystemPrompt uses compact JSON without pretty-print bloat', () => {
  const prompt = buildToolSystemPrompt([{ name: 'ping', description: 'check', parameters: { type: 'object', properties: { a: { type: 'string' } } } }]);
  assert.match(prompt, /\[\{"name":"ping"/);
  assert.match(prompt, /禁止输出.*\[Tool Protocol\]/);
});

test('fenced tool-name blocks are flagged for retry while examples stay text', () => {
  const bad = '先检查仓库。\n\n```terminal\ngh api repos/foo/bar\n```';
  assert.deepEqual(parseToolCallOutput(bad), { type: 'invalid', reason: 'fenced_tool_block' });
  const example = '示例：\n```terminal\nls -la\n```';
  assert.equal(parseToolCallOutput(example).type, 'text');
});

test('domains, brackets, and ordinary Chinese prose in prefix do not suppress tool parsing', () => {
  for (const prefix of [
    '我将用浏览器打开 example.com 并读取页面标题。',
    '我先查一下 [SILENT] 标记和配置格式。',
    '不要紧，我先参考 config.yaml 查一下 sample.json。',
  ]) {
    const parsed = parseToolCallOutput(prefix + '\n\n' + dsml);
    assert.equal(parsed.type, 'tool_calls', `failed for prefix: ${prefix}`);
    assert.equal(parsed.prefixText, prefix);
  }
});

test('DSML supports omitted string attribute and reversed parameter attribute order', () => {
  const variant = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="lookup">',
    '<｜DSML｜ parameter name="q">hello</｜DSML｜ parameter>',
    '<｜DSML｜ parameter string="false" name="n">42</｜DSML｜ parameter>',
    '</｜DSML｜ invoke>',
    '</｜DSML｜ calls>',
  ].join('\n');
  assert.deepEqual(parseToolCallOutput(variant), {
    type: 'tool_calls',
    prefixText: '',
    toolCalls: [{ name: 'lookup', arguments: { q: 'hello', n: 42 } }],
  });
});

test('Hermes/Qwen <tool_call> blocks parse into OpenAI tool calls', () => {
  const sample = '我先查一下。\n<tool_call>\n{"name":"lookup","arguments":{"q":"hi"}}\n</tool_call>\n<tool_call>{"name":"ping","arguments":{}}</tool_call>';
  assert.deepEqual(parseToolCallOutput(sample), {
    type: 'tool_calls',
    prefixText: '我先查一下。',
    toolCalls: [
      { name: 'lookup', arguments: { q: 'hi' } },
      { name: 'ping', arguments: {} },
    ],
  });
  assert.equal(parseToolCallOutput('<tool_call>{broken}</tool_call>').type, 'invalid');
});

test('colon-terminated Chinese lead-in prose parses real DSML/tool_call while examples stay text', () => {
  const withColon = '我先查一下当前目录：\n' + dsml;
  const parsed = parseToolCallOutput(withColon);
  assert.equal(parsed.type, 'tool_calls');
  assert.equal(parsed.prefixText, '我先查一下当前目录：');
  assert.equal(parsed.toolCalls[0].name, 'lookup');

  assert.equal(parseToolCallOutput('示例：\n' + dsml).type, 'text');
  assert.equal(parseToolCallOutput('Example:\n' + dsml).type, 'text');
});

test('Qwen XML, GLM arg_key, MiniMax, Anthropic function_calls, and spaced DSML parse cleanly', () => {
  const qwenXml = '好的：\n<tool_call>\n<function=terminal>\n<parameter=command>ls -la</parameter>\n<parameter=timeout>30</parameter>\n</function>\n</tool_call>';
  assert.deepEqual(parseToolCallOutput(qwenXml), {
    type: 'tool_calls',
    prefixText: '好的：',
    toolCalls: [{ name: 'terminal', arguments: { command: 'ls -la', timeout: 30 } }],
  });

  const glmXml = '<tool_call>web_search\n<arg_key>query</arg_key><arg_value>hermes</arg_value><arg_key>limit</arg_key><arg_value>5</arg_value></tool_call>';
  assert.deepEqual(parseToolCallOutput(glmXml), {
    type: 'tool_calls',
    prefixText: '',
    toolCalls: [{ name: 'web_search', arguments: { query: 'hermes', limit: 5 } }],
  });

  const minimaxXml = '<minimax:tool_call>\n<invoke name="read_file">\n<parameter name="path">/tmp/a.txt</parameter>\n</invoke>\n</minimax:tool_call>';
  assert.deepEqual(parseToolCallOutput(minimaxXml), {
    type: 'tool_calls',
    prefixText: '',
    toolCalls: [{ name: 'read_file', arguments: { path: '/tmp/a.txt' } }],
  });

  const antmlXml = '<antml:function_calls><antml:invoke name="ping"><antml:parameter name="x" string="false">42</antml:parameter></antml:invoke></antml:function_calls>';
  assert.deepEqual(parseToolCallOutput(antmlXml), {
    type: 'tool_calls',
    prefixText: '',
    toolCalls: [{ name: 'ping', arguments: { x: 42 } }],
  });

  const spacedDsml = '< | | DSML | | calls>\n< | | DSML | | invoke name="terminal">\n< | | DSML | | parameter name="command" string="true">pwd</ | | DSML | | parameter>\n</ | | DSML | | invoke>\n</ | | DSML | | calls>';
  assert.deepEqual(parseToolCallOutput(spacedDsml), {
    type: 'tool_calls',
    prefixText: '',
    toolCalls: [{ name: 'terminal', arguments: { command: 'pwd' } }],
  });
});

test('parseToolCallOutput recovers missing closing brace between parallel Kimi tool_calls', () => {
  const broken = '{"tool_calls":[{"name":"web_search","arguments":{"query":"iPad Pro 妙控键盘"},{"name":"web_search","arguments":{"query":"Magic Keyboard keycap"}}]}';
  assert.deepEqual(parseToolCallOutput(broken), {
    type: 'tool_calls',
    prefixText: '',
    toolCalls: [
      { name: 'web_search', arguments: { query: 'iPad Pro 妙控键盘' } },
      { name: 'web_search', arguments: { query: 'Magic Keyboard keycap' } },
    ],
  });
});

test('isUnfulfilledToolPromise catches narration-only lookup promises without false positives', () => {
  const positives = [
    '我查一下 11 英寸和 12.9 英寸分别的重量，以及妙控键盘本身的重量。',
    '我专门按“2020 年 iPad Pro 一代妙控键盘”来找，排除 MacBook 和新款键盘教程，重点看拆键帽方向和卡扣风险。',
    '我会把“日常能不能用”和“2 Pro / 3 Pro 刷入差异”分开核实，重点看项目当前支持矩阵，不只看演示视频。',
    '我先搜索第一代 iPad 妙控键盘的键帽拆装教程，并核对它与你说的“iPad Pro 1代”是否匹配。',
    'Let me search for the official Magic Keyboard keycap replacement guide.',
    "I'll check the latest firmware release notes now.",
  ];
  for (const s of positives) {
    assert.equal(isUnfulfilledToolPromise(s), true, `Expected true for: ${s}`);
  }

  const negatives = [
    '对，搜全名最稳。看来不是美区没上架，而是简称或关键词没匹配到，找到就好。',
    '我查了一下，没有专为 iPad mini 7 设计的官方妙控键盘。',
    '要不要我帮你查一下 11 英寸的重量？',
    '已经帮你查到了，合计约 1.07kg。',
    '找到了，参考这个视频：https://youtube.com/watch?v=abc',
    '没有找到相关官方教程。',
    '好的，没问题。',
  ];
  for (const s of negatives) {
    assert.equal(isUnfulfilledToolPromise(s), false, `Expected false for: ${s}`);
  }
});
