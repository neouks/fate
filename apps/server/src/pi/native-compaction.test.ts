import assert from 'node:assert/strict';
import test from 'node:test';
import {nativeCompactionExtension,type CompactionHealth} from './native-compaction.js';
import {summaryTooLarge} from './compaction-summary.js';

const answer=(text='当前目标：继续 fixture。证据 node:42 待重读；上次请求超时，执行结果未知，不得重放。',stopReason='stop',output=100):any=>({role:'assistant',content:[{type:'text',text}],stopReason,
 api:'openai-completions',provider:'fixture',model:'fixture',timestamp:0,usage:{input:100,output,cacheRead:0,cacheWrite:0,totalTokens:100+output,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
const message=(content:string):any=>({role:'user',content,timestamp:0});
function harness(responses:any[],overrides:Record<string,unknown>={},remaining=Infinity){
 const handlers:Record<string,any>={},requests:any[]=[],saved:any[]=[],health:CompactionHealth={requests:0,completed:0,failed:0};let aborted=false;
 const model:any={id:'fixture',provider:'fixture',contextWindow:128000,maxTokens:32768};
 const opts:any={model,contextLayout:'stable-prefix-v8',summaryTargetTokens:4096,modelRuntime:{completeSimple:async(_m:any,context:any,options:any)=>{
  requests.push({context,options});const result=responses.shift();if(result instanceof Error)throw result;return result??answer();
 }},...overrides};
 nativeCompactionExtension(opts,health,()=>remaining-health.requests)({on:(name:string,fn:any)=>handlers[name]=fn,appendEntry:(...args:any[])=>saved.push(args)} as any);
 const event:any={reason:'manual',signal:new AbortController().signal,branchEntries:[],preparation:{firstKeptEntryId:'keep-tool-pair',tokensBefore:80000,
  messagesToSummarize:[message('工具已超时；node:42 是尚未读取的原始证据。')],turnPrefixMessages:[],isSplitTurn:false,
  previousSummary:'旧进展；'.repeat(9000),fileOps:{read:new Set(['evidence.txt']),written:new Set(['checkpoint.txt']),edited:new Set()}}};
 return {requests,saved,health,event,run:()=>handlers.session_before_compact(event,{model,abort:()=>aborted=true}),aborted:()=>aborted};
}

test('length and oversized complete summaries are regenerated from original sources in the same compaction',async()=>{
 const h=harness([answer('truncated', 'length',8192),answer('oversized','stop',7000),answer()]);
 const before=JSON.stringify(h.event);const r=await h.run();
 assert.ok(r.compaction);assert.equal(h.health.requests,3);assert.equal(h.health.failed,0);assert.equal(h.aborted(),false);
 assert.equal(r.compaction.firstKeptEntryId,'keep-tool-pair');assert.ok(r.compaction.summary.includes('node:42'));
 assert.deepEqual(r.compaction.details.readFiles,['evidence.txt']);assert.deepEqual(r.compaction.details.modifiedFiles,['checkpoint.txt']);
 assert.equal(JSON.stringify(h.event),before,'source preparation must remain unchanged');
 for(const request of h.requests){assert.ok(!JSON.stringify(request.context).includes('PRESERVE all existing information'));assert.ok(!JSON.stringify(request.context).includes('truncated'));}
 assert.deepEqual(h.requests[0].context.messages[0],h.requests[2].context.messages[0],'retry retains original sources');
});

test('persistent oversized output never commits a damaged checkpoint; safe threshold defers',async()=>{
 for(const reason of ['threshold','overflow','manual']){
  const h=harness(Array.from({length:3},()=>answer('large','stop',9000)));
  h.event.reason=reason;h.event.preparation.tokensBefore=50000;
  const r=await h.run();assert.equal(r.cancel,true);assert.equal(r.compaction,undefined);
  assert.equal(h.health.requests,3);
  assert.equal(h.aborted(),reason!=='threshold');assert.equal(h.health.failed,reason==='threshold'?0:1);
 }
});

test('split summaries have one shared prose budget and do not carry an oversized old summary forward',async()=>{
 for(const history of [[],[message('earlier history')]]){
  const h=harness([answer(),answer()]);h.event.reason='overflow';
  Object.assign(h.event.preparation,{isSplitTurn:true,messagesToSummarize:history,turnPrefixMessages:[message('turn prefix')]});
  const r=await h.run();assert.ok(r.compaction);assert.ok(r.compaction.summary.length<3000);
  assert.equal(h.requests.length,history.length?2:1);
  assert.match(h.requests[0].context.messages[0].content,/旧进展/);
  assert.ok(h.requests.every(r=>r.context.systemPrompt.includes(history.length?'上限 2048':'上限 4096')));
 }
});

test('cancellation and request budget exhaustion stop retries and preserve original history',async()=>{
 const controller=new AbortController();controller.abort();
 const cancelled=harness([],{signal:controller.signal});assert.equal((await cancelled.run()).cancel,true);assert.equal(cancelled.requests.length,0);assert.equal(cancelled.health.cancelled,1);
 const limited=harness([answer('truncated','length',8192)],{},1);
 assert.equal((await limited.run()).cancel,true);assert.equal(limited.requests.length,1);assert.equal(limited.health.failed,1);
});

test('summary transport retries use PI classification and count each physical attempt',async()=>{
 const failed={...answer('', 'error'),errorMessage:'upstream_error: upstream SSE stream failed'};
 const seen:any[]=[];
 const policy={retrySettings:()=>({enabled:true,maxRetries:1,baseDelayMs:1,maxAgentDelayMs:1}),
   onResponse:async(m:any)=>{seen.push(m);},failover:async()=>{throw new Error('native retry should recover before failover');}};
 const h=harness([failed,answer()],{modelPolicy:policy});
 assert.ok((await h.run()).compaction);
 assert.equal(h.health.requests,2);assert.equal(seen.length,2);
 assert.deepEqual(h.requests[0].context,h.requests[1].context);
 const limited=harness([failed,answer()],{modelPolicy:policy},1);
 assert.equal((await limited.run()).cancel,true);
 assert.equal(limited.health.requests,1,'retry cannot escape the task request budget');
});

test('visible output stays bounded without counting hidden reasoning as summary prose',()=>{
 const response=answer('small','stop',10000);response.content.unshift({type:'thinking',thinking:'hidden reasoning'});
 assert.equal(summaryTooLarge(response,4096),false);
 assert.equal(summaryTooLarge(answer('x'.repeat(13000),'stop',100),4096),true);
});

test('real PI Runner continues the same session after an output-limit retry',{timeout:20_000},async t=>{
 const {createServer}=await import('node:http');const {mkdtemp,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {buildModelSource}=await import('./providerFromProfile.js');const {AgentRunner}=await import('./runner.js');
 const root=await mkdtemp(join(tmpdir(),'fate-compact-'));
 const requests:any[]=[];let summaries=0;
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
  const summary=JSON.stringify(body.messages).includes('会话检查点整理器');if(summary)summaries++;
  const truncated=summary&&summaries===1;
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:1,model:'deepseek-flash',
   choices:[{index:0,message:{role:'assistant',content:truncated?'TRUNCATED_CHECKPOINT':summary?'Goal: finish fixture. Evidence node:42 must be read. Unknown execution result: do not repeat.':'OK'},finish_reason:truncated?'length':'stop'}],
   usage:{prompt_tokens:100,completion_tokens:truncated?8192:50,total_tokens:truncated?8292:150}}));
 });await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});});
 const source=await buildModelSource({id:1,name:'fixture',model:'deepseek-flash',baseURL:`http://127.0.0.1:${(server.address() as any).port}/v1`,apiKey:'fixture',format:'openai',streaming:false,thinkingType:'disabled',contextWindowK:128,maxTokens:0});
 const runner=await AgentRunner.create({...source,cwd:root,agentDir:join(root,'agent'),inMemory:true,systemPrompt:'Return OK.',customTools:[],toolAllowlist:[],contextLayout:'stable-prefix-v8',
  platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native'}},summaryTargetTokens:4096,compactionSettings:{keepRecentTokens:100}});
 try{
  await runner.prompt('Read fixture evidence node:42 later. '+'Old fixture progress. '.repeat(500));
  await runner.prompt('Keep working on the fixture; node:42 remains unread. '+'Recent progress. '.repeat(200));
  const id=runner.sessionId;await runner.compact();await runner.prompt('Continue the same fixture, without executing tools.');
  assert.equal(runner.sessionId,id);assert.equal(runner.compactionDiagnostics.failed,0);assert.equal(runner.compactionDiagnostics.requests,2);assert.equal(runner.compactionDiagnostics.completed,1);
  assert.equal(summaries,2);assert.ok(!JSON.stringify(requests.at(-1)).includes('TRUNCATED_CHECKPOINT'));
  assert.ok(JSON.stringify(requests.at(-1)).includes('node:42'));
 }finally{await runner.dispose();}
});
