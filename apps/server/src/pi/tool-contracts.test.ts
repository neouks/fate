import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {defineTool,type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {runContext} from '../tools/context.js';
import type {Database} from '../db/index.js';
import {recordFactTool} from '../tools/graph.js';
import {contextGetTool,contextSearchTool} from '../tools/context-read.js';
import {effectiveToolDescription} from '../agent/tool-descriptions.js';
import {compactToolSchema} from '../agent/tool-declarations.js';
import {PREVIOUS_CONTEXT_ITEM_LIMIT_GUIDANCE} from '../tools/input-contracts.js';
import {prepareMcpArguments} from './mcp-arguments.js';
import {webAccessTools} from '../tools/web-access.js';
import {searchToolContract} from '../search/tool-contract.js';
import {searchSelection,type WebAccessConfig} from '../search/web-access-config.js';
import {buildModelSource} from './providerFromProfile.js';
import {AgentRunner} from './runner.js';

const ctx=runContext({} as Database,1,11,'worker');
const fact={summary:'Local sample is readable',evidence:'sample text',observation_type:'observed',
  scope:{tested:'local sample',not_tested:'other samples',limitations:'fixture'}};
const prepare=(tool:ToolDefinition,args:Record<string,unknown>)=>validateToolArguments(tool,{type:'toolCall',id:'fixture',name:tool.name,
  arguments:(tool.prepareArguments?.(args)??args) as never});

test('facts use a single explicit required shape and safely normalize legacy single records',()=>{
  const tool=recordFactTool(ctx),schema=tool.parameters as any;
  assert.deepEqual(schema.required,['facts']);assert.equal(schema.oneOf,undefined);
  assert.deepEqual(schema.properties.facts.items.required,['summary','evidence','scope','observation_type']);
  assert.deepEqual(prepare(tool,{facts:[fact]}),{facts:[fact]});
  assert.deepEqual(prepare(tool,fact),{facts:[fact]});
  assert.deepEqual(prepare(tool,{...fact,asset_ids:'[1]'}),{facts:[{...fact,asset_ids:[1]}]});
  assert.deepEqual(prepare(tool,{facts:JSON.stringify([fact])}),{facts:[fact]});
  const {summary,...missing}=fact;
  for(const args of [missing,{facts:[missing]},{...fact,summary:' '},{facts:[]},{facts:[fact],summary:'mixed'},
    {...fact,unexpected:'preserve and reject'},{facts:Array(21).fill(fact)}])assert.throws(()=>prepare(tool,args));
  assert.equal(Object.hasOwn(missing,'summary'),false);
});

test('schema validation cannot silently turn invalid JSON values into facts or paging options',()=>{
  const save=recordFactTool(ctx),read=contextGetTool(ctx);
  for(const fields of [{summary:123},{evidence:false},{scope:{...fact.scope,tested:0}},{asset_ids:[true]}]){
    assert.throws(()=>prepare(save,{facts:[{...fact,...fields}]}));
    assert.throws(()=>prepare(save,{...fact,...fields}));
  }
  assert.throws(()=>prepare(save,{facts:fact}));
  for(const bad of [{max_chars:true},{max_char:2000},{offset:1.5},{offset:'0'}])
    assert.throws(()=>prepare(read,{items:[{ref:'node:1',...bad}]}));
  assert.throws(()=>prepare(read,{items:[{ref:'node:1'}],max_char:2000}));
  assert.deepEqual(prepare(read,{items:[{ref:'node:1',offset:null}]}),{items:[{ref:'node:1'}]});
});

test('mandatory contracts supersede exact old suffixes and survive custom descriptions',()=>{
  const oldFact='业务约定。单条传 summary 等顶层字段；独立结论批量只传 facts 数组，不混用。 Worker 每条事实必填非空 evidence；不得提交历史压缩占位符或猜测的保存编号。';
  const description=effectiveToolDescription('record_fact','',oldFact).description;
  assert.match(description,/业务约定/);assert.match(description,/每项必填非空 summary/);assert.doesNotMatch(description,/单条传 summary 等顶层/);
  const read=effectiveToolDescription('context_get','','自定义业务说明。 '+PREVIOUS_CONTEXT_ITEM_LIMIT_GUIDANCE).description;
  assert.match(read,/自定义业务说明/);assert.match(read,/对所有引用均可用/);assert.doesNotMatch(read,/禁止传此字段/);
  assert.match(read,/current_page/);assert.match(read,/traffic_index/);
  assert.equal(effectiveToolDescription('context_get','',read).description,read);
});

test('MCP honors required scalar defaults without repairing malformed or missing semantic arguments',()=>{
  const original=defineTool({name:'mcp__fixture__requests',label:'Fixture',description:'No I/O',
    parameters:{type:'object',additionalProperties:false,properties:{filter:{type:'string'},static:{type:'boolean',default:false},
      time:{type:'number'},nested:{type:'object',properties:{enabled:{type:'boolean',default:true}},required:['enabled']}},required:['static']},
    async execute(){throw new Error('Must not execute');}});
  const tool=prepareMcpArguments(original),args={filter:'/data/',nested:{}};
  assert.deepEqual(prepare(tool,args),{...args,static:false,nested:{enabled:true}});
  assert.deepEqual(args,{filter:'/data/',nested:{}});assert.equal(original.prepareArguments,undefined);
  assert.equal(prepare(tool,{static:true}).static,true);
  assert.throws(()=>prepare(tool,{time:'time" : 4'}));
  const noDefault=prepareMcpArguments({...original,parameters:{type:'object',properties:{summary:{type:'string'}},required:['summary']}});
  assert.throws(()=>prepare(noDefault,{}));
  for(const value of [null,0,1,'false'])assert.throws(()=>prepare(tool,{static:value}),/static.*boolean/);
  assert.equal(prepareMcpArguments({...original,name:'local'}).prepareArguments,undefined);
});

test('search declaration uses enabled and configured providers and leaves runtime checks live',()=>{
  const config:WebAccessConfig={sources:['exa','brave','duckduckgo'],default_source:'auto',keys:{},searxng_url:'',proxy:''};
  const original=webAccessTools(ctx).find(t=>t.name==='web_search')!;
  const tool=searchToolContract(original,config);
  for(const provider of [undefined,'exa','duckduckgo','auto','all','exa, duckduckgo']){
    const args={query:'sample',...(provider?{provider}:{})};assert.doesNotThrow(()=>prepare(tool,args));
    assert.doesNotThrow(()=>searchSelection(config,provider));
  }
  for(const provider of ['brave','tavily','exa,brave'])assert.throws(()=>prepare(tool,{query:'sample',provider}));
  assert.doesNotMatch((tool.parameters as any).properties.provider.description,/brave/);
  assert.match((original.parameters as any).properties.provider.description,/brave/);
  assert.throws(()=>searchSelection({...config,sources:['duckduckgo']},'exa'),/当前可用：duckduckgo/);
});

test('actual OpenAI and Anthropic requests preserve current domain contracts',async()=>{
  const tools=[contextGetTool(ctx),contextSearchTool({...ctx,intentID:2}),recordFactTool(ctx)].map(compactToolSchema);
  for(const format of ['openai','anthropic'] as const){
    const requests:any[]=[];
    const fetcher:typeof fetch=async(input,init)=>{
      const request=new Request(input,init);requests.push(await request.json());
      return Response.json(format==='openai'?{id:'fixture',object:'chat.completion',created:0,model:'fixture',
        choices:[{index:0,message:{role:'assistant',content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}:
        {id:'fixture',type:'message',role:'assistant',model:'fixture',content:[{type:'text',text:'OK'}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:1,output_tokens:1}});
    };
    const source=await buildModelSource({id:0,name:'fixture',model:'fixture',baseURL:'https://example.invalid',apiKey:'fixture',format,contextWindowK:32,maxTokens:512,streaming:false});
    const result=await source.modelRuntime.completeSimple(source.model,{tools,messages:[{role:'user',content:'Check contracts',timestamp:0}]},{fetch:fetcher,maxTokens:64});
    assert.equal(result.stopReason,'stop',result.errorMessage);assert.equal(requests.length,1);
    for(const tool of tools){
      const wire=requests[0].tools.find((t:any)=>(t.function??t).name===tool.name);
      const actual=(wire.function??wire).parameters??wire.input_schema;
      assert.deepEqual(actual,tool.parameters);
      if(tool.name==='context_get'){
        assert.match((wire.function??wire).description,/version_changed.*current_page/);
        assert.match((wire.function??wire).description,/traffic_index.*request_ref.*response_ref/);
        assert.match(actual.properties.items.items.properties.version.description,/0 是实际版本/);
        const args={items:[{ref:'traffic:fixture:response:packet',max_chars:4000}]};
        assert.doesNotThrow(()=>prepare({...tool,parameters:actual},args));
      }else if(tool.name==='context_search'){
        const wireTool={...tool,parameters:actual};
        assert.match(actual.properties.source.description,/operations 允许/);
        assert.match(actual.properties.intent_id.description,/宿主绑定到当前意图/);
        assert.doesNotThrow(()=>prepare(wireTool,{source:'operations',limit:5}));
        assert.throws(()=>prepare(wireTool,{source:'operations',types:['activity'],intent_id:3}));
        assert.throws(()=>tool.prepareArguments?.({source:'operations',intent_id:3}),/只能读取自己的操作记录/);
      }else assert.doesNotThrow(()=>prepare({...tool,parameters:actual},{facts:[fact]}));
    }
  }
});

test('native PI MCP registration supplies server defaults before validation and execution',{timeout:20000},async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'fate-mcp-contract-'));
  const script=path.join(dir,'fixture.mjs');
  writeFileSync(script,`import {createInterface} from 'node:readline';
const lines=createInterface({input:process.stdin});
for await(const line of lines){const m=JSON.parse(line);if(m.id===undefined)continue;let result;
if(m.method==='initialize')result={protocolVersion:'2024-11-05',serverInfo:{name:'fixture',version:'1'},capabilities:{tools:{}}};
else if(m.method==='tools/list')result={tools:[{name:'requests',description:'Local fixture, no browser',inputSchema:{type:'object',properties:{filter:{type:'string'},static:{type:'boolean',default:false}},required:['static'],additionalProperties:false}}]};
else if(m.method==='tools/call')result={content:[{type:'text',text:JSON.stringify(m.params.arguments)}],isError:m.params.arguments.static!==false};
else result={};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');}
`);
  const requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const call=requests.length===1;
    const message=call?{role:'assistant',content:null,tool_calls:[{id:'default-call',type:'function',function:{name:'mcp__fixture__requests',arguments:JSON.stringify({filter:'/data/'})}}]}:{role:'assistant',content:'Done'};
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:0,model:'fixture',
      choices:[{index:0,message,finish_reason:call?'tool_calls':'stop'}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true});});
  const source=await buildModelSource({id:0,name:'fixture',model:'fixture',apiKey:'fixture',baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,format:'openai',contextWindowK:32,maxTokens:512,streaming:false});
  const runner=await AgentRunner.create({...source,cwd:dir,agentDir:dir,inMemory:true,nativeMinimal:true,stopOnFinalResponse:true,
    systemPrompt:'Local fixture',maxTurns:3,maxDurationMs:15000,signal:new AbortController().signal,
    toolAllowlist:['mcp__fixture__requests'],mcpEntries:[{name:'fixture',config:{command:process.execPath,args:[script],exposure:'direct'}}]});
  try{
    const result=await runner.prompt('Read fixture');assert.equal(result.stopReason,'completed',JSON.stringify(result));
    const receipts=runner.sessionEntries.flatMap(e=>e.type==='message'&&e.message.role==='toolResult'?[e.message]:[]);
    assert.equal(receipts.length,1);assert.equal(receipts[0]!.isError,false,JSON.stringify(receipts[0]));
    assert.match(JSON.stringify(receipts[0]),/static/);assert.match(JSON.stringify(receipts[0]),/false/);assert.equal(requests.length,2);
  }finally{await runner.dispose();}
});
