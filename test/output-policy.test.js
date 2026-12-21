'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const {prepareOutputConfig}=require('../clean/output-config');
const {outputPolicy}=require('../clean/output-policy');
const {streamRecords}=require('../clean/qodercn-cli');

test('extended output is restricted to verified model keys and CLI version',{skip:process.platform!=='darwin'},()=>{
  for(const [id,key] of [['DeepSeek-Flash','dfmodel'],['DeepSeek-V4-Pro','dmodel']]){
    const route={id,cliVersion:'1.1.114'};
    for(const n of [384000,393216,128000]){
      const p=outputPolicy(route,n);
      assert.equal(p.preference,key);
      assert.equal(p.expected,n);
      assert.equal(p.mode,'model_preference');
    }
    assert.equal(outputPolicy(route,400000).value,393216);
    assert.equal(outputPolicy(route,32768).preference,undefined);
    assert.equal(outputPolicy({id},393216).preference,undefined);
    assert.equal(outputPolicy({id,cliVersion:'1.1.115'},393216).preference,key);
    assert.equal(outputPolicy({id,cliVersion:'1.2.0'},393216).preference,key);
    assert.equal(outputPolicy({id,cliVersion:'1.1.113'},393216).preference,undefined);
  }
  assert.equal(outputPolicy({id:'auto',cliVersion:'1.1.114'},393216).value,32768);
});

test('per-request configuration is private and isolated, cleanup leaves original login untouched',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'model-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'.auth'));
  const original=path.join(dir,'settings.json');
  fs.writeFileSync(original,'{}');
  const a=prepareOutputConfig(dir,'dfmodel',393216,dir);
  const b=prepareOutputConfig(dir,'dfmodel',128000,dir);
  assert.notEqual(a.flags[1],b.flags[1]);
  for(const [config,n] of [[a,393216],[b,128000]]){
    const file=path.join(config.flags[1],'settings.json');
    assert.equal(fs.statSync(file).mode & 0o777,0o600);
    assert.equal(JSON.parse(fs.readFileSync(file)).model.preferences.dfmodel.maxTokens,n);
    config.cleanup();
    assert.equal(fs.existsSync(config.flags[1]),false);
  }
  assert.ok(fs.existsSync(path.join(dir,'.auth')));
  assert.equal(fs.readFileSync(original,'utf8'),'{}');
});
test('truncated CLI answers preserve content and suppress the CLI diagnostic',()=>{
  let text='',limited=false;
  const parser=streamRecords(x=>text+=x,null,()=>limited=true);
  for(const value of ['partial','The model reached its output token limit and the response is incomplete. Please try again']){
    parser.read(JSON.stringify({type:'assistant',text:value}));
  }
  parser.read(JSON.stringify({type:'result',is_error:true,stop_reason:'max_tokens'}));
  parser.flush();
  assert.equal(limited,true);
  assert.equal(text,'partial');
});

test('384K profile stays usable with a narrower client context', {skip:process.platform!=='darwin'},()=>{
  const {resolveRequest}=require('../clean/preferences');
  for(const id of ['DeepSeek-Flash','DeepSeek-V4-Pro']){
    const route={id,cliVersion:'1.1.114'};
    const config={timeout:300,profiles:{[id]:{contextWindow:1000000,maxOutputTokens:393216}}};
    const resolve=body=>resolveRequest(config,route,body);
    assert.equal(resolve({}).opts.maxOutputTokens,393216);
    const reduced=resolve({context_window:200000});
    assert.equal(reduced.output.mode,'capped');
    assert.equal(reduced.opts.maxOutputTokens,131072);
    assert.equal(resolve({max_tokens:32768}).opts.maxOutputTokens,32768);
    assert.throws(()=>resolve({context_window:200000,max_tokens:393216}),{status:400});
    assert.equal(resolve({}).opts.maxOutputTokens,393216);
  }
});

test('partial output emits text once, hides thinking and preserves later messages',()=>{
  const parts=[];
  const parser=streamRecords(v=>parts.push(v));
  const read=r=>parser.read(JSON.stringify(r));
  const event=e=>read({type:'stream_event',event:e});
  event({type:'message_start'});
  event({type:'content_block_delta',delta:{type:'thinking_delta',thinking:'secret'}});
  for(const text of ['你','好'])event({type:'content_block_delta',delta:{type:'text_delta',text}});
  assert.deepEqual(parts,['你','好']);
  read({type:'assistant',text:'你好'});
  event({type:'message_start'});
  read({type:'assistant',text:'!'});
  assert.deepEqual(parts,['你','好','!']);
});
