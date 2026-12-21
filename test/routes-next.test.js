'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {MODELS}=require('../clean/models');
const {localApp}=require('../clean/local');
test('19 model names route through all three protocols with a simulated CLI',async t=>{
  const ids=['auto','Ultimate','Fast','Efficient','Sonus','Cantus','Qwen4-Max','Qwen3.8-Max','Qwen3.8-Flash','MiniMax-M4','Step-5','Kimi-K3.1-Pro','GLM-5.4','GLM-5.3','GLM-5.3-Flash','DeepSeek-V4-Pro','DeepSeek-Flash','MiniMax-M3.1-Flash','MiMo-V2.6-Pro'];
  MODELS.splice(0,MODELS.length,...ids.map(id=>({id,cliModel:id,cliVersion:'1.1.114'})));
  const run=async ({model})=>JSON.stringify({tool_calls:[{name:'echo',arguments:{model}}]});
  const server=localApp('demo',{runQoderCnCli:run,runQoderCnCliStream:run}).listen(0,'127.0.0.1');
  t.after(()=>server.close());await once(server,'listening');
  const messages=[{role:'user',content:'call echo'}];
  const parameters={type:'object',required:['model'],properties:{model:{type:'string'}}};
  const fn={name:'echo',parameters};
  for(const model of ids)for(const [path,body] of [
    ['chat/completions',{messages,tools:[{type:'function',function:fn}]}],
    ['responses',{input:messages,tools:[{type:'function',...fn}]}],
    ['messages',{messages,max_tokens:1024,tools:[{name:'echo',input_schema:parameters}]}]
  ]){
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/v1/'+path,{method:'POST',headers:{authorization:'Bearer demo','content-type':'application/json'},body:JSON.stringify({model,...body})});
    const j=await res.json();
    assert.equal(res.status,200,JSON.stringify(j));
    const args=j.content?.[0]?.input??JSON.parse(j.output?.[0].arguments??j.choices[0].message.tool_calls[0].function.arguments);
    assert.equal(args.model,model);
  }
});
