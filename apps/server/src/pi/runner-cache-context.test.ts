import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {AgentRunner} from './runner.js';
import {buildModelSource} from './providerFromProfile.js';
import {seriesRuntimeToolPrompt} from '../agent/series-exact-prompts.js';

test('production Runner keeps the HTTP prefix on state updates and shares system across worker cwd',{timeout:20_000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'fate-runner-prefix-'));
 const requests:any[]=[];
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({id:`fixture-${requests.length}`,object:'chat.completion',created:1,model:'deepseek-flash',
    choices:[{index:0,message:{role:'assistant',content:'{"ok":true}'},finish_reason:'stop'}],
    usage:{prompt_tokens:100,completion_tokens:5,total_tokens:105,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:100}}));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await rm(root,{recursive:true,force:true});});
 const source=await buildModelSource({id:1,name:'fixture',model:'deepseek-flash',baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,
  apiKey:'fixture-key',format:'openai',streaming:false,thinkingType:'disabled',contextWindowK:128,maxTokens:256});
 const state={current:{count:0,items:Array.from({length:20},(_,id)=>({id,label:'inventory item',state:'open'}))},priority_hints:''};
 for(const worker of [1,2]){
  const cwd=path.join(root,`worker-${worker}`);await mkdir(cwd);
  const runner=await AgentRunner.create({...source,cwd,agentDir:path.join(root,'agent'),inMemory:true,
   systemPrompt:'Return JSON.'+seriesRuntimeToolPrompt('worker',cwd,['read'],true),toolAllowlist:['read'],customTools:[],
   contextLayout:'stable-prefix-v8',taskContext:'shared inventory assignment',assignmentContext:`worker ${worker}`,
   persistBoundaryContext:true,boundaryContext:async()=>JSON.stringify(state)});
  try{
   await runner.prompt('Check current state.');
   if(worker===1){for(let round=1;round<=10;round++){state.current.count=round;state.priority_hints=`new hint ${round}`;await runner.prompt('Check updated state.');}}
  }finally{await runner.dispose();}
 }
 assert.equal(requests.length,12);
 const [first,next]=requests,child=requests.at(-1);
 for(let i=1;i<11;i++){assert.deepEqual(requests[i].messages.slice(0,requests[i-1].messages.length),requests[i-1].messages);assert.deepEqual(requests[i].tools,first.tools);}
 assert.ok(requests.slice(2,11).some(r=>JSON.stringify(r.messages.at(-1)).includes('\\"kind\\":\\"snapshot\\"')));
 assert.deepEqual(first.messages[0],child.messages[0]);
 assert.ok(!JSON.stringify(first.messages[0]).includes(root));
 assert.deepEqual(first.tools,child.tools);assert.deepEqual(first.tools,next.tools);
 assert.deepEqual(next.messages.slice(0,first.messages.length),first.messages);
 assert.ok(JSON.stringify(next.messages).includes('\\"kind\\":\\"delta\\"'));
 const common=first.messages.findIndex((m:any)=>JSON.stringify(m).includes('shared inventory assignment'));
 const own=first.messages.findIndex((m:any)=>JSON.stringify(m).includes('worker 1'));
 assert.ok(common>=0&&own>common);
 // cwd is JSON inside message text; inspect that text, not a second JSON encoding.
 const messageTexts=first.messages.flatMap((message:any)=>typeof message.content==='string'
  ?[message.content]:(message.content??[]).map((block:any)=>block.text??''));
 assert.ok(messageTexts.some((text:string)=>text.includes(JSON.stringify(path.join(root,'worker-1')))));
 const raceStart=requests.length;let reads=0;
 const racing=await AgentRunner.create({...source,cwd:root,agentDir:path.join(root,'race-agent'),inMemory:true,
  systemPrompt:'Return JSON.',toolAllowlist:[],customTools:[],contextLayout:'stable-prefix-v8',persistBoundaryContext:true,
  boundaryContext:async()=>JSON.stringify({...state,priority_hints:`concurrent change ${++reads}`})});
 try{
  await racing.prompt('Read latest state.');await racing.prompt('Read latest state again.');
  const [a,b]=requests.slice(raceStart);
  assert.deepEqual(b.messages.slice(0,a.messages.length),a.messages,'racing request-time changes must remain in the next cached prefix');
 }finally{await racing.dispose();}

});
