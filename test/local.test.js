const test = require('node:test');
const assert = require('node:assert/strict');
const { localApp } = require('../clean/local');
const { once } = require('node:events');

async function client(t, runner) {
  const server = localApp('test',runner).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  return (body, path='chat/completions',key='test') => fetch('http://127.0.0.1:'+server.address().port+'/v1/'+path,{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+key,'content-type':'application/json'},
    body: JSON.stringify(body)
  });
}
const messages = [{role:'user',content:'hello'}];
const tools = [{type:'function',function:{name:'lookup'}}];
test('authentication and model validation precede CLI execution',async t=>{
  const post = await client(t,{});
  assert.equal((await post(undefined,'models','bad')).status,401);
  assert.equal((await post({model:'nonexistent',messages})).status,400);
  assert.equal((await post({input:'hi',previous_response_id:'x'},'responses')).status,400);
});
test('tool requests return to the caller exactly once',async t=>{
  let count = 0;
  const post = await client(t,{runQoderCnCli:async()=>{
    count++;
    return JSON.stringify({tool_calls:[{name:'lookup',arguments:{city:'北京'}}]});
  }});
  const s = await (await post({messages,tools,stream:true})).text();
  assert.match(s,/"finish_reason":"tool_calls"/);
  assert.match(s,/北京/);
  assert.equal(count,1);
  assert.equal((await post({messages,tools:[{name:'other'}]})).status,502);
});
test('responses converts previous calls and outputs to messages',async t=>{
  let sent;
  const post = await client(t,{runQoderCnCli:async options=>{sent=options;return 'ok';}});
  const r = await post({input:[{type:'function_call',call_id:'x',name:'lookup',arguments:'{}'},
    {type:'function_call_output',call_id:'x',output:'hello'}]},'responses');
  assert.equal((await r.json()).output[0].content[0].text,'ok');
  assert.equal(sent.messages[0].tool_calls[0].id,sent.messages[1].tool_call_id);
});
test('parallel CLI calls are limited to two',async t=>{
  let active=0,peak=0;
  const post=await client(t,{runQoderCnCli:async()=>{
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setTimeout(resolve,35));
    active--;
    return 'ok';
  }});
  const replies=await Promise.all(Array.from({length:5},()=>post({messages})));
  assert.ok(replies.every(r=>r.ok));
  assert.equal(peak,2);
});
test('required tool retries malformed output once and fails closed',async t=>{
  let count=0;
  const post=await client(t,{runQoderCnCli:async()=>{count++;return 'no function';}});
  assert.equal((await post({messages,tools,tool_choice:'required'})).status,502);
  assert.equal(count,2);
});

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const uri = 'data:image/png;base64,' + png;
const picture = {type:'image_url',image_url:{url:uri}};
test('vision capability is limited to probed model IDs',async t=>{
  const {acceptsImages} = require('../clean/images');
  for(const id of ['DeepSeek-Flash','DeepSeek-V4-Pro','auto']) assert.equal(acceptsImages(id),true);
  const post=await client(t,{});
  const models=(await (await post(undefined,'models')).json()).data;
  assert.ok(models.find(m=>m.id==='auto').capabilities.vision);
  assert.equal((await post({model:'qoder-cn',messages:[{role:'user',content:[picture]}]})).status,400);
});
test('image messages keep their order and data is separate from text',async t=>{
  let sent;
  const post=await client(t,{runQoderCnCliStream:async opts=>{sent=opts;opts.onDelta('ok');return 'ok';}});
  const content=[picture,{type:'text',text:'compare'},picture];
  const reply=await post({model:'auto',messages:[{role:'user',content}],stream:true});
  assert.match(await reply.text(),/"content":"ok"/);
  const {imageInput}=require('../clean/images');
  const {buildPrompt}=require('../clean/qodercn-cli');
  const prompt=buildPrompt(sent.messages);
  assert.ok(!prompt.includes(png));
  assert.match(prompt,/image 1.*compare.*image 2/);
  const blocks=JSON.parse(imageInput(prompt,sent.images)).message.content;
  assert.deepEqual(blocks.map(b=>b.type),['image','image','text']);
  assert.equal(blocks[0].source.data,png);
});
test('non-streaming Responses image and buffered tool answer',async t=>{
  let sent;
  const post=await client(t,{runQoderCnCliStream:async opts=>{sent=opts;return '{"tool_calls":[{"name":"lookup","arguments":{}}]}';}});
  const res=await post({input:[{role:'user',content:[{type:'input_image',image_url:uri}]}],tools},'responses');
  assert.equal((await res.json()).output[0].name,'lookup');
  assert.equal(sent.images[0].source.media_type,'image/png');
});
test('reject network URLs, files, malformed images, mismatched types and excessive counts',async t=>{
  const post=await client(t,{});
  for(const url of ['http://127.0.0.1/test','file:///test','data:image/png;base64,abc',uri.replace('png','jpeg')]){
    assert.equal((await post({model:'auto',messages:[{role:'user',content:[{type:'image_url',image_url:{url}}]}]})).status,400);
  }
  assert.equal((await post({model:'auto',messages:[{role:'user',content:Array(5).fill(picture)}]})).status,413);
});

test('upstream size errors before content keep HTTP 413 on both APIs',async t=>{
  const {AppError}=require('../clean/errors');
  const fail=async()=>{throw new AppError(413,'upstream_request_too_large','too large');};
  const post=await client(t,{runQoderCnCli:fail,runQoderCnCliStream:fail});
  for(const stream of [false,true])for(const [endpoint,body] of [['responses',{input:'test'}],['chat/completions',{messages}],['chat/completions',{messages,tools}]]){
    const r=await post({...body,stream},endpoint);
    assert.equal(r.status,413);
    assert.match(r.headers.get('content-type'),/application\/json/);
    assert.equal((await r.json()).error.code,'upstream_request_too_large');
  }
});
test('errors after content still use SSE and do not finish successfully',async t=>{
  const {AppError}=require('../clean/errors');
  const post=await client(t,{runQoderCnCliStream:async req=>{
    req.onDelta('first'); throw new AppError(502,'cli_error','failed');
  }});
  for (const [endpoint,body] of [['responses',{input:'test'}],['chat/completions',{messages}]]){
    const r=await post({...body,stream:true},endpoint);
    assert.equal(r.status,200);
    const text=await r.text();
    assert.match(text,/first/);
    assert.match(text,/cli_error/);
    assert.doesNotMatch(text,/\[DONE\]|response.completed/);
  }
});

test('CC Switch thinking conversion is limited to Claude Code and honors explicit switches',async t=>{
  const sent=[];
  const server=localApp('test',{runQoderCnCli:async o=>{sent.push(o);return 'ok';}}).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  async function call(fields={},ua='claude-cli/2.1.311 (external, sdk-cli)',session=true){
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/v1/chat/completions',{
      method:'POST',headers:{authorization:'Bearer test','Content-Type':'application/json','User-Agent':ua,
      ...(session?{'x-claude-code-session-id':'sample'}:{})},body:JSON.stringify({messages,...fields})});
    assert.equal(r.status,200);
    await r.text();
    return sent.pop();
  }
  const enabled=await call({reasoning_effort:'high'});
  assert.equal(enabled.thinking,'enabled');
  assert.equal(enabled.thinkingBudget,4096);
  assert.equal(enabled.reasoningEffort,'high');
  assert.equal((await call()).thinking,'disabled');
  assert.equal((await call({reasoning_effort:'xhigh'})).reasoningEffort,'max');
  assert.equal((await call({thinking:false,reasoning_effort:'high'})).thinking,'disabled');
  assert.equal((await call({thinking:true})).thinking,'enabled');
  assert.equal((await call({},'other')).thinking,undefined);
  assert.equal((await call({},undefined,false)).thinking,undefined);
});

test('both API formats report truncated responses and retain partial text',async t=>{
  const run=async o=>{o.onDelta('partial');o.onLimit();return 'partial';};
  const post=await client(t,{runQoderCnCliStream:run});
  const chat=await (await post({messages,stream:true})).text();
  assert.match(chat,/partial/);
  assert.match(chat,/"finish_reason":"length"/);
  const response=await (await post({input:'test',stream:true},'responses')).text();
  assert.match(response,/response.incomplete/);
  assert.match(response,/"reason":"max_output_tokens"/);
  assert.doesNotMatch(response,/response.completed/);
});

test('automatic DSML becomes an indexed OpenAI call and invalid parameters retry once',async t=>{
  const schema={$schema:'https://json-schema.org/draft/2020-12/schema',type:'object',
    properties:{count:{type:'integer',minimum:1}},required:['count'],additionalProperties:false};
  let calls=0;
  const post=await client(t,{runQoderCnCli:async()=> {
    const count=++calls===1?0:2;
    return '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="lookup"><｜｜DSML｜｜ parameter name="count" string="false">'+count+'</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>';
  }});
  const r=await post({messages,tools:[{type:'function',function:{name:'lookup',parameters:schema}}],stream:true});
  const frames=(await r.text()).split('\n\n').filter(x=>x.startsWith('data: {')).map(x=>JSON.parse(x.slice(6)));
  assert.equal(calls,2);
  assert.equal(frames[1].choices[0].delta.tool_calls[0].index,0);
  assert.equal(frames[1].choices[0].delta.tool_calls[0].function.arguments,'{"count":2}');
  assert.equal(frames.at(-1).choices[0].finish_reason,'tool_calls');
});
test('malformed tool syntax cannot turn into text or partial execution',async t=>{
  let calls=0;
  const post=await client(t,{runQoderCnCli:async()=>{calls++;return '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="lookup">';}});
  const r=await post({messages,tools});
  assert.equal(r.status,502);assert.equal(calls,2);
  assert.equal((await r.json()).error.code,'invalid_tool_output');
});
test('invalid schema fails before consuming a model request',async t=>{
  const post=await client(t,{});
  const r=await post({messages,tools:[{name:'lookup',parameters:{type:'missing'}}]});
  assert.equal(r.status,400);
});

test('echoed Tool Protocol retries once and allows plain text or tool calls', async t => {
  let calls = 0;
  const post = await client(t, {
    runQoderCnCli: async () => ++calls === 1
      ? '先说明一下。\n\n[Tool Protocol] 以下工具可供调用：\n[{"name":"lookup"}]'
      : '好的，已完成。',
  });
  const r = await post({ messages, tools });
  assert.equal(r.status, 200);
  assert.equal(calls, 2);
  assert.equal((await r.json()).choices[0].message.content, '好的，已完成。');
});

test('tool_choice=none suppresses leaked DSML by retrying for plain text', async t => {
  let calls = 0;
  const post = await client(t, {
    runQoderCnCli: async () => ++calls === 1
      ? '<｜DSML｜ calls><｜DSML｜ invoke name="Bash"><｜DSML｜ parameter name="command" string="true">ls</｜DSML｜ parameter></｜DSML｜ invoke></｜DSML｜ calls>'
      : '当前无法调用工具。',
  });
  const r = await post({ messages, tools, tool_choice: 'none' });
  assert.equal(r.status, 200);
  assert.equal(calls, 2);
  const body = await r.json();
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.equal(body.choices[0].message.content, '当前无法调用工具。');
});

test('model cache persists and restores MODELS across restarts', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { MODELS } = require('../clean/models');
  const { loadModelCache, saveModelCache } = require('../clean/local');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qorder-cache-'));
  const saved = [...MODELS];
  t.after(() => { MODELS.splice(0, MODELS.length, ...saved); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'models-cache.json');
  const sample = [{ id: 'auto', cliModel: 'auto', cliVersion: '1.1.114' }, { id: 'DeepSeek-Flash', cliModel: 'DeepSeek-Flash', cliVersion: '1.1.114' }];
  saveModelCache(file, sample);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  MODELS.splice(0, MODELS.length);
  assert.equal(loadModelCache(file), true);
  assert.deepEqual(MODELS, sample);
});

test('response_format supports json_object and json_schema with retry and fail-closed validation', async t => {
  let calls = 0;
  const post = await client(t, {
    runQoderCnCli: async () => ++calls === 1 ? 'not json yet' : '```json\n{"ok":true,"count":3}\n```',
  });
  const schema = { type: 'object', properties: { ok: { type: 'boolean' }, count: { type: 'integer' } }, required: ['ok', 'count'], additionalProperties: false };
  const r = await post({
    messages,
    response_format: { type: 'json_schema', json_schema: { name: 'check', schema } },
  });
  assert.equal(r.status, 200);
  assert.equal(calls, 2);
  assert.deepEqual(JSON.parse((await r.json()).choices[0].message.content), { ok: true, count: 3 });

  const badSchema = await post({ messages, response_format: { type: 'json_schema', json_schema: { name: 'bad', schema: { type: 'bogus' } } } });
  assert.equal(badSchema.status, 400);

  const postFail = await client(t, { runQoderCnCli: async () => 'still not json' });
  const rFail = await postFail({ messages, response_format: { type: 'json_object' } });
  assert.equal(rFail.status, 502);
  assert.equal((await rFail.json()).error.code, 'invalid_structured_output');
});

test('MCP dotted/colon tool names, stop sequences, image whitespace, and ratio usage work cleanly', async t => {
  const post = await client(t, {
    runQoderCnCli: async req => {
      req.onUsage({ input_tokens: 0, output_tokens: 0, context_usage_ratio: 0.002 });
      if (req.tools?.length) return JSON.stringify({ tool_calls: [{ name: 'github:list.issues', arguments: {} }] });
      return 'Hello STOP ignored tail';
    },
    runQoderCnCliStream: async req => {
      req.onUsage({ input_tokens: 0, output_tokens: 0, context_usage_ratio: 0.002 });
      return 'image ok';
    },
  });

  const mcpRes = await post({ messages, tools: [{ type: 'function', function: { name: 'github:list.issues', parameters: { type: 'object' } } }] });
  assert.equal(mcpRes.status, 200);
  assert.equal((await mcpRes.json()).choices[0].message.tool_calls[0].function.name, 'github:list.issues');

  const stopRes = await post({ messages, stop: ['STOP'] });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.headers.get('x-qoder-usage-source'), 'ratio_estimate');
  const stopJson = await stopRes.json();
  assert.equal(stopJson.choices[0].message.content, 'Hello ');
  assert.equal(stopJson.usage.prompt_tokens, 400);
  assert.ok(stopJson.usage.completion_tokens >= 1);

  const wrappedPng = 'data:image/png;base64,' + png.slice(0, 20) + '\n  ' + png.slice(20);
  const imgRes = await post({ model: 'auto', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: wrappedPng } }] }] });
  assert.equal(imgRes.status, 200);
});

test('narration-only tool promise triggers automatic soft retry and returns tool_calls', async t => {
  let calls = 0;
  const post = await client(t, {
    runQoderCnCli: async req => {
      calls++;
      if (calls === 1) return '我查一下 11 英寸和 12.9 英寸分别的重量，以及妙控键盘本身的重量。';
      assert.ok(req.messages.some(m => m.role === 'assistant' && m.content.includes('我查一下')));
      return JSON.stringify({ tool_calls: [{ name: 'web_search', arguments: { query: 'iPad Pro 2020 Magic Keyboard weight' } }] });
    },
  });

  const res = await post({
    messages: [{ role: 'user', content: 'iPad Pro 2020 加妙控键盘多重' }],
    tools: [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } }],
  });
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, 'tool_calls');
  assert.equal(body.choices[0].message.tool_calls[0].function.name, 'web_search');
});
