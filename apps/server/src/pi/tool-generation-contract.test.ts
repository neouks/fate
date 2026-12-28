import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {defineTool,type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {buildModelSource,probeToolConstraints,type ProfileLike} from './providerFromProfile.js';
import {applyToolSampling,currentToolCapability,toolConstraintFingerprint,toolSamplingDiagnostics} from './tool-sampling.js';
import {createWireDiagnostics} from './wire-diagnostics.js';
import {prepareToolGeneration} from './tool-generation.js';
import {ARGUMENT_RECOVERY_ENTRY,focusToolCorrection,ToolArgumentRecovery} from './tool-argument-recovery.js';
import {AgentRunner} from './runner.js';

const profile:ProfileLike={id:0,name:'fixture',model:'fixture',baseURL:'https://fixture.invalid/v1',apiKey:'secret-fixture',
  contextWindowK:32,maxTokens:512,streaming:false,format:'openai'};
const schema={type:'object',properties:{time:{type:'number'},note:{type:'string'}},required:['time'],additionalProperties:false};
const capability=(p=profile)=>({status:'probe_passed' as const,probe_version:2 as const,fingerprint:toolConstraintFingerprint(p),checked_at:Date.now(),diagnostic:'fixture'});
const call=(id:string,name:string,args:unknown)=>({id,type:'function',function:{name,arguments:typeof args==='string'?args:JSON.stringify(args)}});

async function fixture(t:test.TestContext,reply:(body:any,index:number)=>any){
  const requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
    const message=reply(body,requests.length);
    res.setHeader('Content-Type','application/json');
    if(message.error){res.statusCode=400;res.end(JSON.stringify(message));return;}
    res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:0,model:'fixture',choices:[{index:0,message,
      finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const p={...profile,baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`};
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  return {p,requests,source:await buildModelSource(p)};
}
async function run(t:test.TestContext,tools:ToolDefinition[],reply:(body:any,index:number)=>any,options:Partial<Parameters<typeof AgentRunner.create>[0]>={}){
  const f=await fixture(t,reply),dir=mkdtempSync(path.join(tmpdir(),'fate-argument-recovery-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const runner=await AgentRunner.create({...f.source,cwd:dir,agentDir:dir,inMemory:true,nativeMinimal:true,
    systemPrompt:'Inert local test',customTools:tools,toolAllowlist:tools.map(t=>t.name),maxTurns:8,maxDurationMs:15000,
    signal:new AbortController().signal,...options});
  t.after(()=>runner.dispose());
  const result=await runner.prompt('Run local fixture');
  const receipts=runner.sessionEntries.flatMap(e=>e.type==='message'&&e.message.role==='toolResult'?[e.message]:[]);
  return {...f,result,receipts,runner};
}

test('strict sampling requires a fresh exact-profile probe and preserves unsupported contracts',()=>{
  const original={tools:[{type:'function',function:{name:'wait',parameters:schema}},
    {type:'function',function:{name:'union',parameters:{...schema,oneOf:[{required:['time']},{required:['note']}]}}}]};
  const untested=applyToolSampling(original,profile) as any;
  assert.deepEqual(untested,original);
  assert.equal(currentToolCapability(profile,{...capability(),probe_version:undefined}),undefined);
  const wire=applyToolSampling(original,{...profile,toolConstraints:capability()}) as any;
  assert.equal(wire.tools[0].function.strict,true);assert.equal(wire.parallel_tool_calls,false);
  assert.deepEqual(wire.tools[0].function.parameters.required,['time','note']);
  assert.equal(wire.tools[1].function.strict,false);assert.deepEqual(wire.tools[1].function.parameters,original.tools[1]!.function.parameters);
  assert.equal((original.tools[0]!.function as any).strict,undefined);
  const args=validateToolArguments({name:'wait',description:'fixture',parameters:schema},{type:'toolCall',id:'1',name:'wait',arguments:{time:4,note:null}});
  assert.deepEqual(args,{time:4});
  assert.deepEqual(toolSamplingDiagnostics(wire),{declared:2,strict_requested:1,locally_validated_only:1});
  for(const change of [{model:'other'},{apiKey:'rotated'},{baseURL:'https://other.invalid'},{streaming:true},{proxy:'http://localhost:1234'},{format:'anthropic'}])
    assert.equal(currentToolCapability({...profile,...change},capability()),undefined);
  assert.equal(currentToolCapability(profile,{...capability(),checked_at:Date.now()-25*3600000}),undefined);
  const ds={...profile,model:'deepseek-fixture'};
  const mixed=applyToolSampling(original,{...ds,toolConstraints:capability(ds)}) as any;
  assert.deepEqual(mixed,original);
});

test('strict probes detect a relay that accepts strict but ignores argument constraints',async t=>{
  const f=await fixture(t,()=>({role:'assistant',content:null,tool_calls:[call('probe','contract_probe',{summary:'not_allowed',time:'not_a_number'})]}));
  const result=await probeToolConstraints(f.p,f.source);
  assert.equal(result.status,'not_enforced');assert.equal(f.requests.length,1);assert.equal(f.requests[0].tools[0].function.strict,true);
  assert.doesNotMatch(JSON.stringify(result),/secret-fixture/);
});

test('strict probes require both constrained generation and invalid-schema rejection',async t=>{
  const f=await fixture(t,body=>body.tools[0].function.parameters.additionalProperties===true
    ?{error:{message:'Strict schema requires additionalProperties false',type:'invalid_request_error'}}
    :{role:'assistant',content:null,tool_calls:[call('probe','contract_probe',{summary:'schema_value',time:4})]});
  const result=await probeToolConstraints(f.p,f.source);assert.equal(result.status,'probe_passed',JSON.stringify(result));assert.equal(f.requests.length,2);
  const verified=await buildModelSource({...f.p,toolConstraints:result});
  await verified.modelRuntime.completeSimple(verified.model,{tools:[{name:'wait',description:'fixture',parameters:schema}],
    messages:[{role:'user',content:'probe wire',timestamp:0}]},{maxTokens:64});
  assert.equal(f.requests[2].tools[0].function.strict,true);
});

test('a compliant sample without schema enforcement is not a verified capability',async t=>{
  const f=await fixture(t,()=>({role:'assistant',content:null,tool_calls:[call('probe','contract_probe',{summary:'schema_value',time:4})]}));
  assert.equal((await probeToolConstraints(f.p,f.source)).status,'unavailable');assert.equal(f.requests.length,2);
});

test('native PI keeps correcting malformed arguments past former limits despite interleaved successful tools',{timeout:20000},async t=>{
  let effects=0,reads=0;
  const tools=[defineTool({name:'wait',label:'Wait',description:'fixture',parameters:schema,async execute(){effects++;return {content:[{type:'text',text:'done'}],details:{}};}}),
    defineTool({name:'read_fixture',label:'Read',description:'fixture',parameters:{type:'object',properties:{}},async execute(){reads++;return {content:[{type:'text',text:'read'}],details:{}};}})];
  const r=await run(t,tools,(_body,i)=>i<=7?replyCalls(call(`bad-${i}`,'wait',{time:`time\" : ${i}`,note:'private-evidence-marker'}),...(i===1?[call(`read-${i}`,'read_fixture',{})]:[])):done);
  assert.equal(effects,0);assert.equal(reads,1);assert.equal(r.requests.length,8);
  assert.deepEqual(r.requests[1].tools,r.requests[0].tools);
  assert.equal(r.requests[1].tool_choice,undefined);assert.equal(r.requests[0].parallel_tool_calls,undefined);assert.equal(r.requests[1].parallel_tool_calls,false);
  assert.equal(r.result.settlementReason,undefined);
  assert.equal(r.result.aborted,false);
  const failures=r.receipts.filter(r=>r.toolName==='wait').map(r=>JSON.parse((r.content[0] as any).text));
  assert.deepEqual(failures.map(f=>f.attempt),[1,2,3,4,5,6,7]);assert.equal(failures.every(f=>f.executed===false),true);
  assert.equal(failures.every(f=>f.next_tool==='wait'&&f.correction.tool==='wait'),true);
  assert.doesNotMatch(JSON.stringify(failures),/tool_limit|run_limit|耗尽|停止新操作/);
  assert.doesNotMatch(JSON.stringify(failures),/private-evidence-marker/);
  assert.equal(r.runner.sessionEntries.filter(e=>e.type==='custom'&&e.customType===ARGUMENT_RECOVERY_ENTRY).length,7);
});

test('native PI correction executes valid input once and leaves external errors outside preflight policy',{timeout:20000},async t=>{
  let effects=0;
  const tool=defineTool({name:'wait',label:'Wait',description:'fixture',parameters:schema,async execute(_id,args){effects++;assert.equal(args.time,4);
    return {isError:true,content:[{type:'text',text:'Validation failed for tool "wait": external failure'}],details:{}};}});
  const r=await run(t,[tool],(_body,i)=>i<3?{role:'assistant',content:null,tool_calls:[call(`call-${i}`,'wait',i===1?{time:'invalid'}:{time:4})]}:{role:'assistant',content:'Done'});
  assert.equal(effects,1);assert.equal(r.receipts.length,2);
  assert.equal(JSON.parse((r.receipts[0]!.content[0] as any).text).executed,false);
  assert.match((r.receipts[1]!.content[0] as any).text,/external failure/);
  const saved=r.runner.sessionEntries.filter(e=>e.type==='custom'&&e.customType===ARGUMENT_RECOVERY_ENTRY);
  assert.equal(saved.length,2);assert.equal((saved.at(-1) as any).data.total,1);assert.equal((saved.at(-1) as any).data.pending,undefined);
});

test('argument recovery restores old counters and queues without imposing failure limits',()=>{
  const before=new ToolArgumentRecovery();before.reject('wait',schema,'invalid');before.reject('wait',schema,'different');
  const after=new ToolArgumentRecovery();after.restore(before.snapshot());
  for(let i=3;i<=7;i++)assert.equal(JSON.parse(after.reject('wait',schema,'different again').text).attempt,i);
  after.reset();for(let i=0;i<9;i++)after.reject(`tool${i}`,schema,'invalid');
  const restored=new ToolArgumentRecovery();restored.restore(after.snapshot());
  assert.equal(restored.snapshot().total,9);
  for(let i=0;i<9;i++){assert.equal(restored.pending,`tool${i}`);restored.resolve(`tool${i}`);}
  assert.equal(restored.pending,undefined);
  after.reset();assert.equal(after.reject('wait',schema,'raw sensitive malformed JSON',true).text.includes('raw sensitive'),false);
});

test('worker JSONL resume continues correcting after legacy failure counters reach their former limits',{timeout:20000},async t=>{
  const f=await fixture(t,(_body,i)=>replyCalls(call(`call-${i}`,'wait',i<=7?{time:`invalid-${i}`}:{time:4})));
  const dir=mkdtempSync(path.join(tmpdir(),'fate-argument-resume-')),file=path.join(dir,'session.jsonl');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let effects=0;
  const tool=defineTool({name:'wait',label:'Wait',description:'fixture',parameters:schema,async execute(){effects++;return {content:[],details:{}};}});
  for(let index=1;index<=8;index++){
    const runner=await AgentRunner.create({...f.source,cwd:dir,agentDir:dir,resumeSessionPath:file,nativeMinimal:true,
      systemPrompt:'Inert local fixture',customTools:[tool],toolAllowlist:['wait'],maxTurns:1,maxDurationMs:15000,
      signal:new AbortController().signal,platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native'}}});
    try{
      const result=await runner.prompt('Continue fixture');
      assert.equal(result.settlementReason,undefined);
      assert.equal(result.budgetReason,'turn_limit');
      const entry=runner.sessionEntries.findLast(e=>e.type==='custom'&&e.customType===ARGUMENT_RECOVERY_ENTRY);
      assert.equal(entry?.type==='custom'&&(entry.data as any).total,Math.min(index,7));
      if(index===8)assert.equal(entry?.type==='custom'&&(entry.data as any).pending,undefined);
    }finally{await runner.dispose();}
  }
  assert.equal(effects,1);assert.equal(f.requests.length,8);
});

test('malformed JSON never executes and remains subject to the model request budget',{timeout:20000},async t=>{
  let effects=0;
  const tool=defineTool({name:'wait',label:'Wait',description:'fixture',parameters:schema,async execute(){effects++;return {content:[],details:{}};}});
  const r=await run(t,[tool],(_body,i)=>({role:'assistant',content:null,tool_calls:[call(`json-${i}`,'wait','{"time":4,"note":"unterminated')]}));
  assert.equal(effects,0);assert.equal(r.requests.length,8);
  assert.equal(r.result.budgetReason,'turn_limit');assert.equal(r.result.settlementReason,undefined);
  for(const receipt of r.receipts){const value=JSON.parse((receipt.content[0] as any).text);assert.equal(value.error_code,'TOOL_ARGUMENT_INVALID');assert.equal(value.executed,false);}
});

test('finished tool calls reject invalid string escapes and unescaped control characters',async t=>{
  const effects:unknown[]=[];
  const tool=defineTool({name:'fixture_text',label:'Fixture',description:'Echo inert text',parameters:schema,
    async execute(_id,args){effects.push(args);return {content:[],details:{}};}});
  const valid={time:4,note:'C:\\sample\nsecond line'};
  const r=await run(t,[tool],(_body,i)=>{
    if(i===1)return replyCalls(call('bad_escape',tool.name,String.raw`{"time":4,"note":"C:\sample"}`));
    if(i===2)return replyCalls(call('bad_control',tool.name,'{"time":4,"note":"first\nsecond"}'));
    if(i===3)return replyCalls(call('valid',tool.name,valid));
    return done;
  });
  assert.deepEqual(effects,[valid]);
  assert.deepEqual(r.receipts.map(receipt=>receipt.isError),[true,true,false]);
  for(const receipt of r.receipts.slice(0,2)){
    const content=receipt.content[0];
    assert.equal(content?.type,'text');
    assert.equal(JSON.parse(content.text).executed,false);
  }
});

test('argument preparation cannot mutate the original assistant tool call',async t=>{
  const effects:unknown[]=[];
  const tool=defineTool({name:'fixture_trim',label:'Fixture',description:'Trim inert text',parameters:schema,
    prepareArguments(input){
      const args=input as {time:number;note:string};
      args.note=args.note.trim();
      return args;
    },
    async execute(_id,args){effects.push(args);return {content:[],details:{}};}});
  const original={time:4,note:'  fixture  '};
  const r=await run(t,[tool],(_body,i)=>i===1?replyCalls(call('trim',tool.name,original)):done);
  const assistantCall=r.runner.sessionEntries.flatMap(entry=>entry.type==='message'&&entry.message.role==='assistant'
    ?entry.message.content.filter(block=>block.type==='toolCall'):[])[0];
  assert.deepEqual(assistantCall?.arguments,original);
  assert.deepEqual(effects,[{time:4,note:'fixture'}]);
});

test('worker keeps execution tools available after repeated argument errors and can recover',{timeout:20000},async t=>{
  let effects=0,reports=0;
  const tools=[defineTool({name:'wait',label:'Wait',description:'fixture',parameters:schema,async execute(){effects++;return {content:[],details:{}};}}),
    defineTool({name:'report_fixture',label:'Report',description:'fixture',parameters:{type:'object',properties:{}},
      async execute(){reports++;return {content:[{type:'text',text:'Saved fixture report'}],details:{}};}})];
  const r=await run(t,tools,(body,i)=>{
    assert.deepEqual(body.tools.map((t:any)=>t.function.name).sort(),['report_fixture','wait']);
    if(i<=7)return replyCalls(call(`bad-${i}`,'wait',{time:`invalid-${i}`}));
    if(i===8)return replyCalls(call('repair','wait',{time:4}));
    return i===9?replyCalls(call('report','report_fixture',{})):done;
  },{platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native'}},settlementTools:['report_fixture'],maxTurns:12,maxWrapupTurns:2});
  assert.equal(effects,1);assert.equal(reports,1);assert.equal(r.requests.length,10);assert.equal(r.result.settlementReason,undefined);
  assert.equal(r.result.aborted,false);
});

test('a batch with more than six invalid tools can finish every queued correction',async t=>{
  const effects:string[]=[];
  const tools=Array.from({length:9},(_,i)=>defineTool({name:`fixture_${i}`,label:'Fixture',description:'Local data only',parameters:schema,
    async execute(id){effects.push(id);return {content:[{type:'text',text:'OK'}],details:{}};}}));
  const r=await run(t,tools,(_body,i)=>i===1?replyCalls(...tools.map(tool=>call(`bad-${tool.name}`,tool.name,{}))):
    i<=10?replyCalls(call(`repair-${i-2}`,tools[i-2]!.name,{time:4})):done,
    {platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native'}},maxTurns:14});
  assert.equal(r.requests.length,11);
  assert.deepEqual(effects,tools.map((_tool,i)=>`repair-${i}`));
  assert.equal(r.receipts.filter(receipt=>receipt.isError).length,9);
  assert.equal(r.result.settlementReason,undefined);
  assert.equal(r.result.aborted,false);
  assert.equal(r.requests.at(-1).parallel_tool_calls,undefined);
});

for(const role of ['worker','planner'] as const){
  test(`${role} can retry twelve execution failures and recover without host-forced settlement`,async t=>{
    let attempts=0,reports=0;
    const events:unknown[]=[];
    const name=role==='worker'?'fixture_retry':'add_intent';
    const tool=defineTool({name,label:'Fixture',description:'Local retry fixture',parameters:schema,
      async execute(){
        attempts++;
        return attempts<=12?{isError:true,content:[{type:'text',text:'Local fixture failed'}],details:{}}:
          {content:[{type:'text',text:'Recovered'}],details:{}};
      }});
    const report=defineTool({name:'fixture_report',label:'Report',description:'Local report fixture',parameters:{type:'object',properties:{}},
      async execute(){reports++;return {content:[],details:{}};}});
    const r=await run(t,[tool,report],(body,i)=>{
      assert.deepEqual(body.tools.map((tool:any)=>tool.function.name).sort(),[name,'fixture_report'].sort());
      return i<=13?replyCalls(call(`try-${i}`,name,{time:4})):done;
    },{platform:{role,taskID:1,policy:{version:'domain-v1',compaction:'native'}},maxTurns:16,
      settlementTools:['fixture_report'],onActivity:event=>{events.push(event);}});
    assert.equal(attempts,13);assert.equal(reports,0);assert.equal(r.requests.length,14);
    assert.deepEqual(r.receipts.map(receipt=>receipt.isError),[...Array(12).fill(true),false]);
    assert.equal(r.result.settlementReason,undefined);assert.equal(r.result.aborted,false);
    assert.doesNotMatch(JSON.stringify(events),/tool_retries_exhausted|tool_arguments_exhausted|停止本轮派单|准备收尾/);
  });
}

test('a continuing tool failure still stops at the configured model request budget',async t=>{
  let attempts=0;
  const tool=defineTool({name:'fixture_retry',label:'Fixture',description:'Local data only',parameters:schema,
    async execute(){attempts++;return {isError:true,content:[{type:'text',text:'Local fixture failed'}],details:{}};}});
  const r=await run(t,[tool],(_body,i)=>replyCalls(call(`try-${i}`,tool.name,{time:4})),
    {platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native'}},maxTurns:13});
  assert.equal(attempts,13);assert.equal(r.requests.length,13);
  assert.equal(r.result.stopReason,'budget');assert.equal(r.result.budgetReason,'turn_limit');
  assert.equal(r.result.settlementReason,undefined);
});

test('a generic 400 does not certify strict enforcement',async t=>{
  const f=await fixture(t,(_body,i)=>i===1?
    {role:'assistant',content:null,tool_calls:[call('probe','contract_probe',{summary:'schema_value',time:4})]}:
    {error:{message:'Invalid tool choice type',type:'invalid_request_error'}});
  assert.equal((await probeToolConstraints(f.p,f.source)).status,'unavailable');
  assert.deepEqual(f.requests[1].tools[0].function.parameters,{...f.requests[0].tools[0].function.parameters,additionalProperties:true});
});

test('strict Anthropic requests stay within supported schema and union limits',()=>{
  const p={...profile,format:'anthropic'};
  const tools=Array.from({length:18},(_,i)=>({name:'fixture_'+i,input_schema:i?schema:{
    ...schema,properties:{time:{type:'number',minimum:0}}}}));
  const wire=applyToolSampling({tools},{...p,toolConstraints:capability(p)}) as any;
  assert.deepEqual(wire.tools[0],tools[0]);
  assert.equal(toolSamplingDiagnostics(wire).strict_requested,16);
  assert.deepEqual(wire.tools.at(-1),tools.at(-1));
});

function localTools(effects:string[]){
  return ['alpha','beta','gamma'].map(name=>defineTool({name,label:name,description:'Local data only',parameters:schema,
    async execute(id){effects.push(id);return {content:[{type:'text',text:'OK'}],details:{}};}}));
}
const replyCalls=(...tools:ReturnType<typeof call>[])=>({role:'assistant',content:null,tool_calls:tools});
const done={role:'assistant',content:'Done'};

function assertAppendOnly(requests:any[]){
  for(let i=1;i<requests.length;i++){
    const previous=requests[i-1],current=requests[i];
    assert.equal(JSON.stringify(current.tools),JSON.stringify(previous.tools));
    assert.equal(JSON.stringify(current.messages.slice(0,previous.messages.length)),JSON.stringify(previous.messages));
    assert.ok(current.messages.length>previous.messages.length);
  }
}

test('one batch can require several corrections and a valid sibling does not clear them',async t=>{
  const effects:string[]=[],events:any[]=[];
  const r=await run(t,localTools(effects),(_body,i)=>[
    replyCalls(call('a','alpha',{}),call('b','beta',{}),call('c','alpha',{time:2})),
    replyCalls(call('a2','alpha',{time:3})),replyCalls(call('b2','beta',{time:4})),done,
  ][i-1],{onActivity:event=>{if(event.kind==='tool_end')events.push(event);}});
  assert.equal(r.requests.length,4);
  assert.deepEqual(r.requests[0].tools.map((x:any)=>x.function.name).sort(),['alpha','beta','gamma']);
  assertAppendOnly(r.requests);
  assert.deepEqual(effects,['c','a2','b2']);
  for(const [i,name] of [[1,'alpha'],[2,'beta']] as const){
    assert.equal(r.requests[i].parallel_tool_calls,false);
    assert.match(JSON.stringify(r.requests[i].messages.at(-1).content),new RegExp('仅纠正 '+name));
  }
  const restored=r.requests[3];
  assert.equal(restored.parallel_tool_calls,undefined);
  assert.doesNotMatch(JSON.stringify(restored.messages),/next_tool|normal_tools_resume/);
  assert.equal(JSON.stringify(restored.messages).match(/本次参数纠正/g)?.length,2);
  assert.match(JSON.stringify(restored.messages),/TOOL_ARGUMENT_INVALID/);
  assert.match(JSON.stringify(r.receipts),/normal_tools_resume/);
  assert.equal(events.length,5);
  for(const event of events.filter(e=>e.isError)){
    assert.equal(event.receipt.outcome,'argument_validation');
    assert.equal(JSON.parse(event.text).executed,false);
  }
});

test('invalid correction batches and unknown tools stay unexecuted until the model repairs the call',async t=>{
  const effects:string[]=[];
  const r=await run(t,localTools(effects),(_body,i)=>i===1?replyCalls(call('bad','alpha',{})):
    i===2?replyCalls(call('first','alpha',{time:1}),call('extra','beta',{time:2})):
      i<=6?replyCalls(call('unknown'+i,'unregistered',{})):i===7?replyCalls(call('repair','alpha',{time:3})):done);
  assert.deepEqual(effects,['repair']);
  assert.equal(r.requests.length,8);assert.equal(r.result.settlementReason,undefined);
  assert.deepEqual(r.receipts.filter(m=>m.isError).map(m=>JSON.parse((m.content[0] as any).text).attempt),[1,2,2,3,4,5,6]);
});

test('paging correction explains the response-wide limit and restores normal batches after repair',async t=>{
  const effects:string[]=[];
  const tools=[defineTool({name:'fixture_page',label:'Page',description:'Inert local page fixture',
    parameters:{type:'object',properties:{offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:2}},
      required:['offset','limit'],additionalProperties:false},
    async execute(id){effects.push(id);return {content:[{type:'text',text:'Local sample page'}],details:{}};}})];
  const r=await run(t,tools,(body,i)=>{
    if(i===1)return replyCalls(call('initial','fixture_page',{offset:0,limit:2}));
    if(i===2)return replyCalls(call('oversized','fixture_page',{offset:2,limit:3}));
    const lastReceipt=()=>JSON.parse(body.messages.filter((m:any)=>m.role==='tool').at(-1).content);
    if(i===3){
      const receipt=lastReceipt();
      assert.match(receipt.issue,/limit.*<= 2/s);
      assert.equal(receipt.correction,undefined);
      assert.match(JSON.stringify(body.messages.at(-1)),/仅纠正 fixture_page.*最多调用一次/);
      return replyCalls(call('batch1','fixture_page',{offset:2,limit:2}),call('batch2','fixture_page',{offset:4,limit:1}));
    }
    if(i===4){
      const receipt=lastReceipt();
      assert.match(receipt.issue,/整个模型响应只能包含一个工具调用/);
      assert.match(receipt.issue,/2 个调用均未执行/);
      assert.match(JSON.stringify(body.messages.at(-1)),/整组拒绝/);
      assert.equal(receipt.attempt,2);
      return replyCalls(call('repair','fixture_page',{offset:2,limit:2}));
    }
    if(i===5)return replyCalls(call('next1','fixture_page',{offset:4,limit:1}),call('next2','fixture_page',{offset:5,limit:1}));
    return done;
  });
  assertAppendOnly(r.requests);
  const audit=JSON.parse((r.receipts[1]!.content[0] as any).text);
  assert.deepEqual(audit.correction,{tool:'fixture_page',max_tool_calls:1,scope:'entire_response',
    other_tools_allowed:false,normal_tools_resume:'after_pending_corrections'});
  assert.deepEqual(effects,['initial','repair','next1','next2']);
  assert.deepEqual(r.receipts.map(m=>m.isError),[false,true,true,true,false,false,false]);
  assert.equal(r.result.settlementReason,undefined);
});

test('a single different authorized tool is also blocked while correcting',async t=>{
  const effects:string[]=[];
  const r=await run(t,localTools(effects),(_body,i)=>[
    replyCalls(call('bad','alpha',{})),replyCalls(call('wrong','beta',{time:1})),
    replyCalls(call('repair','alpha',{time:2})),replyCalls(call('normal','beta',{time:3})),done,
  ][i-1]);
  assertAppendOnly(r.requests);
  assert.deepEqual(effects,['repair','normal']);
  assert.deepEqual(r.receipts.map(m=>m.isError),[true,true,false,false]);
});

test('when permission changes, a missing correction target cannot block other tools',async t=>{
  const effects:string[]=[];
  let revoked=false;
  const r=await run(t,localTools(effects),(_body,i)=>{
    if(i===1){revoked=true;return replyCalls(call('bad','alpha',{}));}
    return i===2?replyCalls(call('ok','beta',{time:2})):done;
  },{toolAuthorizationGuard:async name=>{if(name==='alpha'&&revoked)throw new Error('revoked');}});
  assert.deepEqual(r.requests[1].tools.map((x:any)=>x.function.name).sort(),['beta','gamma']);
  assert.doesNotMatch(JSON.stringify(r.requests[1].messages),/本次参数纠正|next_tool|normal_tools_resume/);
  assert.deepEqual(effects,['ok']);
});

test('PI cannot coerce null or booleans through a referenced number before authorization',async t=>{
  const effects:unknown[]=[],authorized:string[]=[];
  const tool=defineTool({name:'fixture_number',label:'Fixture',description:'Data only',
    parameters:{...schema,properties:{time:{$ref:'#/$defs/time'},note:{type:'string'}},$defs:{time:{type:'number'}}},
    prepareArguments(input){return input as Record<string,unknown>;},
    async execute(_id,input){effects.push(input);return {content:[],details:{}};}});
  const r=await run(t,[tool],(_body,i)=>i<=3?replyCalls(call('test'+i,tool.name,{time:[true,null,4][i-1],note:null})):done,
    {guard:async event=>{authorized.push(event.toolCallId);return {block:false};}});
  assert.deepEqual(authorized,['test3']);
  assert.deepEqual(effects,[{time:4}]);
  assert.deepEqual(r.receipts.map(m=>m.isError),[true,true,false]);
});

test('normal generation presents nested contracts before the first call across a full tool set',{timeout:20000},async t=>{
  const catalog={type:'object',additionalProperties:false,required:['books'],properties:{
    extras:{type:'string'},books:{type:'array',items:{type:'object',additionalProperties:false,required:['title','location'],properties:{
      annotation:{type:'string'},location:{type:'object',additionalProperties:false,required:['shelf'],properties:{
        position:{type:'integer',minimum:1,maximum:20},shelf:{type:'string'}}},title:{type:'string'},
    }}},
  }};
  const original=structuredClone(catalog);
  let effects=0;
  const tools=Array.from({length:59},(_,i)=>defineTool({name:'book_'+i,label:'Book',description:'Inert sample',
    parameters:i===33?catalog:schema,async execute(){effects++;return {content:[{type:'text',text:'ok'}],details:{}};}}));
  const r=await run(t,tools,(_body,i)=>i===1?replyCalls(call('book','book_33',{books:[{title:'Book',location:{shelf:'A',position:3}}]})):done,
    {contextLayout:'stable-prefix-v8'});
  assert.equal(effects,1);
  const first=r.requests[0];
  assert.equal(first.tools.length,59);
  const diagnostic=createWireDiagnostics()(first)!;
  assert.equal(diagnostic.tool_constraints.field_guides,1);
  assert.equal(diagnostic.tool_constraints.parallel_disabled_requested,false);
  assert.deepEqual(first.tools,r.requests[1].tools);
  const fn=first.tools.find((t:any)=>t.function.name==='book_33').function;
  assert.deepEqual(fn.parameters,original);
  assert.deepEqual(catalog,original);
  assert.deepEqual(Object.keys(fn.parameters.properties),['books','extras']);
  assert.deepEqual(Object.keys(fn.parameters.properties.books.items.properties),['title','location','annotation']);
  assert.match(fn.description,/books\[\]\{必填 title,location \/ 可选 annotation\}/);
  assert.match(fn.description,/books\[\]\.location\{必填 shelf \/ 可选 position\}/);
  assert.match(fn.description,/books\[\]\.location\.position ≥1 且 ≤20/);
});

test('the wire view preserves literal values and complex constraints and skips ambiguous summaries',()=>{
  const item={type:'object',additionalProperties:false,properties:{a:{type:'integer'},z:{type:'string'}},
    required:['z'],oneOf:[{required:['a']},{not:{required:['a']}}],examples:[{a:1,z:'example'}]};
  const parameters={type:'object',properties:{list:{type:'array',items:item}}};
  const tool={name:'catalog',description:'Inert sample',parameters};
  for(const declaration of [{...tool,type:'function'},{name:tool.name,description:tool.description,input_schema:parameters},
    {type:'namespace',name:'test',tools:[{type:'function',...tool}]}]){
    const input={tools:[declaration]},copy=structuredClone(input);
    const wire=prepareToolGeneration(input);
    assert.deepEqual(wire,copy);
    assert.deepEqual(input,copy);
    assert.deepEqual(prepareToolGeneration(wire),wire);
  }
});

test('single-call controls for Responses and Anthropic preserve tool pairs and do not force calls',()=>{
  const fn={type:'function',name:'book',description:'Inert sample',parameters:schema};
  const responses={tools:[fn,{...fn,name:'other'}],input:[{type:'function_call_output',call_id:'1',output:'failed'}]};
  const r=focusToolCorrection(responses,'book') as any;
  assert.equal(r.parallel_tool_calls,false);
  assert.equal(createWireDiagnostics()(r)!.tool_constraints.parallel_disabled_requested,true);
  assert.deepEqual(r.input[0],responses.input[0]);assert.equal(responses.input.length,1);
  assert.equal(r.tools,responses.tools);assert.equal(r.input,responses.input);
  const a={tools:[{name:'book',input_schema:schema},{name:'other',input_schema:schema}],messages:[{role:'user',content:[{type:'tool_result',tool_use_id:'1',content:'failed'}]}]};
  const fixed=focusToolCorrection(a,'book') as any;
  assert.deepEqual(fixed.tool_choice,{type:'auto',disable_parallel_tool_use:true});
  assert.equal(fixed.messages.length,1);assert.equal(a.messages[0]!.content.length,1);
  assert.deepEqual(fixed.messages[0].content[0],a.messages[0]!.content[0]);
  assert.equal(fixed.tools,a.tools);assert.equal(fixed.messages,a.messages);
  assert.equal(focusToolCorrection(a,'revoked'),a);
});

test('branch guidance is derived from required sets and never inverts a negated pair',()=>{
  const make=(forbid:string[])=>{
    const parameters={type:'object',properties:{label:{type:'string'},id:{type:'number'},revision:{type:'number'}},
      oneOf:[
        {required:['label'],not:{anyOf:[{required:['id']},{required:['revision']}]}},
        {required:['id','revision'],not:{required:forbid}},
      ]};
    const fn={type:'function',name:'books',description:'Book catalogue',parameters};
    const body={tools:[fn,{name:'books2',input_schema:parameters,description:'Catalogue'}] as const};
    const wire=prepareToolGeneration(body) as typeof body;
    assert.deepEqual(wire.tools[0]!.parameters,parameters);
    assert.deepEqual(wire.tools[1]!.input_schema,parameters);
    return wire.tools.map(t=>t.description);
  };
  for(const text of make(['label']))assert.match(text,/必填 label，不传 id,revision.*必填 id,revision，不传 label/);
  for(const text of make(['label','revision']))assert.doesNotMatch(text,/分支只选/);
});

test('PI keeps the same catalogue and message prefix across new versions, rejection and recovery',async t=>{
  const {referenceReads}=await import('./reference-bindings.js');
  const executed:unknown[]=[],others:string[]=[];
  const tool=Object.assign(defineTool({name:'read_catalog',label:'Catalog',description:'Catalog',
    parameters:{type:'object',properties:{items:{type:'array',items:{type:'object',required:['ref'],
      properties:{ref:{type:'string'},version:{type:'integer'}}}}},required:['items']},
    async execute(_id,args){
      const coordinate={ref:'book:3',version:executed.length};
      executed.push(args);
      const items=[{...coordinate,read_receipt:{coordinate}}];
      return {content:[{type:'text',text:JSON.stringify({items})}],details:{}};
    },
  }),{[referenceReads]:true});
  const first={items:[{ref:'book:3'}]},zero={items:[{ref:'book:3',version:0}]},one={items:[{ref:'book:3',version:1}]};
  const result=await run(t,[tool,...localTools(others)],(_body,i)=>[
    replyCalls(call('unseen',tool.name,zero)),
    replyCalls(call('first',tool.name,first)),
    replyCalls(call('version0',tool.name,zero)),
    replyCalls(call('stale',tool.name,zero)),
    replyCalls(call('correct',tool.name,one)),done,
  ][i-1],{contextLayout:'stable-prefix-v8'});
  const declaration=result.requests[0].tools.find((t:any)=>t.function.name===tool.name);
  assert.equal(declaration.function.parameters.properties.items.items.anyOf,undefined);
  assertAppendOnly(result.requests);
  assert.equal(result.requests.length,6);
  assert.deepEqual(executed,[first,zero,one]);
  assert.deepEqual(others,[]);
  assert.deepEqual(result.receipts.map(m=>m.isError),[true,false,false,true,false]);
  for(const receipt of result.receipts.filter(m=>m.isError))
    assert.equal(JSON.parse((receipt.content[0] as any).text).executed,false);
});

test('strict sampling cannot collapse free-form maps to empty objects or require meaningful nullable inputs',()=>{
  for(const format of ['openai','openai-responses','anthropic']){
    const p={...profile,format};
    for(const property of [{type:'array',items:{type:'object'}},{type:'object',properties:{}},
      {type:['string','null']},{anyOf:[{type:'string'},{type:'null'}]}]){
      const parameters={type:'object',additionalProperties:false,properties:{metadata:property}};
      const fn=format==='anthropic'?{name:'catalog',input_schema:parameters}:{name:'catalog',parameters};
      const entry=format==='openai'?{type:'function',function:fn}:fn;
      const body={tools:[entry]};
      const wire=applyToolSampling(body,{...p,toolConstraints:capability(p)}) as any;
      const actual=wire.tools[0].function??wire.tools[0];
      assert.notEqual(actual.strict,true);
      assert.deepEqual(actual.parameters??actual.input_schema,parameters);
    }
  }
});

test('object-form arguments pass through the same validation, authorization and receipt path',async t=>{
  const authorized:string[]=[],executed:string[]=[];
  const tool=defineTool({name:'catalog',label:'Catalogue',description:'Inert fixture',parameters:schema,
    async execute(id,input){
      assert.deepEqual(input,{time:4,note:'Book A'});
      executed.push(id);
      return {content:[{type:'text',text:'OK'}],details:{}};
    }});
  const r=await run(t,[tool],(_body,i)=>i<3?{role:'assistant',content:null,tool_calls:[
    {id:'item'+i,type:'function',function:{name:tool.name,arguments:{time:i===1?'invalid':4,note:'Book A'}}},
  ]}:done,{guard:event=>{authorized.push(event.toolCallId);return {block:false};}});
  assert.deepEqual(authorized,['item2']);
  assert.deepEqual(executed,['item2']);
  assert.deepEqual(r.receipts.map(m=>[m.toolCallId,m.isError]),[['item1',true],['item2',false]]);
  assert.equal(JSON.parse((r.receipts[0]!.content[0] as {text:string}).text).executed,false);
});
