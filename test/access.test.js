const test = require('node:test');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {createApp} = require('../clean/app');
const {createSetupApp} = require('../lib/setup-app');
const {localApp} = require('../clean/local');
const {resolveConfig} = require('../lib/cli/config');
const {buildCliArgs} = require('../clean/qodercn-cli');

for (const [name, make, paths] of [
  ['legacy',createApp,['/','/v1/models','/v1/messages','/v1/chat/completions','/usage/reset-local']],
  ['setup',key=>createSetupApp(null,key),['/api/setup/config','/api/setup/save','/api/setup/close']],
  ['local',localApp,['/v1/models','/v1/chat/completions','/v1/responses']]
]) {
  test(name+' requires the key before parsing requests',async t=>{
    assert.throws(()=>make(''));
    const server=make('test').listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>server.close());
    for(const path of paths) {
      const get=['/','/v1/models','/api/setup/config'].includes(path);
      for(const authorization of ['', 'Bearer xxxx']) {
        const response=await fetch('http://127.0.0.1:'+server.address().port+path,{
          method:get?'GET':'POST',headers:{authorization,'content-type':'application/json'},
          body:get?undefined:'{'
        });
        assert.equal(response.status,401,path);
      }
    }
  });
}
test('config and both CLI modes enforce local restrictions',()=>{
  assert.equal(resolveConfig({host:'0.0.0.0'}).host,'127.0.0.1');
  for(const stream of [false,true]) {
    const args=buildCliArgs({stream,model:'auto',prompt:null});
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.equal(args[args.indexOf('--tools')+1],'');
    assert.equal(args[args.indexOf('--permission-mode')+1],'dont_ask');
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--disallowed-tools')+1],'ImageUnderstand,mcp_call,mcp_get,mcp_list');
  }
});
