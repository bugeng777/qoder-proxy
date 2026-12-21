const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {once} = require('node:events');
const {PassThrough} = require('node:stream');
const {preferences,resolveOptions,connectMenu} = require('../clean/preferences');
const {buildCliArgs} = require('../clean/qodercn-cli');
const {localApp} = require('../clean/local');

test('private pipe persists per-model settings atomically and rejects invalid changes',async t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'qorder-settings-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'prefs.json');
  const prefs = preferences(file);
  const child = {stdin:new PassThrough(),stdout:new PassThrough()};
  connectMenu(child,prefs);
  async function send(save) {
    const data=once(child.stdin,'data');
    child.stdout.write(JSON.stringify({save})+'\n');
    return JSON.parse((await data)[0]);
  }
  const old=(await send()).config;
  const next={...old,timeout:45,concurrency:3,profiles:{
    'DeepSeek-V4-Pro':{thinking:'enabled',thinkingBudget:2048,reasoningEffort:'high',override:true},
    'DeepSeek-Flash':{thinking:'disabled',images:false}
  }};
  assert.equal((await send(next)).saved,true);
  assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.deepEqual(preferences(file).config,prefs.config);
  for (const change of [{timeout:0},{concurrency:17},{defaultModel:'missing'},{profiles:{auto:{thinkingBudget:100,maxOutputTokens:50}}}]) {
    assert.ok((await send({...old,...change})).error);
  }
  assert.deepEqual(preferences(file).config,prefs.config);
  child.stdout.end();
});
test('client and proxy priority, budgets and disabled thinking',()=>{
  const p=preferences();
  const profile={thinking:'enabled',thinkingBudget:2048,reasoningEffort:'high',contextWindow:128000,maxOutputTokens:4096};
  const body={thinking:{type:'disabled'},reasoning_effort:'low',context_window:64000,max_tokens:8192};
  p.save({...p.config,profiles:{auto:profile}});
  const client=resolveOptions(p.config,'auto',body);
  assert.equal(client.contextWindow,64000);
  assert.equal(client.thinkingBudget,undefined);
  assert.equal(client.reasoningEffort,undefined);
  p.save({...p.config,profiles:{auto:{...profile,override:true}}});
  const args=buildCliArgs({model:'auto',prompt:null,...resolveOptions(p.config,'auto',body)});
  for (const [name,value] of Object.entries({'--thinking':'enabled','--thinking-budget':'2048','--reasoning-effort':'high','--context-window':'128000','--max-output-tokens':'4096'})) {
    assert.equal(args[args.indexOf(name)+1],value);
  }
  assert.equal(resolveOptions(p.config,'other',{}).thinking,undefined);
  assert.equal(resolveOptions(p.config,'other',{thinking:{type:'enabled',budget_tokens:256}}).thinkingBudget,256);
});
test('settings apply live to both endpoints, omitted model, image policy and safe stats',async t=>{
  const p=preferences();
  const sent=[];
  const run=async req=>{sent.push(req);req.onDelta?.('ok');return 'ok';};
  const server=localApp('test',{runQoderCnCli:run,runQoderCnCliStream:run},p).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const post=(body,endpoint='chat/completions')=>fetch('http://127.0.0.1:'+server.address().port+'/v1/'+endpoint,
    {method:'POST',headers:{Authorization:'Bearer test','content-type':'application/json'},body:JSON.stringify(body)});
  p.save({...p.config,defaultModel:'qoder-cn',timeout:15,profiles:{auto:{images:false},'qoder-cn':{thinking:'adaptive'}}});
  const messages=[{role:'user',content:'private marker'}];
  assert.equal((await post({messages})).status,200);
  assert.equal(sent[0].model,'qoder-cn');
  assert.equal(sent[0].timeoutMs,15000);
  assert.equal(sent[0].thinking,'adaptive');
  const res=await post({input:'private marker',model:'auto',stream:true,thinking:'disabled'},'responses');
  assert.match(await res.text(),/response.completed/);
  assert.equal(sent[1].thinking,'disabled');
  const url='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  assert.equal((await post({model:'auto',messages:[{role:'user',content:[{type:'image_url',image_url:{url}}]}]})).status,400);
  assert.equal(p.stats.success,2);
  assert.equal(p.stats.failed,1);
  assert.ok(!JSON.stringify(p.stats).includes('private marker'));
});
test('raising concurrency wakes waiting requests without restarting',async t=>{
  const p=preferences();
  p.save({...p.config,concurrency:1});
  const releases=[];
  const server=localApp('test',{runQoderCnCli:()=>new Promise(resolve=>releases.push(resolve))},p).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const requests=[1,2].map(()=>fetch('http://127.0.0.1:'+server.address().port+'/v1/chat/completions',
    {method:'POST',headers:{Authorization:'Bearer test','content-type':'application/json'},body:JSON.stringify({messages:[{role:'user',content:'ok'}]})}));
  for(let i=0;i<100 && !p.stats.waiting;i++) await new Promise(r=>setTimeout(r,10));
  assert.equal(p.stats.waiting,1);
  p.save({...p.config,concurrency:2});
  assert.equal(p.stats.active,2);
  for(let i=0;i<100 && releases.length<2;i++) await new Promise(r=>setTimeout(r,10));
  releases.forEach(resolve=>resolve('ok'));
  await Promise.all(requests);
});

test('model discovery follows live settings, requires a key and separates local observations', async t => {
  const prefs=preferences();
  const server=localApp('test',{},prefs).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const get=(suffix='',key='test')=>fetch('http://127.0.0.1:'+server.address().port+'/v1/models'+suffix,
    {headers:{authorization:'Bearer '+key}});
  assert.equal((await get('/auto','wrong')).status,401);
  assert.equal((await get('/unknown')).status,404);
  const initial=await (await get('/auto')).json();
  assert.equal(initial.observed,null);
  assert.equal(initial.context_window,null);
  assert.equal(initial.capabilities.vision,true);
  prefs.save({...prefs.config,profiles:{auto:{images:false,contextWindow:1000000,maxOutputTokens:128000,
    thinking:'enabled',thinkingBudget:4096,reasoningEffort:'high',override:true}}});
  const list=await (await get()).json();
  const model=await (await get('/AUTO')).json();
  assert.deepEqual(model,list.data.find(m=>m.id==='auto'));
  assert.equal(model.is_default,true);
  assert.equal(model.context_length,1000000);
  assert.deepEqual(model.input_modalities,['text']);
  assert.deepEqual(model.defaults,{context_window:1000000,max_output_tokens:128000,thinking:'enabled',
    thinking_budget:4096,reasoning_effort:'high',priority:'proxy'});
  const {modelInfo}=require('../clean/model-info');
  const sampled=modelInfo({id:'auto',cliVersion:'1.1.114',observation:{cli_version:'1.1.114',request_max_tokens:32000}},prefs.config);
  assert.equal(sampled.max_output_tokens,32768);
  assert.equal(sampled.expected_request_max_tokens,32768);
  assert.deepEqual(sampled.max_output_tokens_options,[16384,32768]);
  assert.equal(sampled.defaults.max_output_tokens,128000);
  assert.equal(sampled.observed.fallback_request_max_tokens,32000);
});

test('both APIs apply the same versioned output policy after client and proxy preferences',async t=>{
  const {MODELS}=require('../clean/models');
  const route={id:'sample-model',cliVersion:'1.1.114',observation:{request_max_tokens:32000}};
  MODELS.push(route);
  t.after(()=>MODELS.splice(MODELS.indexOf(route),1));
  const p=preferences();
  const set=override=>p.save({...p.config,defaultModel:route.id,profiles:{
    [route.id]:{contextWindow:1000000,maxOutputTokens:128000,override}
  }});
  set(false);
  const calls=[];
  const run=async req=>{calls.push(req.maxOutputTokens);req.onDelta?.('yes');return 'yes';};
  const server=localApp('test',{runQoderCnCli:run,runQoderCnCliStream:run},p).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  async function send(fields,responses=false,stream=false){
    const body=responses?{input:'test'}:{messages:[{role:'user',content:'test'}]};
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/v1/'+(responses?'responses':'chat/completions'),
      {method:'POST',headers:{Authorization:'Bearer test','content-type':'application/json'},
       body:JSON.stringify({...body,stream,...fields})});
    await r.text();
    return [r.status,r.headers.get('x-qoder-output-mode'),r.headers.get('x-qoder-expected-max-tokens')];
  }
  assert.deepEqual(await send({}),[200,'capped','32768']);
  assert.deepEqual(await send({max_tokens:16384},false,true),[200,'preset','16384']);
  assert.deepEqual(await send({max_completion_tokens:65536}),[200,'capped','32768']);
  assert.deepEqual(await send({max_output_tokens:128000},true,true),[200,'capped','32768']);
  assert.deepEqual(await send({max_output_tokens:4096},true),[200,'unsupported','32000']);
  assert.equal((await send({max_tokens:-1}))[0],400);
  assert.equal((await send({max_tokens:128000,thinking_budget:32768}))[0],400);
  set(true);
  assert.deepEqual(await send({max_tokens:16384}),[200,'capped','32768']);
  assert.deepEqual(calls,[32768,16384,32768,32768,4096,32768]);
  delete route.cliVersion;
  delete route.observation;
  assert.deepEqual(await send({}),[200,'unknown',null]);
  assert.equal(calls.at(-1),128000);
});

test('thinking maps booleans, budgets and effort without reviving a disabled mode',()=>{
  const {resolveRequest}=require('../clean/preferences');
  const route={id:'DeepSeek-Flash',cliVersion:'1.1.114'};
  const config=preferences().config;
  const profile=config.profiles[route.id]={contextWindow:1000000,maxOutputTokens:32768};
  const get=body=>resolveRequest(config,route,body).opts;
  for (const body of [{thinking:true},{enable_thinking:true},{thinking:'enabled'},{thinking:{type:'enabled'}}]){
    const opts=get(body);
    assert.equal(opts.thinking,'enabled');
    assert.equal(opts.thinkingBudget,4096);
    assert.equal(opts.contextWindow,1000000);
  }
  assert.equal(get({thinking:true,max_tokens:2048}).thinkingBudget,2047);
  assert.equal(get({thinking:{type:'enabled',budget_tokens:512}}).thinkingBudget,512);
  Object.assign(profile,{thinking:'enabled',thinkingBudget:2048,reasoningEffort:'high'});
  for(const body of [{thinking:false},{enable_thinking:false},{reasoning:{effort:'none'}},{thinking:{type:'disabled'}}]){
    const opts=get(body);
    assert.equal(opts.thinking,'disabled');
    assert.equal(opts.thinkingBudget,undefined);
    assert.equal(opts.reasoningEffort,undefined);
  }
  assert.equal(get({thinking:'adaptive'}).thinkingBudget,undefined);
  profile.override=true;
  assert.equal(get({thinking:false}).thinking,'enabled');
  Object.assign(profile,{thinking:'disabled',thinkingBudget:undefined,reasoningEffort:undefined});
  assert.equal(get({thinking:true,thinking_budget:2048}).thinkingBudget,undefined);
  assert.equal(get({thinking:true,thinking_budget:2048}).thinking,'disabled');
});

test('DeepSeek profile lists verified CLI windows, rejects ignored overrides and respects priority',()=>{
  const {resolveRequest}=require('../clean/preferences');
  const {modelInfo}=require('../clean/model-info');
  for(const id of ['DeepSeek-Flash','DeepSeek-V4-Pro']){
    const route={id,cliVersion:'1.1.114'};
    const config=preferences().config;
    const profile=config.profiles[id]={contextWindow:1000000};
    const get=body=>resolveRequest(config,route,body).opts;
    assert.deepEqual(modelInfo(route,config).context_window_options,[200000,1000000]);
    assert.equal(get({context_length:200000}).contextWindow,200000);
    for(const window of [128000,256000,512000]){
      assert.throws(()=>get({context_window:window}),{code:'unsupported_context_window',status:400});
    }
    profile.override=true;
    assert.equal(get({context_window:512000}).contextWindow,1000000);
    assert.equal(get({context_window:200000}).contextWindow,1000000);
  }
});

test('model revision matches both APIs, changes on save and only exposes measurement fields',async t=>{
  const prefs=preferences();
  const run=async()=> 'ok';
  const server=localApp('test',{runQoderCnCli:run},prefs).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const call=(suffix,body)=>fetch('http://127.0.0.1:'+server.address().port+'/v1/'+suffix,{
    method:body?'POST':'GET',headers:{Authorization:'Bearer test','content-type':'application/json'},body:JSON.stringify(body)});
  const detail=await call('models/auto');
  const current=await detail.json();
  assert.equal(current.model_revision,detail.headers.get('x-qoder-model-revision'));
  assert.equal((await (await call('models')).json()).data.find(m=>m.id==='auto').model_revision,current.model_revision);
  for (const [endpoint,body] of [['responses',{input:'hi'}],['chat/completions',{messages:[{role:'user',content:'hi'}]}]]) {
    const r=await call(endpoint,body);
    assert.equal(r.status,200);
    assert.equal(r.headers.get('x-qoder-model-revision'),current.model_revision);
    await r.text();
  }
  prefs.save({...prefs.config,timeout:777});
  assert.notEqual((await (await call('models/auto')).json()).model_revision,current.model_revision);
  const sample={date:'2026-12-18',request_tokens:393216,characters:123,matching_prefix_characters:10,finish_reason:'length',secret:'hidden'};
  const {modelInfo}=require('../clean/model-info');
  const info=modelInfo({id:'DeepSeek-Flash',cliVersion:'1.1.114',observation:{output_tests:{'DeepSeek-Flash':sample}}},prefs.config);
  assert.equal(info.observed.output_test.characters,123);
  assert.equal(info.max_context_tokens,1000000);
  assert.equal(info.output_policy.guaranteed_output_tokens,null);
  assert.ok(!JSON.stringify(info).includes('hidden'));
});
