import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {roleContextPolicy} from '../agent/context-policy.js';
import {buildModelSource} from './providerFromProfile.js';
import {contextLimitReached,ContextLimitError} from './diagnostic.js';
import type {AssistantMessage} from '@earendil-works/pi-ai';
import {AgentRunner} from './runner.js';
import {IndependentSession} from './independent-session.js';
import {PLATFORM_ROLES} from './platform-policy.js';

for(const role of [...PLATFORM_ROLES,'custom-assistant'])for(const native of role==='pi'?[false,true]:[false])
for(const mode of ['disabled','live','unreadable'])for(const overflow of [false,true]){
  test(`${role}${native?' native':''} ${mode}: preserves restored history on ${overflow?'overflow':'threshold'}`,{timeout:10000},async t=>{
    const dir=mkdtempSync(path.join(tmpdir(),'fate-no-compaction-'));
    const requests:unknown[]=[];
    const server=createServer(async(req,res)=>{
      const chunks:Buffer[]=[];
      for await(const chunk of req)chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(overflow?400:200,{'Content-Type':'application/json'});
      res.end(JSON.stringify(overflow?{error:{message:"This model's maximum context length is 128000 tokens. Your messages resulted in 130000 tokens.",code:'context_length_exceeded'}}:
        {id:'fixture',object:'chat.completion',created:0,model:'fixture',
          choices:[{index:0,message:{role:'assistant',content:'OK'},finish_reason:'stop'}],
          usage:{prompt_tokens:120000,completion_tokens:1,total_tokens:120001}}));
    });
    t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const source=await buildModelSource({id:1,name:'fixture',model:'fixture',baseURL:`http://127.0.0.1:${address.port}/v1`,apiKey:'fixture',
      contextWindowK:128,maxTokens:8192,format:'openai',streaming:false});
    const manager=SessionManager.create(dir,dir);
    for(let i=0;i<15;i++)manager.appendMessage({role:'user',content:`Shelf ${i}: `+'book '.repeat(1000),timestamp:i});
    const contextPolicy=role==='planner'||role==='worker'?roleContextPolicy(role,128000,'8192',8192,mode==='disabled'):undefined;
    const chat=native?new IndependentSession(source,{mode:'custom',prompt:'Library fixture'},{cwd:dir}):undefined;
    let checks=0;
    if(chat)t.after(()=>chat.close());
    const runner=await AgentRunner.create({...source,cwd:dir,agentDir:dir,systemPrompt:'Library fixture',
      nativeMinimal:true,toolAllowlist:[],customTools:[],maxTurns:3,maxDurationMs:5000,
      resumeSessionPath:manager.getSessionFile(),independent:chat,contextPolicy,
      compactionSettings:{...contextPolicy?.compactionSettings,enabled:mode!=='disabled',reserveTokens:128000-8192,keepRecentTokens:2048},
      allowCompaction:async()=>{checks++;if(mode==='unreadable')throw new Error('settings store unavailable');return false;},
      platform:{role,taskID:native?0:1,conversationID:native?1:undefined,policy:{version:'domain-v1',compaction:'native'}},contextLayout:'stable-prefix-v8'});
    try{
      await assert.rejects(runner.compact(),/系统设置已取消/);
      assert.equal(requests.length,0);
      if(overflow)await assert.rejects(runner.prompt('Read the shelves'),ContextLimitError);
      else{
        await runner.prompt('Read the shelves');
        await runner.prompt('Keep the history');
      }
      assert.equal(requests.length,overflow?1:2,'must not request summaries or retry overflow');
      for(const request of requests)for(let i=0;i<15;i++)assert.ok(JSON.stringify(request).includes(`Shelf ${i}:`));
      if(mode!=='disabled')assert.ok(checks>1,'must recheck at the actual SDK compaction boundary');
      assert.equal(runner.compactionDiagnostics.requests,0);
      assert.equal(runner.sessionEntries.filter(entry=>entry.type==='compaction'||entry.type==='context_edit').length,0);
    }finally{await runner.dispose();}
  });
}

for(const scenario of ['full','partial','disable-during-request'] as const){
  test(`compaction policy on length stop: ${scenario}`,{timeout:10000},async t=>{
    const dir=mkdtempSync(path.join(tmpdir(),'fate-length-'));
    let requests=0,recoveries=0,failovers=0,wrapups=0;
    let enabled=scenario==='disable-during-request';
    const full=scenario!=='partial';
    const server=createServer(async(req,res)=>{
      for await(const _ of req){/* drain request */}
      enabled=false;
      const first=++requests===1;
      const input=first&&full?128000:1000,output=first&&full?0:10;
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:0,model:'fixture',
        choices:[{index:0,message:{role:'assistant',content:first?(full?'':'partial'):'OK'},finish_reason:first?'length':'stop'}],
        usage:{prompt_tokens:input,completion_tokens:output,total_tokens:input+output}}));
    });
    t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const source=await buildModelSource({id:1,name:'fixture',model:'fixture',baseURL:`http://127.0.0.1:${address.port}/v1`,apiKey:'fixture',
      contextWindowK:128,maxTokens:8192,format:'openai',streaming:false});
    const runner=await AgentRunner.create({...source,cwd:dir,agentDir:dir,systemPrompt:'Library fixture',
      nativeMinimal:true,toolAllowlist:[],customTools:[],maxTurns:3,maxDurationMs:5000,
      modelPolicy:{onResponse:async()=>{},prepareOutputRecovery(){recoveries++;},failover:async()=>{failovers++;return false;}},
      wrapup:()=>{wrapups++;return full?{prompt:'finish'}:undefined;},
      compactionSettings:{enabled},allowCompaction:async()=>enabled});
    try{
      if(full){
        await assert.rejects(runner.prompt('Read the shelves'),ContextLimitError);
        assert.equal(wrapups,0);
      }else assert.equal((await runner.prompt('Read the shelves')).lastAssistantText,'OK');
      assert.equal(requests,full?1:2);
      assert.equal(recoveries,full?0:1);
      assert.equal(failovers,0);
      assert.equal(runner.sessionEntries.filter(e=>e.type==='compaction'||e.type==='context_edit').length,0);
    }finally{await runner.dispose();}
  });
}

test('input limit signals exclude quota, rate limits and usable replies',()=>{
  const base={content:[],usage:{input:30000,cacheRead:80000,cacheWrite:18000,output:0}} as unknown as AssistantMessage;
  const error=(errorMessage:string)=>contextLimitReached({...base,stopReason:'error',errorMessage},128000);
  assert.equal(error('HTTP 429 request exceeds the limit of 1024 tokens per minute'),false);
  assert.equal(error('insufficient_quota: request exceeds the limit of 1024 tokens'),false);
  assert.equal(error('prompt is too long: 129000 tokens > 128000 maximum'),true);
  assert.equal(error('context_length_exceeded'),true);
  assert.equal(error('HTTP 503 service unavailable'),false);
  assert.equal(contextLimitReached({...base,stopReason:'length'},128000),true);
  assert.equal(contextLimitReached({...base,stopReason:'length'},256000),false);
  assert.equal(contextLimitReached({...base,stopReason:'length',content:[{type:'text',text:'partial'}]},128000),false);
  assert.equal(contextLimitReached({...base,stopReason:'stop'},32000),false);
});
