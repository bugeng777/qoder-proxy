'use strict';
// Opt-in live probe: sends synthetic input to Qoder and consumes quota.
const {randomBytes,randomUUID}=require('node:crypto');
const {once}=require('node:events');
const path=require('node:path');
const state=path.join(require('node:os').homedir(),'.local/state/qorder-local');
process.env.CLI_BACKEND='global';
process.env.CLI_COMMAND=path.join(require('node:os').homedir(),'.local/bin/qodercli');
delete process.env.QODERCN_MODEL;
const {localApp,refresh}=require('../clean/local');
const cli=require('../clean/qodercn-cli');
const {preferences}=require('../clean/preferences');
async function main(){
 const [model,count,context='1000000',output='32768']=process.argv.slice(2);
 const n=Number(count);
 if(!['16384','32768'].includes(output)||!['DeepSeek-Flash','DeepSeek-V4-Pro'].includes(model)||!Number.isSafeInteger(n)||n<100||n>650000||!['200000','1000000'].includes(context))
   throw Error('Usage: node scripts/probe-context.js DeepSeek-Flash|DeepSeek-V4-Pro <100..650000 groups> [1000000|200000] [32768|16384]');
 const markers=Array.from({length:5},()=>randomBytes(5).toString('hex'));
 const bytes=randomBytes(n*2);
 const instruction='Find all five CHECKPOINT codes in the data. Reply only with the five 10-character codes in order, separated by spaces.';
 let data=instruction;
 let prev=0;
 for(const [idx,pos] of [0,.25,.5,.75,1].entries()){
   const end=Math.round(pos*n);
   const chunk=[];
   for(let j=prev;j<end;j++)chunk.push(String(100+bytes.readUInt16LE(2*j)%900));
   data+=' '+chunk.join(' ')+' CHECKPOINT-'+(idx+1)+'=['+markers[idx]+'] ';
   prev=end;
 }
 data+=instruction;
 const prefs=preferences(path.join(state,'preferences.json'));
 await refresh();
 const key=randomUUID();
 let usage;
 const runner={runQoderCnCliStream:req=>cli.runQoderCnCliStream({...req,rootDir:path.join(state,'work'),onUsage:u=>{
    usage=u;req.onUsage(u);
 }})};
 const server=localApp(key,runner,prefs).listen(0,'127.0.0.1');
 await once(server,'listening');
 try{
   const start=Date.now();
   const body=JSON.stringify({model,stream:true,max_tokens:Number(output),context_window:Number(context),messages:[{role:'user',content:data}]});
   console.log(JSON.stringify({pid:process.pid,model,n,context,output,bytes:Buffer.byteLength(body),start}));
   const r=await fetch('http://127.0.0.1:'+server.address().port+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body});
   const raw=await r.text();
   if(!r.ok){
     const code=JSON.parse(raw).error?.code;
     console.log(JSON.stringify({model,n,elapsed:(Date.now()-start)/1000,status:r.status,error:code}));
     process.exitCode=1;
     return;
   }
   const events=raw.split('\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)));
   const answer=events.map(e=>e.choices?.[0]?.delta?.content??'').join('');
   const matches=markers.map(m=>answer.includes(m));
   const exact=answer.trim()===markers.join(' ');
   console.log(JSON.stringify({model,n,elapsed:(Date.now()-start)/1000,status:r.status,done:raw.includes('[DONE]'),error:events.find(e=>e.error)?.error?.code,ratio:usage?.context_usage_ratio,input:usage?.input_tokens,cached:usage?.cache_read_input_tokens,matches,exact,answer:answer.slice(0,130)}));
   if(!matches.every(Boolean)||!raw.includes('[DONE]'))process.exitCode=1;
 }finally{server.close();}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
