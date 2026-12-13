import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {AgentRunner,type RunnerActivity,type AgentRunnerOptions} from './runner.js';
import {buildModelSource} from './providerFromProfile.js';
import {NATIVE_NESTED_TOOL_ACTIVITY,nativeNestedToolActivity} from './native-activity.js';

async function fixture(t:import('node:test').TestContext,options:{
  stateless?:boolean;resources?:boolean;invalidDiscovery?:boolean;badSchema?:boolean;
  protocol?:string;exposure?:string;enabled?:boolean;code?:string;revoke?:boolean;allowlist?:string[];nativeAudit?:boolean;
}){
  const root=await mkdtemp(path.join(tmpdir(),'fate-native-mcp-'));
  const requests:any[]=[],activities:RunnerActivity[]=[],guards:string[]=[],executions:string[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const call=requests.length===1&&options.code;
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:1,model:'fixture',choices:[{index:0,
      message:{role:'assistant',content:call?null:'done',...(call?{tool_calls:[{id:'script_call',type:'function',function:{name:'codemode',arguments:JSON.stringify({code:options.code})}}]}:{})},
      finish_reason:call?'tool_calls':'stop'}],usage:{prompt_tokens:10,completion_tokens:1,total_tokens:11}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  let runner:AgentRunner|undefined;
  t.after(async()=>{
    try{await runner?.dispose();}
    finally{
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      await rm(root,{recursive:true,force:true});
    }
  });
  const source=await buildModelSource({id:1,name:'fixture',model:'fixture',baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiKey:'fixture',streaming:false,thinkingType:'disabled',contextWindowK:128,maxTokens:512});
  const script=`const opts=${JSON.stringify(options)};require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const m=JSON.parse(line);if(m.id==null)return;
    const capabilities=opts.resources?{resources:{}}:{tools:{}};
    let result={};
    if(m.method==='initialize'){
      if(opts.stateless){console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'Use server/discover'}}));return;}
      result={protocolVersion:'2024-11-05',capabilities,serverInfo:{name:'fixture',version:'1'}};
    }else if(m.method==='server/discover')result=opts.invalidDiscovery?{supportedVersions:['invalid'],capabilities}:{supportedVersions:['2026-07-28'],capabilities};
    else if(m.method==='tools/list')result={tools:[{name:'lookup',description:'Read fixture',inputSchema:{type:'object',properties:opts.badSchema?{'$vectorSearch':{type:'string'}}:{}}},
      {name:'hidden',description:'Forbidden fixture',inputSchema:{type:'object',properties:{}}}]};
    else if(m.method==='tools/call')result={content:[{type:'text',text:JSON.stringify({called:m.params.name,args:m.params.arguments})}]};
    else if(m.method==='resources/list')result={resources:[]};
    console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
  });`;
  const resourceOwners=new Map<string,{server:string;tool:string}>();
  const opts:AgentRunnerOptions={...source,cwd:root,agentDir:path.join(root,'agent'),inMemory:!options.nativeAudit,
    sessionDir:path.join(root,'sessions'),...(options.nativeAudit?{nativeActivityRuntime:'fixture-runtime'}:{}),systemPrompt:'Use only authorized fixture tools.',
    toolAllowlist:options.allowlist??['mcp__*'],customTools:[],maxTurns:4,resourceOwners,
    mcpEntries:[{name:'fixture',config:{command:process.execPath,args:['-e',script],exposure:options.exposure??'direct',toolExposure:{hidden:'hidden'},
      ...(options.protocol?{protocol:options.protocol}:{}),enabled:options.enabled??true}}],
    mcpGuard:async(_server,method,name)=>{if(method==='tools/call'){guards.push(name??'');if(options.revoke)throw new Error('fixture binding revoked');}},
    guard:async event=>{guards.push(`host:${event.toolName}`);},
    wrapExecutionTool:tool=>({...tool,async execute(...args){executions.push(tool.name);return tool.execute(...args);}}),
    onActivity:activity=>{activities.push(activity);}};
  runner=await AgentRunner.create(opts);
  return {runner,requests,activities,guards,executions};
}

for(const protocol of ['auto','2026-07-28'])test(`native stateless resource-only MCP is ready (${protocol})`,{timeout:15_000},async t=>{
  const f=await fixture(t,{stateless:true,resources:true,protocol});
  await f.runner.prompt('Read resources.');
  assert.equal(f.requests.length,1);
  assert.ok(f.requests[0].tools.some((t:any)=>t.function.name==='list_mcp_resources'));
  assert.ok(!f.requests[0].tools.some((t:any)=>t.function.name==='codemode'));
});

test('invalid stateless discovery is still blocked before model requests',{timeout:15_000},async t=>{
  const f=await fixture(t,{stateless:true,resources:true,protocol:'2026-07-28',invalidDiscovery:true});
  await assert.rejects(f.runner.prompt('Read.'),/MCP 初始化未完成或不可用/);
  assert.equal(f.requests.length,0);
});

test('ordinary direct MCP tools keep direct calls without an extra script tool',{timeout:15_000},async t=>{
  const f=await fixture(t,{});await f.runner.prompt('Read.');
  assert.ok(f.requests[0].tools.some((t:any)=>t.function.name==='mcp__fixture__lookup'));
  assert.ok(!f.requests[0].tools.some((t:any)=>['codemode','mcp__fixture__hidden'].includes(t.function.name)));
});

test('disabled MCP bindings do not block an unrelated model request',{timeout:15_000},async t=>{
  const f=await fixture(t,{enabled:false});await f.runner.prompt('Read.');assert.equal(f.requests.length,1);
});

test('PI schema fallback is callable through native codemode with Fate guards and receipts',{timeout:20_000},async t=>{
  const f=await fixture(t,{badSchema:true,nativeAudit:true,code:'text(await api("mcp__fixture")); text(await tools.MCP__fixture__lookup({"$vectorSearch":"needle"}));'});
  await f.runner.prompt('Read.');
  const names=f.requests[0].tools.map((t:any)=>t.function.name);
  assert.ok(names.includes('codemode'));assert.ok(!names.includes('mcp__fixture__lookup'));assert.ok(!names.includes('mcp__fixture__hidden'));
  const endings=f.activities.filter((a):a is Extract<RunnerActivity,{kind:'tool_end'}>=>a.kind==='tool_end');
  const result=endings.find(a=>a.toolName==='codemode');
  assert.ok(result);assert.equal(result.isError,false,result.text);assert.match(result.text??'',/needle/);
  assert.ok(f.guards.includes('lookup'));assert.ok(f.guards.includes('host:mcp__fixture__lookup'));
  assert.equal(f.executions.filter(n=>n==='mcp__fixture__lookup').length,1);
  assert.ok(f.activities.some(a=>a.kind==='tool_start'&&a.toolName==='mcp__fixture__lookup'));
  assert.ok(endings.some(a=>a.toolName==='mcp__fixture__lookup'&&!a.isError));
  const entries=f.runner.sessionEntries.filter(e=>e.type==='custom'&&e.customType===NATIVE_NESTED_TOOL_ACTIVITY);
  assert.equal(entries.length,2,'nested start and result survive in native storage outside model context');
  const parent=f.runner.messages.find((m:any)=>m.role==='assistant'&&m.content.some((b:any)=>b.type==='toolCall'&&b.id==='script_call'));
  for(const entry of entries){
    const data=(entry as any).data;
    assert.deepEqual(nativeNestedToolActivity(data,parent,'fixture-runtime',1),data.activity);
    assert.throws(()=>nativeNestedToolActivity({...data,parent_tool_call_id:'unrelated'},parent,'fixture-runtime',1));
    assert.throws(()=>nativeNestedToolActivity(data,parent,'other-runtime',1));
  }
});

test('native nested calls obey revoked MCP bindings',{timeout:20_000},async t=>{
  const f=await fixture(t,{badSchema:true,revoke:true,code:'text(await tools.mcp__fixture__lookup({"$vectorSearch":"needle"}));'});
  await f.runner.prompt('Read.');
  assert.ok(f.activities.some(a=>a.kind==='tool_end'&&a.toolName==='codemode'&&a.isError&&/revoked/.test(a.text??'')));
  assert.equal(f.executions.filter(n=>n==='mcp__fixture__lookup').length,0);
});

test('native scripts cannot reach hidden MCP tools',{timeout:20_000},async t=>{
  const f=await fixture(t,{badSchema:true,code:'text(await tools.mcp__fixture__hidden({}));'});
  await f.runner.prompt('Read.');
  assert.ok(f.activities.some(a=>a.kind==='tool_end'&&a.toolName==='codemode'&&a.isError));
  assert.ok(!f.executions.includes('mcp__fixture__hidden'));
});

test('a session without MCP tool grants does not expose codemode',{timeout:15_000},async t=>{
  const f=await fixture(t,{badSchema:true,allowlist:[]});await f.runner.prompt('Read.');
  assert.ok(!(f.requests[0].tools??[]).some((t:any)=>t.function.name==='codemode'));
});
