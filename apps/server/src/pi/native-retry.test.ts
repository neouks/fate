import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {SettingsManager,type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {isRetryableAssistantError} from '@earendil-works/pi-ai';
import {AgentRunner,type RunnerModelPolicy} from './runner.js';
import {buildModelSource} from './providerFromProfile.js';
import {nativeRetrySettings} from './retry-policy.js';

test('existing retry budgets map to PI settings and unspecified budgets use PI defaults',()=>{
 assert.deepEqual(nativeRetrySettings(),SettingsManager.inMemory().getRetrySettings());
 assert.equal(nativeRetrySettings({attempts:-1}).maxRetries,0);
 assert.equal(nativeRetrySettings({attempts:2},{attempts:4}).maxRetries,2);
 assert.equal(nativeRetrySettings({interval_ms:50}).baseDelayMs,50);
 for(const errorMessage of ['Provider stopped with: MALFORMED_RESPONSE','upstream_error: upstream SSE stream failed','Throttling error: Too many tokens'])
  assert.equal(isRetryableAssistantError({stopReason:'error',errorMessage} as any),true,errorMessage);
});

for(const scenario of ['recovers','exhausted','permanent','cancelled'] as const)test(`PI native retry ${scenario} preserves tool work`,{timeout:15_000},async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'fate-native-retry-'));
 const requests:any[]=[],responses:any[]=[];let executions=0,failovers=0;
 const abort=new AbortController();
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  requests.push(JSON.parse(Buffer.concat(chunks).toString()));
  const n=requests.length;
  res.setHeader('Content-Type','application/json');
  if(n>1&&(n===2||scenario==='exhausted')){
   res.statusCode=scenario==='permanent'?400:503;
   res.end(JSON.stringify({error:{message:scenario==='permanent'?'invalid tool parameters':'upstream_error: upstream SSE stream failed'}}));
   if(scenario==='cancelled')setTimeout(()=>abort.abort(),50);
   return;
  }
  res.end(JSON.stringify({id:`fixture-${n}`,object:'chat.completion',created:1,model:'fixture',choices:[{index:0,message:{role:'assistant',content:n===1?null:'done',
   ...(n===1?{tool_calls:[{id:'probe_call',type:'function',function:{name:'probe',arguments:'{}'}}]}:{})},finish_reason:n===1?'tool_calls':'stop'}],usage:{prompt_tokens:10,completion_tokens:1,total_tokens:11}}));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const source=await buildModelSource({id:1,name:'fixture',model:'fixture',baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiKey:'fixture',streaming:false,thinkingType:'disabled',contextWindowK:128,maxTokens:256});
 const policy:RunnerModelPolicy={onResponse:async m=>{responses.push(m);},failover:async()=>{failovers++;return false;},
  retrySettings:()=>({...nativeRetrySettings(),maxRetries:1,baseDelayMs:scenario==='cancelled'?5000:1,maxAgentDelayMs:5000})};
 const tool={name:'probe',label:'Probe',description:'Read fixture',parameters:{type:'object',properties:{}},async execute(){executions++;return {content:[{type:'text' as const,text:'already done'}]};}} as ToolDefinition;
 const runner=await AgentRunner.create({...source,modelPolicy:policy,cwd:root,agentDir:path.join(root,'agent'),sessionDir:path.join(root,'sessions'),
  systemPrompt:'Use probe once.',toolAllowlist:['probe'],customTools:[tool],maxTurns:8,signal:abort.signal});
 t.after(async()=>{await runner.dispose();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});});
 if(scenario==='exhausted'||scenario==='permanent')await assert.rejects(runner.prompt('Read.'));
 else if(scenario==='cancelled'){const result=await runner.prompt('Read.');assert.equal(result.aborted,true);}
 else await runner.prompt('Read.');
 assert.equal(executions,1,'a model retry must not repeat completed tool execution');
 assert.equal(requests.length,scenario==='permanent'||scenario==='cancelled'?2:3);
 assert.equal(failovers,scenario==='exhausted'||scenario==='permanent'?1:0,'Fate only sees settlement after native retries');
 assert.equal(responses.length,requests.length);
 if(scenario==='recovers'){
  assert.deepEqual(requests[1].messages,requests[2].messages,'PI retries the same valid prefix without a host retry message');
  assert.ok(runner.sessionEntries.some(e=>e.type==='message'&&e.message.role==='assistant'&&e.message.stopReason==='error'),'raw native transcript retains the failed attempt');
 }
});
