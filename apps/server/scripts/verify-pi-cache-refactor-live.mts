import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pg from 'pg';
import {SessionManager,type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {systemRolePrompt} from '../src/agent/prompts.js';
import {CONTEXT_LAYOUT_VERSION} from '../src/agent/prompt-context.js';
import {toolLoadout} from '../src/agent/tool-loading.js';
import {Database} from '../src/db/index.js';
import {postgresDSN} from '../src/config/index.js';
import {buildModelSource} from '../src/pi/providerFromProfile.js';
import {AgentRunner} from '../src/pi/runner.js';
import {createWireDiagnostics} from '../src/pi/wire-diagnostics.js';

const profileID=Number(process.argv[2]);
const coldProvider=process.argv.includes('--cold-provider');
assert(Number.isSafeInteger(profileID)&&profileID>0,'Pass a configured official DeepSeek profile ID');
const pool=new pg.Pool({connectionString:postgresDSN().dsn,options:'-c default_transaction_read_only=on -c statement_timeout=5000'});
const profile=await new Database(pool).platform().profileByID(profileID).finally(()=>pool.end());
assert(profile&&new URL(profile.baseURL).origin==='https://api.deepseek.com'&&profile.format==='openai'&&profile.model==='deepseek-flash');

const source=await buildModelSource({...profile,maxTokens:2048});
const root=await mkdtemp(join(tmpdir(),'fate-live-refactor-'));
const signal=AbortSignal.timeout(240_000);
const role='planner';
const prompts={platform:()=>({getAgentByKey:async()=>null})} as unknown as Database;
const system=await systemRolePrompt(prompts,role,{Goal:'核对合成库存数据'})+
  '\n本次只核对合成数据。lookup 查询必须读取本地 fixture_lookup，尚未声明时先用 tool_search 精确加载。direct 查询只使用用户提供的数字，不调用工具。以最新查询为准。历史核对记录供审计，只回答最新查询。最终输出严格为 JSON {"quantity":整数}，不输出其他字段或解释。';
const ledger=Array.from({length:40},(_,i)=>({
  key:`INV-${100+i}`,quantity:(i*37)%91+1,owner:['西区库房','东区库房','展厅'][i%3],
  state:['available','reserved','in_transit'][i%3],
  confirmed:`2026-11-${String(i%24+1).padStart(2,'0')}`,
}));
const steps=[
  {phase:'cold',indices:[0]},
  {phase:'warm',indices:[1,2,-3,-4,5,6,7,8,9]},
  {phase:'fork',indices:[10]},
  {phase:'after_compaction',indices:[11,12,-13,-14,15,16,17,18,19,20,21,22,23,24]},
];
type Row={arm:string;phase:string;input:number;cache_read:number;cache_miss:number;output:number;reasoning:number|null;ms:number};
const rows:Row[]=[];
const diagnostics:unknown[]=[];
type ResultCounts={checked:number;lookup:number;search:number;clocksMs:number;invalid:Array<{phase:string;index:number;reason:string}>};
const results:Record<string,ResultCounts>={};
let requests=0;

async function arm(optimized:boolean){
  const name=optimized?'refactor':'v3';
  // Isolate each provider prefix without adding requests or reusing a primed arm.
  const systemPrompt=coldProvider?`本次合成核验批次 ${randomUUID()}\n${system}`:system;
  const time=performance.now();
  const file=join(root,name+'.jsonl');
  const resultsForArm:ResultCounts=results[name]={checked:0,lookup:0,search:0,clocksMs:0,invalid:[]};
  const receipts=new Map<string,string>();
  let phase='',revision=0,started=0;
  const measureWire=createWireDiagnostics();
  const tool:ToolDefinition={
    name:'fixture_lookup',label:'Read synthetic inventory',
    description:'Read one inventory record. Quantity is the available unit count. Owner, state and confirmation date identify the source record.',
    parameters:{type:'object',properties:{key:{type:'string',pattern:'^INV-1[0-3][0-9]$'}},required:['key'],additionalProperties:false},
    execute:async(_id,args)=>{
      const entry=ledger.find(record=>record.key===(args as {key:string}).key);
      assert(entry);
      resultsForArm.lookup++;
      return {content:[{type:'text',text:JSON.stringify(entry)}],details:{}};
    },
  };
  const loadout=toolLoadout(role,{customTools:[tool],toolAllowlist:[tool.name]});
  async function open(sessionFile:string){
    return AgentRunner.create({
      ...source,...loadout,cwd:root,agentDir:root,resumeSessionPath:sessionFile,signal,systemPrompt,
      contextLayout:optimized?CONTEXT_LAYOUT_VERSION:'stable-prefix-v3',
      platform:{role,taskID:0,policy:{version:'domain-v1',compaction:'native',mcpLoading:'lazy'}},
      toolLoading:{...loadout.toolLoading,...(optimized?{}:{idleToolRequests:2})},
      compactionSettings:{keepRecentTokens:600},summaryTargetTokens:2048,
      compactionInstructions:'保留合成库存核对的目标、尚未处理的记录引用和读取进度。已核对的记录只保留引用，不抄库存明细。',
      boundaryContext:async()=>JSON.stringify({revision,verified_total:resultsForArm.checked,
        ...(optimized?{}:{recent_records:ledger.slice(Math.max(0,revision-6),revision)})}),
      // The v3 path replaced previous final blocks with host receipts on demand.
      projectMessages:optimized?undefined:messages=>messages.map(message=>{
        if(message.role!=='assistant'||message.content.some(block=>block.type==='toolCall'))return message;
        const receipt=receipts.get(JSON.stringify(message));
        return receipt?{...message,content:[{type:'text' as const,text:receipt}]}:message;
      }),
      extensionFactories:[api=>{
        api.on('before_provider_request',event=>{
          diagnostics.push({arm:name,phase,wire:measureWire(event.payload)});
        });
      }],
      onRequestSize:()=>{
        if(++requests>128)throw new Error('Fixture request cap reached');
        started=performance.now();
      },
      onActivity:event=>{
        if(event.kind==='tool_start'&&event.toolName==='tool_search')resultsForArm.search++;
        if(event.kind==='usage'&&phase==='compaction'){
          rows.push({arm:name,phase,input:event.input+event.cacheRead+event.cacheWrite,cache_read:event.cacheRead,
            cache_miss:event.input+event.cacheWrite,output:event.output,reasoning:null,ms:Math.round(performance.now()-started)});
        }
        if(event.kind!=='assistant_message_end'||event.isThinking||!event.response)return;
        assert(['stop','toolUse'].includes(event.response.stop_reason),'Fixture response was incomplete');
        const {input,cacheRead,cacheWrite,output,reasoning}=event.response.usage as typeof event.response.usage&{reasoning?:number};
        rows.push({arm:name,phase,input:input+cacheRead+cacheWrite,cache_read:cacheRead,cache_miss:input+cacheWrite,
          output,reasoning:reasoning??null,ms:Math.round(performance.now()-started)});
      },
    });
  }
  async function verify(runner:AgentRunner,index:number){
    const entry=ledger[Math.abs(index)]!;
    revision++;
    const prior=resultsForArm.lookup;
    const query=index<0?{query:'direct',quantity:entry.quantity}:{query:'lookup',key:entry.key};
    const result=await runner.prompt(JSON.stringify(query)+'\n返回 JSON {"quantity":整数}');
    assert.equal(result.stopReason,'completed');
    let validAnswer=true;
    try{assert.deepEqual(JSON.parse(result.lastAssistantText??'null'),{quantity:entry.quantity});}
    catch{validAnswer=false;resultsForArm.invalid.push({phase,index,reason:'JSON shape or quantity mismatch'});}
    const validLookup=resultsForArm.lookup-prior===(index<0?0:1);
    if(!validLookup)resultsForArm.invalid.push({phase,index,reason:'Unexpected tool execution count'});
    if(validAnswer&&validLookup)resultsForArm.checked++;
    const receipt=JSON.stringify({archive_ref:`inventory:${entry.key}`,review_status:'checked'});
    if(optimized)await runner.appendContextOnce(`fixture-receipt:${revision}`,receipt);
    else{
      const final=runner.sessionEntries.findLast(e=>e.type==='message'&&e.message.role==='assistant');
      assert(final?.type==='message');
      receipts.set(JSON.stringify(final.message),receipt);
    }
  }
  for(const step of steps){
    if(step.phase==='after_compaction'){
      phase='compaction';
      const runner=await open(file);
      try{
        await runner.compact();
        assert.equal(runner.compactionDiagnostics.completed,1);
      }finally{await runner.dispose();}
    }
    phase=step.phase;
    for(const index of step.indices){
      const sessionFile=phase==='fork'?SessionManager.forkFrom(file,root,root).getSessionFile()!:file;
      const runner=await open(sessionFile);
      try{await verify(runner,index);}finally{await runner.dispose();}
    }
  }
  resultsForArm.clocksMs=Math.round(performance.now()-time);
}

function rollup(name:string,phase?:string){
  const selected=rows.filter(row=>row.arm===name&&(!phase||row.phase===phase));
  const sum=(field:'input'|'cache_read'|'cache_miss'|'output'|'ms')=>selected.reduce((total,row)=>total+row[field],0);
  const input=sum('input'),cache_read=sum('cache_read'),cache_miss=sum('cache_miss'),output=sum('output');
  const estimated_cny=(2*cache_miss+0.04*cache_read+8*output)/1_000_000;
  return {arm:name,phase:phase??'entire_workload',requests:selected.length,input,cache_read,cache_miss,output,
    cache_pct:input?100*cache_read/input:null,estimated_cny,
    ...(phase?{}:{estimated_cny_per_checked:estimated_cny/(results[name]?.checked??1)}),request_ms:sum('ms')};
}

try{
  for(const optimized of [false,true]){
    await arm(optimized);
    console.error(JSON.stringify(rollup(optimized?'refactor':'v3')));
  }
  assert.equal(requests,rows.length,'The rollup must include every model request');
  console.log(JSON.stringify({model:profile.model,thinking:source.thinkingLevel,cold_provider:coldProvider,physical_requests:requests,results,
    pricing_cny_per_million:{cache_miss:2,cache_read:0.04,output:8},
    rollups:['v3','refactor'].flatMap(name=>[rollup(name),...['cold','warm','fork','compaction','after_compaction'].map(phase=>rollup(name,phase))]),
    requests:rows,wire:diagnostics},null,2));
}finally{
  await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
