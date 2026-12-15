import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {SessionManager,type AgentSession} from '@earendil-works/pi-coding-agent';
import {roleContextPolicy} from '../agent/context-policy.js';
import type {Database} from '../db/index.js';
import {makeModelResolver} from './modelResolver.js';
import {configureUsageOutbox,closeUsageOutbox} from './usage-meter.js';
import {AgentRunner,type AgentRunnerOptions} from './runner.js';

const profile={id:1,name:'fixture',model:'fixture',baseURL:'http://127.0.0.1:1/v1',apiKey:'fixture',
  contextWindowK:128,maxTokens:0,detectedMaxTokens:65536,format:'openai',streaming:false};
const options={systemPrompt:'Fixture',toolAllowlist:[],customTools:[],maxTurns:10,maxDurationMs:7000,
  platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native'}},contextLayout:'stable-prefix-v8'} satisfies Partial<AgentRunnerOptions>;

test('real PI settings track live windows without losing the requested threshold',async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'fate-window-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let active=1;
  const db={
    query:async(sql:string)=>({rows:sql.includes('FROM tasks')?[{
      active_llm_profile_id:active,llm_chain_revision:active,chain:[{profile_id:active,status:'ready'}],
    }]:[]}),
    platform:()=>({getSetting:async()=>null,profileByID:async(id:number)=>({
      ...profile,id,contextWindowK:id===1?128:id===2?64:256,
    })}),
  } as unknown as Database;
  for(const requested of [0,90000]){
    active=1;
    const source=await makeModelResolver(db)(41,'worker');
    const contextPolicy=roleContextPolicy('worker',source.model.contextWindow,String(requested));
    assert.equal(contextPolicy.mode,'working_set');
    const runner=await AgentRunner.create({...options,...source,cwd:dir,agentDir:dir,inMemory:true,
      contextPolicy,compactionSettings:contextPolicy.compactionSettings});
    try{
      const {session}=runner as unknown as {session:AgentSession};
      for(const id of [1,2,3]){
        active=id;
        const {model}=await source.modelRuntime.resolveModel(source.model,[],{reason:'continuation',thinkingLevel:'off'});
        const settings=session.settingsManager.getCompactionSettings(source.model);
        const threshold=Math.min(requested||Infinity,model.contextWindow-16384);
        assert.equal(model.contextWindow-settings.reserveTokens,threshold);
        assert.equal(runner.contextPolicy?.thresholdTokens,threshold);
      }
    }finally{await runner.dispose();}
  }
});

for(const mode of ['disk','archive','length','success','manual','retry','budget','cancel','automatic-length','split','overflow','last-request','legacy','automatic-timeout','planner'] as const){
  test('PI native compaction through the runner — '+mode,{timeout:15000},async t=>{
    const dir=mkdtempSync(path.join(tmpdir(),'fate-checkpoint-'));
    const limits:number[]=[],purposes:string[]=[],sizes:string[]=[],bodies:string[]=[];
    const controller=new AbortController();
    const server=createServer(async(req,res)=>{
      const chunks:Buffer[]=[];
      for await(const chunk of req)chunks.push(chunk);
      const payload=JSON.parse(Buffer.concat(chunks).toString());
      limits.push(payload.max_completion_tokens??payload.max_tokens);
      bodies.push(JSON.stringify(payload.messages));
      if(mode==='cancel'){controller.abort();return;}
      if(mode==='automatic-timeout'&&purposes.at(-1)==='compaction'){
        res.writeHead(408,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:{message:'Request timed out'}}));
        return;
      }
      if(mode==='overflow'&&limits.length===1){
        res.writeHead(400,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:{message:'This model\'s maximum context length is 128000 tokens. Your messages resulted in 130000 tokens.',code:'context_length_exceeded'}}));
        return;
      }
      if((mode==='retry'||mode==='budget')&&limits.length===1){
        res.writeHead(503,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:{message:'Service unavailable'}}));
        return;
      }
      const finish=mode.endsWith('length')&&purposes.at(-1)==='compaction'?'length':'stop';
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:0,model:'fixture',
        choices:[{index:0,message:{role:'assistant',content:'ok'},finish_reason:finish}],
        usage:{prompt_tokens:15,completion_tokens:1,total_tokens:16}}));
    });
    t.after(()=>{
      server.closeAllConnections();
      server.close();
      rmSync(dir,{recursive:true,force:true});
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const selected={...profile,baseURL:'http://127.0.0.1:'+address.port+'/v1',retry:{connect:{attempts:1,interval_ms:5}}};
    const ids=new Map<string,number>();
    const db={
      transaction:async(fn:(tx:Database)=>Promise<unknown>)=>fn(db),
      query:async(sql:string,args:string[]=[])=>{
        if(sql.includes('FROM tasks'))return {rows:[{active_llm_profile_id:1,llm_chain_revision:1,chain:[{profile_id:1,status:'ready'}]}]};
        if(sql.includes('FROM activity_outbox_identity'))return {rows:[{identity:'aaaabbbb-0000-4000-9000-123456789abc'}]};
        if(sql.includes('INSERT INTO llm_request_attempts')){
          purposes.push(args[6]!);
          ids.set(args[0]!,ids.size+1);
          return {rows:[{id:ids.size,record_bodies:false}]};
        }
        if(sql.includes('SELECT audit_id FROM llm_usage_ledger'))return {rows:[{audit_id:ids.get(args[0]!)}]};
        return {rows:[]};
      },
      platform:()=>({getSetting:async()=>null,profileByID:async()=>selected}),
    } as unknown as Database;
    configureUsageOutbox(db,dir);
    const role=mode==='planner'?'planner':'worker';
    const source=await makeModelResolver(db)(1,role);
    const manager=SessionManager.create(dir,dir);
    if(mode==='legacy'){
      manager.appendMessage({role:'user',content:'Old request',timestamp:0});
      const keep=manager.appendMessage({role:'user',content:'Keep this',timestamp:1});
      manager.appendCompaction('previous fixture summary',keep,80000,{policy:'native'},true);
    }
    for(let i=0;i<10;i++)manager.appendMessage({role:'user',content:'sample '.repeat(5000),timestamp:1+i});
    const used=mode==='overflow'?70000:114000;
    manager.appendMessage({role:'assistant',timestamp:Date.now()-1000,content:[{type:'text',text:mode==='split'?'x'.repeat(85000):'previous reply'}],
      provider:'fate-p1',api:'openai-completions',model:profile.model,stopReason:'stop',
      usage:{input:used,output:6,cacheRead:0,cacheWrite:0,totalTokens:used+6,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
    const contextPolicy=roleContextPolicy(role,128000);
    assert.equal(contextPolicy.mode,'working_set');
    const runner=await AgentRunner.create({...options,...source,platform:{...options.platform,role},cwd:dir,agentDir:dir,resumeSessionPath:manager.getSessionFile(),
      contextPolicy,compactionSettings:contextPolicy.compactionSettings,
      signal:controller.signal,maxTurns:mode==='budget'||mode==='last-request'?1:10,
      onRequestSize:(_size,purpose)=>{sizes.push(purpose??'conversation');},
      onSessionCompacted:mode==='archive'?async()=>{throw new Error('fixture archive');}:undefined});
    try{
      if(mode==='disk')t.mock.method(SessionManager.prototype,'appendCompaction',()=>{throw new Error('fixture ENOSPC');});
      const entries=()=>SessionManager.open(manager.getSessionFile()!).getBranch().filter(entry=>entry.type==='compaction');
      if(mode==='cancel'){
        await assert.rejects(runner.compact(),/cancel|abort/i);
        assert.equal(runner.compactionDiagnostics.cancelled,1);
        assert.equal(runner.compactionDiagnostics.failed,0);
        assert.equal(entries().length,0);
      }else if(mode==='automatic-length'||mode==='automatic-timeout'){
        await runner.prompt('fixture');
        assert.equal(purposes.at(-1),'conversation');
        assert.ok(purposes.length>1&&purposes.slice(0,-1).every(p=>p==='compaction'));
        assert.ok(runner.compactionDiagnostics.failed>0);
        assert.equal(entries().length,0);
      }else if(mode==='last-request'){
        const result=await runner.prompt('fixture');
        assert.equal(result.stopReason,'budget');
        assert.equal(result.budgetReason,'turn_limit');
        assert.equal(runner.compactionDiagnostics.failed,0);
        assert.equal(runner.compactionDiagnostics.completed,1);
        assert.equal(limits.length,1);
      }else if(mode==='disk'||mode==='archive'||mode==='length'||mode==='budget'){
        const expected={disk:/检查点写入.*ENOSPC/,archive:/归档失败.*archive/,length:/摘要达到输出上限/,budget:/请求预算已用尽/};
        await assert.rejects(mode==='budget'||mode==='length'?runner.compact():runner.prompt('fixture'),expected[mode]);
        assert.equal(runner.compactionDiagnostics.failed,1);
        assert.equal(runner.compactionDiagnostics.completed,0);
        assert.equal(entries().length,mode==='archive'?1:0);
        assert.deepEqual(purposes,['compaction']);
      }else{
        if(mode==='manual')await runner.compact();
        else await runner.prompt('fixture');
        assert.equal(runner.compactionDiagnostics.failed,0);
        assert.equal(runner.compactionDiagnostics.completed,1);
        assert.equal(entries().length,mode==='legacy'?2:1);
        const entry=entries().at(-1)!;
        assert.ok(!entry.fromHook);
        if(mode==='split')assert.match(entry.summary,/^ok[\s\S]+ok$/);
        else assert.equal(entry.summary,'ok');
        assert.deepEqual(entry.details,{readFiles:[],modifiedFiles:[]});
        const firstSummary=bodies[purposes.indexOf('compaction')]!;
        if(mode==='legacy'){
          assert.ok(entries()[0]!.fromHook);
          assert.match(firstSummary,/previous fixture summary/);
        }else assert.match(firstSummary,/structured context checkpoint summary/);
        assert.deepEqual(purposes,mode==='manual'?['compaction']:mode==='overflow'?
          ['conversation','compaction','conversation']:mode==='retry'||mode==='split'?
          ['compaction','compaction','conversation']:['compaction','conversation']);
      }
      assert.deepEqual(sizes,purposes);
      assert.equal(runner.compactionDiagnostics.requests,purposes.filter(p=>p==='compaction').length);
      assert.equal(limits.length,purposes.length);
      assert.ok(limits.every(limit=>limit===8192));
    }finally{await runner.abort();await runner.dispose();await closeUsageOutbox(db);}
  });
}
