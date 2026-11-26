import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {AgentRunner} from './runner.js';
import {createServer} from 'node:http';
import {buildModelSource} from './providerFromProfile.js';
import {askUserTool} from './human-input.js';

test('immediate steering cancels the current tool, skips remaining calls, and honors native input handlers',{timeout:5000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fate-worker-steering-'));
  const runtime=await ModelRuntime.create({authPath:join(dir,'auth.json'),modelsPath:join(dir,'models.json'),refreshOnCreate:false});
  const faux=fauxProvider({provider:'worker-steering-fixture'});await runtime.registerNativeProvider(faux.provider);
  let started!:()=>void,release!:()=>void,finished=false,cancelled=false,calls=0;
  const toolStarted=new Promise<void>(r=>{started=r;}),gate=new Promise<void>(r=>{release=r;});
  const queues:string[][]=[];
  const runner=await AgentRunner.create({cwd:dir,agentDir:dir,inMemory:true,modelRuntime:runtime,model:faux.getModel(),
    systemPrompt:'Local fixture.',toolAllowlist:['local_wait'],customTools:[{name:'local_wait',executionMode:'sequential',label:'Local wait',description:'Local fixture barrier.',parameters:{type:'object',properties:{}},
      execute:async(_id,_args,signal)=>{calls++;started();await new Promise<void>((resolve,reject)=>{signal!.addEventListener('abort',()=>{cancelled=true;reject(new Error('cancelled by correction'));},{once:true});void gate.then(resolve);});finished=true;return {content:[{type:'text',text:'done'}],details:{}};}}],
    extensionFactories:[pi=>{pi.on('input',event=>event.text==='handled-by-extension'?{action:'handled'}:undefined);}],
    onActivity:a=>{if(a.kind==='queue_update')queues.push([...a.steering]);}});
  const correction='不要重复 A，只总结 B';
  let run:ReturnType<typeof runner.prompt>|undefined;
  try{
    faux.setResponses([fauxAssistantMessage([fauxToolCall('local_wait',{}),fauxToolCall('local_wait',{})]),context=>{
      assert.equal(finished,false);assert.equal(cancelled,true);assert.equal(calls,1);
      const users=context.messages.filter(m=>m.role==='user');
      assert.match(JSON.stringify(users),new RegExp(correction));
      assert.doesNotMatch(JSON.stringify(users),/handled-by-extension/);
      return fauxAssistantMessage('已按纠偏总结 B');
    }]);
    run=runner.prompt('执行本地测试');await toolStarted;
    assert.equal(await runner.steer('handled-by-extension'),'handled');assert.equal(cancelled,false);
    assert.equal(await runner.steer(correction),'queued');assert.equal(finished,false);
    assert.ok(queues.some(q=>q.includes(correction)));
    const result=await run;assert.equal(result.aborted,false);
    assert.equal(result.lastAssistantText,'已按纠偏总结 B');
    assert.match(JSON.stringify(runner.sessionEntries),new RegExp(correction));
  }finally{release();await run?.catch(()=>{});await runner.dispose();await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
});

test('queued follow-up and late corrections cannot reopen a completed Worker',{timeout:5000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fate-final-steering-'));
  const runtime=await ModelRuntime.create({authPath:join(dir,'auth.json'),modelsPath:join(dir,'models.json'),refreshOnCreate:false});
  const faux=fauxProvider({provider:'worker-final-fixture'});await runtime.registerNativeProvider(faux.provider);
  let started!:()=>void,release!:()=>void;
  const ready=new Promise<void>(r=>{started=r;}),gate=new Promise<void>(r=>{release=r;});
  const statuses:string[]=[];
  const runner=await AgentRunner.create({cwd:dir,agentDir:dir,inMemory:true,modelRuntime:runtime,model:faux.getModel(),
    systemPrompt:'Local fixture',toolAllowlist:[],stopOnFinalResponse:true,
    onActivity:a=>{if(a.kind==='host_status')statuses.push(a.phase);}});
  let run:ReturnType<typeof runner.prompt>|undefined;
  try{
    faux.setResponses([async()=>{started();await gate;return fauxAssistantMessage('本方向已完成');},()=>{throw new Error('must not reopen completed Worker');}]);
    run=runner.prompt('检查本地样本');await ready;
    assert.equal(await runner.followUp('queued-follow-up'),'queued');
    release();const result=await run;
    assert.equal(result.stopReason,'completed');assert.equal(result.aborted,false);
    assert.equal(result.lastAssistantText,'本方向已完成');assert.equal(faux.state.callCount,1);
    assert.equal(runner.phase,'completed');assert.ok(statuses.includes('steering_discarded'));
    assert.doesNotMatch(JSON.stringify(runner.sessionEntries),/queued-new-work|queued-follow-up/);
    await assert.rejects(runner.steer('late correction'),{statusCode:409});
  }finally{release();await run?.catch(()=>{});await runner.dispose();await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
});

test('closing rejects steering and follow-up, clears pending work and permits saved-record writeback',{timeout:5000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fate-closing-steering-'));
  const runtime=await ModelRuntime.create({authPath:join(dir,'auth.json'),modelsPath:join(dir,'models.json'),refreshOnCreate:false});
  const faux=fauxProvider({provider:'worker-closing-fixture'});await runtime.registerNativeProvider(faux.provider);
  let closeReady!:()=>void,release!:()=>void;
  const ready=new Promise<void>(r=>{closeReady=r;}),gate=new Promise<void>(r=>{release=r;});
  let firstReady!:()=>void,releaseFirst!:()=>void;
  const first=new Promise<void>(r=>{firstReady=r;}),firstGate=new Promise<void>(r=>{releaseFirst=r;});
  let operations=0,saves=0;
  const runner=await AgentRunner.create({cwd:dir,agentDir:dir,inMemory:true,modelRuntime:runtime,model:faux.getModel(),
    systemPrompt:'Local fixture',stopOnFinalResponse:true,toolAllowlist:['local_operation','local_save'],settlementTools:['local_save'],maxWrapupTurns:2,
    customTools:[{name:'local_operation',label:'Local operation',description:'Fixture',parameters:{type:'object',properties:{}},
      execute:async()=>{operations++;return {content:[{type:'text',text:'executed'}],details:{}};}},
    {name:'local_save',label:'Local save',description:'Fixture',parameters:{type:'object',properties:{}},
      execute:async()=>{saves++;return {content:[{type:'text',text:'saved fact and finding'}],details:{}};}}],
    guard:async g=>g.toolName==='local_operation'?{block:true,settle:'basis_changed',reason:'Fixture basis changed'}:undefined,
  });
  let run:ReturnType<typeof runner.prompt>|undefined;
  try{
    faux.setResponses([async()=>{firstReady();await firstGate;return fauxAssistantMessage([fauxToolCall('local_operation',{})]);},async context=>{
      closeReady();await gate;
      assert.doesNotMatch(JSON.stringify(context.messages),/late-new-work/);
      return fauxAssistantMessage([fauxToolCall('local_save',{})]);
    },fauxAssistantMessage('已保存并结束')]);
    run=runner.prompt('检查本地样本');await first;
    assert.equal(await runner.followUp('late-new-work'),'queued');releaseFirst();await ready;
    assert.equal(runner.phase,'closing');
    await assert.rejects(runner.steer('late-new-work'),{statusCode:409});
    await assert.rejects(runner.followUp('late-new-work'),{statusCode:409});
    release();const result=await run;
    assert.equal(result.settlementReason,'basis_changed');
    assert.equal(operations,0);assert.equal(saves,1);assert.equal(faux.state.callCount,3);
  }finally{releaseFirst();release();await run?.catch(()=>{});await runner.dispose();await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
});

test('an awaiting native input handler cannot enqueue new work after completion',{timeout:5000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fate-input-race-'));
  const runtime=await ModelRuntime.create({authPath:join(dir,'auth.json'),modelsPath:join(dir,'models.json'),refreshOnCreate:false});
  const faux=fauxProvider({provider:'worker-input-race'});await runtime.registerNativeProvider(faux.provider);
  let requestReady!:()=>void,releaseRequest!:()=>void,inputReady!:()=>void,releaseInput!:()=>void;
  const requested=new Promise<void>(r=>{requestReady=r;}),requestGate=new Promise<void>(r=>{releaseRequest=r;});
  const entered=new Promise<void>(r=>{inputReady=r;}),inputGate=new Promise<void>(r=>{releaseInput=r;});
  const runner=await AgentRunner.create({cwd:dir,agentDir:dir,inMemory:true,modelRuntime:runtime,model:faux.getModel(),
    systemPrompt:'Local fixture',toolAllowlist:[],stopOnFinalResponse:true,
    extensionFactories:[pi=>{pi.on('input',async event=>{if(event.text==='late-input'){inputReady();await inputGate;}});}],
  });
  let run:ReturnType<typeof runner.prompt>|undefined;
  try{
    faux.setResponses([async()=>{requestReady();await requestGate;return fauxAssistantMessage('正常结束');}]);
    run=runner.prompt('检查本地样本');await requested;
    const rejected=assert.rejects(runner.steer('late-input'),{statusCode:409});await entered;
    releaseRequest();assert.equal((await run).stopReason,'completed');
    releaseInput();await rejected;
    assert.equal(faux.state.callCount,1);assert.doesNotMatch(JSON.stringify(runner.sessionEntries),/late-input/);
  }finally{releaseRequest();releaseInput();await run?.catch(()=>{});await runner.dispose();await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
});


test('immediate correction aborts an unfinished HTTP model stream and continues once in the same session',{timeout:10000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'fate-immediate-stream-'));
  let ready!:()=>void,closed!:()=>void,requests=0;
  const started=new Promise<void>(r=>{ready=r;}),disconnected=new Promise<void>(r=>{closed=r;});
  const bodies:unknown[]=[],outcomes:string[]=[],settlements:boolean[]=[];
  const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    bodies.push(JSON.parse(body));requests++;
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const send=(text:string,finish:string|null)=>res.write('data: '+JSON.stringify({id:'fixture',model:'local',choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:finish}]})+'\n\n');
    if(requests===1){res.on('close',closed);send('旧方向尚未结束',null);ready();return;}
    send('纠偏完成','stop');res.write('data: '+JSON.stringify({id:'fixture',choices:[],usage:{prompt_tokens:100,completion_tokens:3}})+'\n\n');res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const source=await buildModelSource({id:0,name:'fixture',model:'local',baseURL:`http://127.0.0.1:${address.port}/v1`,apiKey:'fixture',maxTokens:256,contextWindowK:4});
  const runner=await AgentRunner.create({...source,cwd:dir,agentDir:dir,inMemory:true,systemPrompt:'Local fixture',toolAllowlist:[],stopOnFinalResponse:true,maxTurns:4,
    modelPolicy:{onResponse:async m=>{outcomes.push(m.stopReason);},retry:async()=>false},
    onActivity:a=>{if(a.kind==='settled')settlements.push(a.aborted);}});
  let run:ReturnType<typeof runner.prompt>|undefined;
  t.after(async()=>{await runner.abort();await run?.catch(()=>{});await runner.dispose();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});});
  run=runner.prompt('原方向');await started;
  const session=runner.sessionId;
  assert.equal(await runner.steer('立即改为检查 B，不再检查 A'),'queued');
  const result=await run;await disconnected;
  assert.equal(result.aborted,false);assert.equal(result.lastAssistantText,'纠偏完成');assert.equal(requests,2);
  assert.equal(runner.sessionId,session);assert.match(JSON.stringify(bodies[1]),/立即改为检查 B/);
  assert.deepEqual(outcomes,['aborted','stop']);assert.deepEqual(settlements,[false]);
});

for(const [stop,limit] of [[false,5],[true,5],[false,1]] as const)test(`cancellation waits for tool acknowledgement; stop=${stop}, turn limit=${limit}`,{timeout:5000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fate-immediate-ack-'));
  const runtime=await ModelRuntime.create({authPath:join(dir,'auth'),modelsPath:join(dir,'models'),refreshOnCreate:false});
  const faux=fauxProvider({provider:'immediate-ack'});runtime.registerNativeProvider(faux.provider);
  let ready!:()=>void,release!:()=>void,toolSignal:AbortSignal|undefined;
  const started=new Promise<void>(r=>{ready=r;}),gate=new Promise<void>(r=>{release=r;});
  const settled:boolean[]=[];
  const runner=await AgentRunner.create({cwd:dir,agentDir:dir,inMemory:true,modelRuntime:runtime,model:faux.getModel(),systemPrompt:'fixture',toolAllowlist:['slow'],stopOnFinalResponse:true,maxTurns:limit,
    customTools:[{name:'slow',label:'slow',description:'non-cooperative fixture',parameters:{type:'object',properties:{}},execute:async(_id,_args,signal)=>{toolSignal=signal;ready();await gate;return {content:[{type:'text',text:'acknowledged'}],details:{}};}}],
    onActivity:a=>{if(a.kind==='settled')settled.push(a.aborted);}});
  faux.setResponses([fauxAssistantMessage([fauxToolCall('slow',{})]),context=>{assert.match(JSON.stringify(context.messages),/correct now/);assert.match(JSON.stringify(context.messages),/also restrict to B/);return fauxAssistantMessage('corrected');}]);
  let run:ReturnType<typeof runner.prompt>|undefined;
  try{
    run=runner.prompt('start');await started;
    await runner.steer('correct now');assert.equal(toolSignal?.aborted,true);
    if(!stop&&limit>1)await runner.steer('also restrict to B');
    assert.equal(faux.state.callCount,1);assert.deepEqual(settled,[]);
    const stopping=stop?runner.abort():undefined;
    release();const result=await run;await stopping;
    assert.equal(result.aborted,stop||limit===1);assert.equal(faux.state.callCount,stop||limit===1?1:2);assert.deepEqual(settled,[stop||limit===1]);if(limit===1)assert.equal(result.stopReason,'budget');
  }finally{release();await run?.catch(()=>{});await runner.dispose();await rm(dir,{recursive:true,force:true});}
});


test('correcting a pending human-input tool cancels that question without poisoning future input',{timeout:5000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fate-correction-input-'));
  const runtime=await ModelRuntime.create({authPath:join(dir,'auth'),modelsPath:join(dir,'models'),refreshOnCreate:false});
  const faux=fauxProvider({provider:'correction-human'});runtime.registerNativeProvider(faux.provider);
  let ready!:()=>void,questions=0;
  const started=new Promise<void>(r=>{ready=r;});
  const runner=await AgentRunner.create({cwd:dir,agentDir:dir,inMemory:true,modelRuntime:runtime,model:faux.getModel(),systemPrompt:'fixture',toolAllowlist:['ask_user'],customTools:[askUserTool()],stopOnFinalResponse:true,
    humanInput:async(_prompt,signal)=>{questions++;if(questions===1){ready();return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('interrupted')),{once:true}));}signal.throwIfAborted();return {id:'new-question',status:'answered',answer:'B'};}});
  faux.setResponses([fauxAssistantMessage([fauxToolCall('ask_user',{question:'A?',kind:'input'})]),fauxAssistantMessage([fauxToolCall('ask_user',{question:'B?',kind:'input'})]),fauxAssistantMessage('used B')]);
  let run:ReturnType<typeof runner.prompt>|undefined;
  try{run=runner.prompt('start');await started;await runner.steer('取消旧问题，询问 B');const result=await run;assert.equal(result.aborted,false);assert.equal(questions,2);assert.equal(result.lastAssistantText,'used B');}
  finally{await runner.abort();await run?.catch(()=>{});await runner.dispose();await rm(dir,{recursive:true,force:true});}
});
