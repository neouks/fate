import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {SessionManager,type AgentSession} from '@earendil-works/pi-coding-agent';
import {roleContextPolicy} from '../agent/context-policy.js';
import type {Database} from '../db/index.js';
import {makeModelResolver} from './modelResolver.js';
import {buildModelSource} from './providerFromProfile.js';
import {configureUsageOutbox,closeUsageOutbox} from './usage-meter.js';
import {AgentRunner,type AgentRunnerOptions} from './runner.js';
import {auditCheckpoints} from './checkpoint-sources.js';

const profile={id:1,name:'fixture',model:'fixture',baseURL:'http://127.0.0.1:1/v1',apiKey:'fixture',
  contextWindowK:128,maxTokens:0,detectedMaxTokens:65536,format:'openai',streaming:false};
const options={systemPrompt:'Fixture',toolAllowlist:[],customTools:[],maxTurns:10,maxDurationMs:7000,
  platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native'}},contextLayout:'stable-prefix-v8'} satisfies Partial<AgentRunnerOptions>;

test('Planner requests append state changes without repeating complete state every eight rounds',async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'fate-planner-state-'));
  const requests:unknown[][]=[];
  let revision=0;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req)chunks.push(chunk);
    const {messages}=JSON.parse(Buffer.concat(chunks).toString());
    requests.push(messages);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:0,model:'fixture',
      choices:[{index:0,message:{role:'assistant',content:'OK'},finish_reason:'stop'}],
      usage:{prompt_tokens:1000,completion_tokens:1,total_tokens:1001}}));
  });
  t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const source=await buildModelSource({...profile,baseURL:'http://127.0.0.1:'+address.port+'/v1',maxTokens:8192});
  const runner=await AgentRunner.create({...options,...source,cwd:dir,agentDir:dir,
    platform:{...options.platform,role:'planner'},nativeMinimal:true,persistBoundaryContext:true,maxTurns:20,
    boundaryContext:async()=>JSON.stringify({revision,goal:'Preserve library inventory',
      pending:['Verify shelf A'],references:['record:17'],entries:Array.from({length:250},(_,id)=>({id,title:'Book '+id}))})});
  try{
    for(revision=0;revision<12;revision++)await runner.prompt('Review '+revision);
    assert.equal(requests.length,12);
    for(let i=1;i<requests.length;i++)
      assert.deepEqual(requests[i]!.slice(0,requests[i-1]!.length),requests[i-1]);
    const body=JSON.stringify(requests.at(-1));
    assert.equal(body.split('Preserve library inventory').length-1,1);
    assert.ok(body.includes('Verify shelf A')&&body.includes('record:17'));
    assert.equal(runner.sessionEntries.filter(entry=>entry.type==='compaction').length,0);
  }finally{await runner.dispose();}
});

test('a large fixed prefix and a 24k threshold leave room for append-only turns after one checkpoint',async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'fate-prefix-'));
  const systemPrompt='Inert library '+'rose '.repeat(7000);
  const requests:unknown[][]=[];
  let summaries=0;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req)chunks.push(chunk);
    const {messages}=JSON.parse(Buffer.concat(chunks).toString());
    const conversation=messages[0].content===systemPrompt;
    if(conversation)requests.push(messages);
    // Feed a deterministic size back through the real PI usage parser.
    const input=Math.ceil(JSON.stringify(messages).length/4);
    const content=conversation?'OK':'Checkpoint '+(++summaries);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:0,model:'fixture',
      choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}],
      usage:{prompt_tokens:input,completion_tokens:1,total_tokens:input+1}}));
  });
  t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const source=await buildModelSource({...profile,baseURL:'http://127.0.0.1:'+address.port+'/v1',maxTokens:8192});
  const manager=SessionManager.create(dir,dir);
  for(let i=0;i<25;i++)manager.appendMessage({role:'user',content:'Shelf '+i+' '+'book '.repeat(796),timestamp:i});
  const contextPolicy=roleContextPolicy('worker',128000,'24000',8192);
  const runner=await AgentRunner.create({...source,cwd:dir,agentDir:dir,resumeSessionPath:manager.getSessionFile(),
    nativeMinimal:true,contextLayout:'stable-prefix-v8',contextPolicy,compactionSettings:contextPolicy.compactionSettings,
    systemPrompt,taskContext:'Library',assignmentContext:'Read only',customTools:[],toolAllowlist:[],maxTurns:12,maxDurationMs:10000});
  try{
    for(let i=0;i<12;i++)await runner.prompt('book #'+i+' '+'leaf '.repeat(796));
    assert.equal(summaries,1);
    assert.equal(requests.length,12);
    assert.deepEqual(requests[1]!.slice(0,3),requests[0]!.slice(0,3));
    assert.match(JSON.stringify(requests[1]),/Checkpoint 1/);
    for(let i=2;i<requests.length;i++){
      const previous=requests[i-1]!;
      assert.deepEqual(requests[i]!.slice(0,previous.length),previous);
    }
    assert.equal((await auditCheckpoints(manager.getSessionFile()!)).length,1);
  }finally{await runner.dispose();}
});

test('real PI settings track live windows without losing the requested threshold',async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'fate-window-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let active=1;
  const db={
    query:async(sql:string)=>({rows:sql.includes('FROM tasks')?[{
      active_llm_profile_id:active,llm_chain_revision:active,chain:[{profile_id:active,status:'ready'}],
    }]:[]}),
    platform:()=>({getSetting:async()=>null,profileByID:async(id:number)=>({
      ...profile,id,contextWindowK:id===1?128:id===2?64:256,maxTokens:id===4?40000:0,
    })}),
  } as unknown as Database;
  for(const rolePolicy of [true,false])for(const disabled of [false,true])for(const requested of rolePolicy?[0,90000]:[0]){
    active=1;
    const source=await makeModelResolver(db)(41,'worker');
    const contextPolicy=roleContextPolicy('worker',source.model.contextWindow,String(requested),0,disabled);
    assert.equal(contextPolicy.mode,'working_set');
    const runner=await AgentRunner.create({...options,...source,cwd:dir,agentDir:dir,inMemory:true,
      contextPolicy:rolePolicy?contextPolicy:undefined,compactionSettings:rolePolicy?contextPolicy.compactionSettings:{enabled:!disabled}});
    try{
      const {session}=runner as unknown as {session:AgentSession};
      for(const id of [1,2,3,4]){
        active=id;
        const {model}=await source.modelRuntime.resolveModel(source.model,[],{reason:'continuation',thinkingLevel:'off'});
        const settings=session.settingsManager.getCompactionSettings(source.model);
        assert.equal(settings.enabled,!disabled);
        const threshold=Math.min(requested||Infinity,model.contextWindow-(id===4?40000:16384));
        assert.equal(model.contextWindow-settings.reserveTokens,threshold);
        if(rolePolicy)assert.equal(runner.contextPolicy?.thresholdTokens,threshold);
      }
    }finally{await runner.dispose();}
  }
});

for(const mode of ['disk','archive','length','success','manual','retry','budget','cancel','automatic-length','split','overflow','last-request','legacy','automatic-timeout','planner',
  'automatic-overload','manual-overload','overflow-overload','automatic-quota','automatic-gateway',
  'tight-overload','final-answer','automatic-auth','length-recovery','length-budget','reasoning-default',
  'tight-length-recovery','tight-map-reduce','map-partial-failure','map-merge-failure','map-empty-merge','map-cancel','map-budget',
  'source-tampered','empty-summary','receipt-full','receipt-prefix','receipt-segments','receipt-rewrite','receipt-budget','receipt-partial','receipt-oversized',
  'metered-whole','metered-overflow','metered-switch','metered-unknown','metered-auth','metered-rewrite'] as const){
  test('PI native compaction through the runner — '+mode,{timeout:15000},async t=>{
    const dir=mkdtempSync(path.join(tmpdir(),'fate-checkpoint-'));
    const limits:number[]=[],purposes:string[]=[],sizes:string[]=[],bodies:string[]=[];
    const controller=new AbortController();
    let recovered=false;
    let notifyRetry!:()=>void,releaseRetry!:()=>void;
    const retryStarted=new Promise<void>(resolve=>{notifyRetry=resolve;});
    const peerFinished=new Promise<void>(resolve=>{releaseRetry=resolve;});
    const server=createServer(async(req,res)=>{
      const chunks:Buffer[]=[];
      for await(const chunk of req)chunks.push(chunk);
      const payload=JSON.parse(Buffer.concat(chunks).toString());
      limits.push(payload.max_completion_tokens??payload.max_tokens);
      bodies.push(JSON.stringify(payload.messages));
      if(mode==='cancel'){controller.abort();return;}
      if(purposes.at(-1)==='compaction'&&(mode==='automatic-gateway'||mode==='automatic-auth'||mode==='final-answer')){
        res.writeHead(mode==='automatic-auth'?401:502,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:{message:mode==='automatic-auth'?'Invalid API key':'Bad Gateway'}}));
        return;
      }
      if(mode==='automatic-timeout'&&purposes.at(-1)==='compaction'){
        res.writeHead(408,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:{message:'Request timed out'}}));
        return;
      }
      if(!recovered&&(mode.endsWith('-overload')||mode==='automatic-quota')&&purposes.at(-1)==='compaction'){
        if(mode==='automatic-overload'&&limits.length===2){
          notifyRetry();
          await peerFinished;
        }
        res.writeHead(429,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:mode==='automatic-quota'
          ?{type:'insufficient_quota',message:'You exceeded your current quota.'}
          :{type:'server_error',message:'The inference service is overloaded. Please try again later.'}}));
        return;
      }
      if(mode==='metered-auth'&&limits.length===1){
        res.writeHead(401,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:{message:'Invalid API key'}}));
        return;
      }
      if((mode.startsWith('overflow')||mode==='metered-overflow')&&limits.length===1){
        res.writeHead(400,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:{message:'This model\'s maximum context length is 128000 tokens. Your messages resulted in 130000 tokens.',code:'context_length_exceeded'}}));
        return;
      }
      if((mode==='retry'||mode==='budget')&&limits.length===1){
        res.writeHead(503,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:{message:'Service unavailable'}}));
        return;
      }
      const summaryIndex=purposes.filter(p=>p==='compaction').length;
      if(mode==='map-cancel'&&summaryIndex===3){controller.abort();return;}
      const mapped=mode==='tight-map-reduce'||mode.startsWith('map-');
      const truncated=mode.endsWith('length')||((mode==='length-recovery'||mode==='length-budget'||mode==='tight-length-recovery')&&summaryIndex===1)
        ||(mapped&&summaryIndex<=2)||(mode==='map-partial-failure'&&summaryIndex===4)||(mode==='map-merge-failure'&&summaryIndex===5);
      const fragmentLimit=mode==='receipt-partial'&&summaryIndex>=2||mode==='receipt-rewrite'&&summaryIndex===2
        ||mode==='metered-rewrite'&&summaryIndex===1;
      const finish=(truncated||fragmentLimit)&&purposes.at(-1)==='compaction'?'length':'stop';
      const input=mode==='final-answer'||(mode==='automatic-overload'&&!recovered)?114000:15;
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:0,model:'fixture',
        choices:[{index:0,message:{role:'assistant',content:mode==='empty-summary'||mode==='map-empty-merge'&&summaryIndex===5?'':'ok'},finish_reason:finish}],
        usage:{prompt_tokens:input,completion_tokens:1,total_tokens:input+1}}));
    });
    t.after(()=>{
      server.closeAllConnections();
      server.close();
      rmSync(dir,{recursive:true,force:true});
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const selected={...profile,...(mode==='reasoning-default'?{model:'deepseek-v4.1-flash',detectedMaxTokens:0}:{}),baseURL:'http://127.0.0.1:'+address.port+'/v1',retry:{connect:{attempts:mode==='automatic-overload'?3:1,interval_ms:5}}};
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
    const resolve=makeModelResolver(db);
    const source=await resolve(1,role);
    const manager=SessionManager.create(dir,dir);
    const metered=mode.startsWith('metered-');
    const history=metered?'START-'+ 'art book '.repeat(16000)+'-END':'';
    const prefix=metered?'NEW-'+ '书目📚'.repeat(4500)+'-PENDING':'';
    if(metered){
      manager.appendMessage({role:'user',content:'Superseded',timestamp:0});
      const keep=manager.appendMessage({role:'user',content:'Old request',timestamp:1});
      manager.appendCompaction('Prior checkpoint',keep,97000,{policy:'native'},true);
      manager.appendMessage({role:'toolResult',toolCallId:'history',toolName:'fixture',isError:false,
        content:[{type:'text',text:history}],timestamp:2});
      manager.appendMessage({role:'user',content:'Latest request',timestamp:3});
      manager.appendMessage({role:'toolResult',toolCallId:'prefix',toolName:'fixture',isError:false,
        content:[{type:'text',text:prefix}],timestamp:4});
    }
    if(mode==='legacy'){
      manager.appendMessage({role:'user',content:'Old request',timestamp:0});
      const keep=manager.appendMessage({role:'user',content:'Keep this',timestamp:1});
      manager.appendCompaction('previous fixture summary',keep,80000,{policy:'native'},true);
    }
    const receipts=mode.startsWith('receipt-');
    const single=mode==='receipt-full'||mode==='receipt-prefix';
    const receipt=receipts?'START-'+ '索引🟢'.repeat(single?400:mode==='receipt-oversized'?100000:13500)
      +'-MIDDLE-'+ '数据🎵'.repeat(single?400:13500)+'-END':'';
    if(receipts){
      manager.appendMessage({role:'user',content:'Summarize fixture',timestamp:0});
      manager.appendMessage({role:'toolResult',toolCallId:'fixture',toolName:'fixture',isError:false,
        content:[{type:'text',text:receipt}],timestamp:1});
    }
    const sampleCount=metered||mode==='receipt-prefix'?0:receipts?3:10;
    for(let i=0;i<sampleCount;i++)manager.appendMessage({role:'user',content:'sample '.repeat(5000),timestamp:1+i});
    const used=metered?(mode==='metered-unknown'?0:98000)
      :mode.startsWith('overflow')||mode==='final-answer'?70000:mode.startsWith('tight-')||mode.startsWith('map-')?124000:114000;
    const reply=metered?'RAW-TAIL'+'x'.repeat(85000):mode==='split'||mode==='receipt-prefix'?'x'.repeat(85000):'previous reply';
    const tail=manager.appendMessage({role:'assistant',timestamp:Date.now()-1000,content:[{type:'text',text:reply}],
      provider:'fate-p1',api:'openai-completions',model:mode==='metered-switch'?'different-model':profile.model,stopReason:'stop',
      usage:{input:used,output:6,cacheRead:0,cacheWrite:0,totalTokens:used+6,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
    const contextPolicy=roleContextPolicy(role,128000);
    assert.equal(contextPolicy.mode,'working_set');
    const runner=await AgentRunner.create({...options,...source,platform:{...options.platform,role},cwd:dir,agentDir:dir,resumeSessionPath:manager.getSessionFile(),
      contextPolicy,compactionSettings:contextPolicy.compactionSettings,
      signal:controller.signal,maxTurns:mode==='budget'||mode==='last-request'||mode==='length-budget'||mode==='receipt-budget'?1:mode==='map-budget'?3:10,stopOnFinalResponse:mode==='final-answer',
      onRequestSize:(_size,purpose)=>{sizes.push(purpose??'conversation');},
      onSessionCompacted:mode==='archive'?async()=>{throw new Error('fixture archive');}:undefined});
    try{
      if(mode==='disk')t.mock.method(SessionManager.prototype,'appendCompaction',()=>{throw new Error('fixture ENOSPC');});
      const entries=()=>SessionManager.open(manager.getSessionFile()!).getBranch().filter(entry=>entry.type==='compaction');
      if(metered){
        if(mode==='metered-auth'){
          await assert.rejects(runner.compact());
          assert.equal(bodies.length,1);
          assert.equal(entries().length,1);
          return;
        }
        await runner.compact();
        const saved=entries().at(-1)!;
        assert.equal(entries().length,2);
        assert.equal(saved.firstKeptEntryId,tail);
        assert.ok(bodies.every(body=>!body.includes('RAW-TAIL')&&!body.includes('Superseded')));
        assert.ok(limits.every(limit=>limit===8192));
        if(mode==='metered-whole'||mode==='metered-overflow'||mode==='metered-rewrite'){
          for(const marker of ['Prior checkpoint','Old request',history,'Latest request',prefix,'separately retained','single current checkpoint'])
            assert.ok(bodies[0]!.includes(marker),marker.slice(0,30));
          if(mode==='metered-whole')assert.equal(bodies.length,1);
          else if(mode==='metered-rewrite'){
            assert.equal(bodies.length,2);
            assert.match(bodies[1]!,/previous summary was truncated/);
            assert.ok(bodies[1]!.includes(history)&&bodies[1]!.includes(prefix));
          }
          else{
            assert.equal(bodies.length,4);
            assert.match(bodies[1]!,/source fragment 1\/2/);
            assert.match(bodies[2]!,/source fragment 2\/2/);
            assert.match(bodies[3]!,/fragment-summaries/);
            assert.ok(bodies[3]!.includes('Prior checkpoint'));
          }
        }else{
          assert.match(bodies[0]!,/source fragment 1\/2/);
          assert.ok(bodies.at(-1)!.includes(prefix));
        }
        assert.equal(saved.usage?.output,bodies.length-(mode==='metered-overflow'?1:0));
        return;
      }
      if(receipts){
        if(single||mode==='receipt-segments'||mode==='receipt-rewrite'){
          if(mode==='receipt-full')await runner.prompt('fixture');
          else await runner.compact();
          assert.equal(entries().length,1);
          const calls=bodies.filter((_,i)=>purposes[i]==='compaction').map(body=>(JSON.parse(body) as {content:string|{text:string}[]}[])
            .map(m=>typeof m.content==='string'?m.content:m.content.map(block=>block.text).join('')).join('\n'));
          if(single){
            assert.equal(calls.length,1);
            assert.ok(calls[0]!.includes(receipt));
            if(mode==='receipt-prefix')assert.match(entries()[0]!.summary,/Turn Context/);
          }else{
            assert.ok(calls.length>=4);
            if(mode==='receipt-rewrite')assert.match(calls[2]!,/previous summary was truncated/);
            const fragments=calls.slice(0,-1).filter((_,i)=>mode!=='receipt-rewrite'||i!==1)
              .map(text=>text.split('<source-fragment>\n')[1]!.split('\n</source-fragment>')[0]!);
            assert.ok(fragments.join('').includes(receipt));
            assert.ok(fragments.every(text=>!text.includes('�')));
            assert.ok(calls.every(text=>Buffer.byteLength(text)+8192<128000));
            assert.match(calls.at(-1)!,/fragment-summaries/);
            assert.match(calls.at(-1)!,/structured context checkpoint summary/);
            assert.doesNotMatch(calls.at(-1)!,/索引🟢/);
          }
          assert.equal(entries()[0]!.usage?.output,calls.length);
          const [checkpoint]=await auditCheckpoints(manager.getSessionFile()!);
          assert.ok(checkpoint?.archive?.originals.some(source=>source.kind==='toolResult'));
        }else{
          await assert.rejects(runner.compact(),mode==='receipt-budget'?/请求预算已用尽/:mode==='receipt-partial'?/摘要达到输出上限/:/超过 8 段/);
          assert.equal(entries().length,0);
          assert.equal(purposes.length,mode==='receipt-budget'?1:mode==='receipt-partial'?3:0);
        }
      }else if(mode==='source-tampered'||mode==='empty-summary'){
        const file=manager.getSessionFile()!;
        if(mode==='source-tampered')writeFileSync(file,readFileSync(file,'utf8').replace('sample ','edited '));
        await assert.rejects(runner.compact(),mode==='source-tampered'?/压缩原文校验失败/:/no complete text checkpoint/);
        assert.equal(entries().length,0);
        assert.equal(runner.compactionDiagnostics.completed,0);
      }else if(mode==='cancel'||mode==='map-cancel'){
        await assert.rejects(runner.compact(),/cancel|abort/i);
        assert.equal(runner.compactionDiagnostics.cancelled,1);
        assert.equal(runner.compactionDiagnostics.failed,0);
        assert.equal(entries().length,0);
        if(mode==='map-cancel')assert.equal(purposes.length,3);
      }else if(mode==='automatic-overload'){
        // Hold the first session's second request open while another session
        // reaches its threshold with the same profile and a separate history.
        const peerFile=path.join(dir,'peer.jsonl');
        copyFileSync(manager.getSessionFile()!,peerFile);
        const peer=await AgentRunner.create({...options,...await resolve(2,role),cwd:dir,agentDir:dir,
          resumeSessionPath:peerFile,contextPolicy,compactionSettings:contextPolicy.compactionSettings,
          onRequestSize:(_size,purpose)=>{sizes.push(purpose??'conversation');}});
        const first=runner.prompt('fixture');
        try{
          await Promise.race([retryStarted,first.then(()=>assert.fail('expected a retry'))]);
          assert.equal((await peer.prompt('second session')).lastAssistantText,'ok');
          assert.equal(peer.compactionDiagnostics.requests,0);
        }finally{releaseRetry();await peer.abort();await peer.dispose();}
        assert.equal((await first).lastAssistantText,'ok');
        assert.deepEqual(purposes,['compaction','compaction','conversation','compaction','compaction','conversation']);
        assert.match(bodies.at(-1)!,/previous reply/);
        assert.equal(entries().length,0);
        assert.equal(runner.compactionDiagnostics.failed,1);
        assert.equal(runner.compactionDiagnostics.cancelled,0);
        recovered=true;
        const now=Date.now;
        const clock=t.mock.method(Date,'now',()=>now()+31_000);
        try{await runner.prompt('next message');}finally{clock.mock.restore();}
        assert.deepEqual(purposes.slice(6),['compaction','conversation']);
        assert.equal(entries().length,1);
        assert.equal(entries()[0]!.summary,'ok');
      }else if(mode==='automatic-auth'||mode==='tight-overload'){
        await assert.rejects(runner.prompt('fixture'),mode==='automatic-auth'?/401/:/429/);
        assert.ok(purposes.length>0&&purposes.every(p=>p==='compaction'));
        assert.equal(entries().length,0);
      }else if(mode==='manual-overload'||mode==='overflow-overload'||mode==='automatic-quota'){
        await assert.rejects(mode==='manual-overload'?runner.compact():runner.prompt('fixture'),
          mode==='automatic-quota'?/quota/i:/429.*overloaded/i);
        assert.equal(entries().length,0);
        assert.equal(purposes.at(-1),'compaction');
        assert.equal(purposes.filter(p=>p==='conversation').length,mode==='overflow-overload'?1:0);
      }else if(mode==='final-answer'){
        assert.equal((await runner.prompt('fixture')).lastAssistantText,'ok');
        assert.deepEqual(purposes,['conversation']);
      }else if(mode==='automatic-length'||mode==='automatic-timeout'||mode==='automatic-gateway'){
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
      }else if(mode==='map-partial-failure'||mode==='map-merge-failure'||mode==='map-empty-merge'||mode==='map-budget'){
        await assert.rejects(runner.prompt('fixture'),mode==='map-budget'?/请求预算已用尽/:mode==='map-empty-merge'?/empty checkpoint/:/摘要达到输出上限/);
        assert.equal(entries().length,0);
        assert.equal(purposes.length,mode==='map-budget'?3:mode==='map-partial-failure'?4:5);
        assert.ok(purposes.every(p=>p==='compaction'));
      }else if(mode==='disk'||mode==='archive'||mode==='length'||mode==='budget'||mode==='length-budget'){
        const expected={disk:/检查点写入.*ENOSPC/,archive:/归档失败.*archive/,length:/摘要达到输出上限/,budget:/请求预算已用尽/,'length-budget':/请求预算已用尽/};
        await assert.rejects(mode==='budget'||mode==='length'||mode==='length-budget'?runner.compact():runner.prompt('fixture'),expected[mode]);
        assert.equal(runner.compactionDiagnostics.failed,1);
        assert.equal(runner.compactionDiagnostics.completed,0);
        assert.equal(entries().length,mode==='archive'?1:0);
        assert.deepEqual(purposes,mode==='length'?['compaction','compaction','compaction']:['compaction']);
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
        const checkpoints=await auditCheckpoints(manager.getSessionFile()!);
        const archive=checkpoints.at(-1)!.archive!;
        assert.ok(archive.originals.length>0);
        assert.equal(archive.kept.ref,'session:'+entry.firstKeptEntryId);
        assert.deepEqual(entry.details,{readFiles:[],modifiedFiles:[],archive});
        const firstSummary=bodies[purposes.indexOf('compaction')]!;
        if(mode==='legacy'){
          assert.ok(entries()[0]!.fromHook);
          assert.equal(checkpoints[0]!.archive,undefined);
          assert.equal(archive.previous?.ref,checkpoints[0]!.ref);
          assert.match(firstSummary,/previous fixture summary/);
        }else assert.match(firstSummary,/structured context checkpoint summary/);
        assert.deepEqual(purposes,mode==='tight-map-reduce'?[...Array<string>(5).fill('compaction'),'conversation']:mode==='manual'?['compaction']:mode==='overflow'?
          ['conversation','compaction','conversation']:mode==='retry'||mode==='split'||mode==='length-recovery'||mode==='tight-length-recovery'?
          ['compaction','compaction','conversation']:['compaction','conversation']);
        if(mode==='length-recovery'){
          assert.match(bodies[0]!,/within 2048 tokens/);
          assert.match(bodies[1]!,/previous summary was truncated.*within 1024 tokens/);
          assert.equal(entry.usage?.output,2);
        }
        if(mode==='tight-map-reduce'){
          assert.match(bodies[2]!,/source fragment 1\/2/);
          assert.match(bodies[3]!,/source fragment 2\/2/);
          assert.match(bodies[4]!,/fragment-summaries/);
          assert.doesNotMatch(bodies[4]!,/sample sample/);
          assert.equal(entry.usage?.output,5);
        }
      }
      assert.deepEqual(sizes,purposes);
      assert.equal(runner.compactionDiagnostics.requests,purposes.filter(p=>p==='compaction').length);
      assert.equal(limits.length,purposes.length);
      assert.ok(limits.every((limit,i)=>limit===(mode==='reasoning-default'&&purposes[i]==='conversation'?32000:8192)));
    }finally{await runner.abort();await runner.dispose();await closeUsageOutbox(db);}
  });
}
