'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {localApp} = require('../clean/local');

async function client(t,run) {
  const server=localApp('testing',{runQoderCnCli:run,runQoderCnCliStream:run}).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  return (data,path='',key='testing')=>fetch('http://127.0.0.1:'+server.address().port+'/v1/messages'+path,{
    method:'POST',headers:{'x-api-key':key,'anthropic-version':'2023-06-01','content-type':'application/json'},
    body:typeof data==='string'?data:JSON.stringify(data)
  });
}
const messages=[{role:'user',content:'find Paris'}];
const body={messages,model:'auto',max_tokens:1024};
const tools=[{name:'find',input_schema:{type:'object',properties:{city:{type:'string'}}}}];
const output=JSON.stringify({tool_calls:[{name:'find',arguments:{city:'Paris'}}]});
async function events(r) {
  assert.equal(r.status,200);
  return (await r.text()).trim().split('\n\n').map(frame=>{
    const [event,data]=frame.split('\n');
    const obj=JSON.parse(data.slice(6));
    assert.equal(event,'event: '+obj.type);
    return obj;
  });
}
test('Anthropic tool call and result preserve IDs, system and schema', async t=>{
  let n=0;
  const post=await client(t,async req=>{
    assert.equal(req.messages[0].content,'help');
    assert.equal(req.tools[0].name,'find');
    if (++n===1) return output;
    const [call,result]=req.messages.slice(-2);
    assert.equal(call.tool_calls[0].id,result.tool_call_id);
    assert.equal(result.role,'tool');
    assert.equal(result.content,'found');
    return 'OK';
  });
  const data={...body,system:[{type:'text',text:'help'}],tools};
  const r=await (await post({...data,tool_choice:{type:'tool',name:'find'}})).json();
  assert.equal(r.stop_reason,'tool_use');
  const block=r.content[0];
  assert.deepEqual(block.input,{city:'Paris'});
  const reply=await (await post({...data,messages:[...messages,{role:'assistant',content:r.content},
    {role:'user',content:[{type:'tool_result',tool_use_id:block.id,content:'found'}]}]})).json();
  assert.equal(reply.stop_reason,'end_turn');
  assert.equal(reply.content[0].text,'OK');
  assert.equal(n,2);
});
test('Anthropic tool streaming and usage',async t=>{
  const post=await client(t,async req=>{req.onUsage({input_tokens:11,output_tokens:4});return output;});
  const stream=await events(await post({...body,tools,stream:true}));
  assert.deepEqual(stream.map(x=>x.type),['message_start','content_block_start','content_block_delta',
    'content_block_stop','message_delta','message_stop']);
  assert.equal(stream[1].content_block.type,'tool_use');
  assert.deepEqual(JSON.parse(stream[2].delta.partial_json),{city:'Paris'});
  assert.equal(stream[4].delta.stop_reason,'tool_use');
  assert.equal(stream[4].usage.output_tokens,4);
});
test('Anthropic text SSE and in-stream errors',async t=>{
  let n=0;
  const post=await client(t,async req=>{
    req.onDelta('你');
    if (++n===2) throw Error('unavailable');
    req.onDelta('好');req.onLimit();return '你好';
  });
  const data={...body,stream:true};
  const stream=await events(await post(data));
  assert.equal(stream[2].delta.text+stream[3].delta.text,'你好');
  assert.equal(stream.at(-2).delta.stop_reason,'max_tokens');
  assert.equal((await events(await post(data))).at(-1).type,'error');
});
test('Anthropic auth, count estimate and malformed input never invoke model',async t=>{
  let calls=0;
  const post=await client(t,async()=>{calls++;return 'unexpected';});
  const count=await post({messages,model:'auto',tools},'/count_tokens');
  assert.equal(count.headers.get('x-qoder-token-count'),'estimate');
  assert.ok((await count.json()).input_tokens>0);
  for(const r of [await post(body,'','bad'),await post('{'),await post({...body,model:'unknown'}),
    await post({...body,messages:[{role:'user',content:[{type:'tool_result',tool_use_id:'x'}]}]})]){
    assert.ok(r.status>=400);
    const e=await r.json();
    assert.equal(e.type,'error');assert.ok(e.error.message);
  }
  assert.equal(calls,0);
});

test('Anthropic stop_sequences truncates response cleanly', async t => {
  const post = await client(t, async () => 'alpha---beta');
  const res = await post({ ...body, stop_sequences: ['---'] });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).content[0].text, 'alpha');
});
