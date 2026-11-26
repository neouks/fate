/** Bounded, real-provider verification. All executions use local synthetic data.
 * Reads profile/role/tool configuration; never reads task bodies or writes the DB. */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile,appendFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pg from 'pg';
import {SessionManager,type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {Database} from '../src/db/index.js';
import {postgresDSN} from '../src/config/index.js';
import {systemRolePrompt} from '../src/agent/prompts.js';
import {applyToolBindings} from '../src/agent/tool-bindings.js';
import {nativeToolDefinitions} from '../src/agent/native-tools.js';
import {prepareToolLoading} from '../src/agent/tool-loading.js';
import {workerTools,runContext} from '../src/tools/index.js';
import {AgentRunner} from '../src/pi/runner.js';
import {buildModelSource} from '../src/pi/providerFromProfile.js';
import {createWireDiagnostics} from '../src/pi/wire-diagnostics.js';

const profileID=Number(process.argv[2]),outputFile=process.argv[3];
const arms:('v5'|'v7')[]=process.argv[4]==='v7'?['v7']:['v5','v7'];
assert(Number.isSafeInteger(profileID)&&profileID>0&&outputFile,'Usage: tsx scripts/verify-pi-worker-cache-live.mts PROFILE_ID OUTPUT_JSON');
const pool=new pg.Pool({connectionString:postgresDSN().dsn,options:'-c default_transaction_read_only=on -c statement_timeout=5000'});
const db=new Database(pool),root=await mkdtemp(join(tmpdir(),'fate-worker-kv-'));
type Row={arm:string;worker:number;phase:string;input:number;hit:number;miss:number;output:number;ms:number};
const rows:Row[]=[],wire:unknown[]=[],answers:unknown[]=[];
let physical=0,executions=0,unexpectedTools=0;
try{
  const profile=await db.platform().profileByID(profileID);
  assert(profile?.model==='deepseek-flash'&&new URL(profile.baseURL).origin==='https://api.deepseek.com');
  const rolePrompt=await systemRolePrompt(db,'worker');
  const configured=await applyToolBindings(db,'worker',[...workerTools(runContext(db,1,1,'worker')), ...nativeToolDefinitions(root)]);
  const loading=await prepareToolLoading(db,'worker',{customTools:configured,toolAllowlist:configured.map(t=>t.name)},await db.platform().getSetting('pi_builtin_loading')==='direct');
  await pool.end();
  const resident=loading.customTools.filter(t=>loading.toolLoading.initialActive.includes(t.name));
  // Keep the production resident schemas, but replace every executor. The only
  // permitted execution is fixture_lookup, whose body reads this array.
  const guarded=resident.map(tool=>({...tool,execute:async()=>{unexpectedTools++;throw new Error('Only fixture_lookup is permitted in this local verification');}}));
  const source=await buildModelSource({...profile,maxTokens:4096});
  const signal=AbortSignal.timeout(600_000);
  const inventory=Array.from({length:24},(_,i)=>({key:`INV-${100+i}`,quantity:(i*37)%91+1,
    warehouse:['东库','西库','展厅'][i%3],unit:'件',batch:`B-${i+1}`,status:['available','reserved','in_transit'][i%3]}));
  const common='【合成库存核验任务；只处理本地 fixture 数据】\n'+
    '每次读取最新查询指定的库存记录，必须用 fixture_lookup 查该 key 的数量。工具返回值是本次核验的依据。只返回 JSON {"quantity":整数}，无解释、无其他字段。禁止调用其余工具。\n'+
    '任务共有以下 24 条独立记录；状态、仓区与批次用于核对来源，不代表当前可用数量，数量必须查询。\n'+
    JSON.stringify(inventory.map(({quantity,...record})=>record));
  const aggregate=(arm:string,phase?:string)=>{
    const selected=rows.filter(r=>r.arm===arm&&(!phase||r.phase===phase));
    const sum=(key:'input'|'hit'|'miss'|'output')=>selected.reduce((n,r)=>n+r[key],0);
    const input=sum('input'),hit=sum('hit'),miss=sum('miss'),output=sum('output');
    return {arm,phase:phase??'all_including_cold_fork_compaction',requests:selected.length,input,hit,miss,output,
      hit_pct:input?100*hit/input:null,estimated_cny:(2*miss+0.04*hit+8*output)/1e6};
  };
  for(const arm of arms){
    // Each arm starts cold, each sibling shares the arm's exact prefix. No warming requests.
    const systemPrompt=`合成核验批次 ${randomUUID()}。\n${rolePrompt}\n${common.split('\n')[1]}`;
    let worker=0,phase='',started=0,currentKey='',state='';
    const lookup:ToolDefinition={name:'fixture_lookup',label:'Local inventory',description:'Read exactly one synthetic inventory record by key.',
      parameters:{type:'object',properties:{key:{type:'string'}},required:['key'],additionalProperties:false},
      execute:async(_id,args)=>{
        assert.equal(args.key,currentKey);const record=inventory.find(r=>r.key===args.key);assert(record);executions++;
        return {content:[{type:'text',text:JSON.stringify(record)}],details:{}};
      }};
    const open=async(file:string)=>{
      const diagnose=createWireDiagnostics();
      const assignment='【当前意图】\n'+JSON.stringify({intent_id:worker+1,summary:`第 ${worker+1} 组的逐条库存查询服务`,
        contract:{goal:'每次仅处理用户本条消息指定的一个 key；不能自行遍历组内其他记录。',acceptance:['当前 key 查询成功后返回 quantity JSON；等待下一条用户消息，不自动继续其他 key。']}});
      return AgentRunner.create({...source,cwd:join(root,arm,`worker-${worker}`),agentDir:root,resumeSessionPath:file,signal,
        systemPrompt,maxTurns:32,maxDurationMs:120_000,customTools:[...guarded,lookup],toolAllowlist:[...guarded.map(t=>t.name),lookup.name],
        contextLayout:arm==='v7'?'stable-prefix-v7':'stable-prefix-v5',
        ...(arm==='v7'?{contextPrefix:async()=>common,assignmentContext:assignment,persistBoundaryContext:true}:{}),
        boundaryContext:async()=>(arm==='v5'?common+'\n'+assignment+'\n':'')+state,
        platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native',mcpLoading:'direct'}},
        summaryTargetTokens:1024,compactionSettings:{keepRecentTokens:256},
        extensionFactories:[api=>{api.on('before_provider_request',event=>{wire.push({arm,worker,phase,...diagnose(event.payload)});});}],
        onRequestSize:()=>{assert(++physical<=128,'Physical request cap');started=performance.now();},
        onActivity:async event=>{
          if(event.kind==='tool_start'||event.kind==='tool_end')await appendFile(outputFile+'.tools.jsonl',JSON.stringify(event)+'\n');
          const u=event.kind==='usage'&&phase==='compaction'?event:event.kind==='assistant_message_end'&&!event.isThinking?event.response?.usage:undefined;
          if(!u)return;
          const row={arm,worker,phase,input:u.input+u.cacheRead+u.cacheWrite,hit:u.cacheRead,miss:u.input+u.cacheWrite,output:u.output,ms:Math.round(performance.now()-started)};
          rows.push(row);
          await appendFile(outputFile+'.jsonl',JSON.stringify(row)+'\n');
        },
      });
    };
    const verify=async(runner:AgentRunner,index:number)=>{
      const record=inventory[index]!;currentKey=record.key;const before=executions;
      const result=await runner.prompt(JSON.stringify({query:'lookup',key:record.key})+'\n本轮只查上述单个 key，不处理其他记录。查询成功后只返回 {"quantity":整数}。');
      assert.equal(result.stopReason,'completed');
      if(!['fork','after_compaction'].includes(phase))assert(executions-before>=1,'A new record requires a lookup');
      assert.deepEqual(JSON.parse(result.lastAssistantText??'null'),{quantity:record.quantity});
      answers.push({arm,worker,phase,key:record.key,lookup_calls:executions-before,valid:true});
    };
    for(worker=0;worker<4;worker++){
      state=JSON.stringify({stopped_acceptance:[],hint:'每轮只处理最新用户消息中的单个 key；不要自动查询其他记录。'});
      const file=join(root,`${arm}-${worker}.jsonl`);
      let runner=await open(file);
      try{
        for(let round=0;round<6;round++){
          phase=round===0?(worker===0?'cold':'sibling_start'):'steady';
          if(round===3)state=JSON.stringify({stopped_acceptance:[],hint:'后续结果只引用当前查询记录；已处理记录无需再次核对。'});
          if(round===4){await runner.dispose();runner=await open(file);phase='restore';}
          await verify(runner,worker*6+round);
        }
      }finally{await runner.dispose();}
      if(worker===3){
        const original=await readFile(file,'utf8');
        const fork=SessionManager.forkFrom(file,join(root,arm,`worker-${worker}`),root).getSessionFile()!;
        runner=await open(fork);
        try{
          phase='fork';await verify(runner,23);
          phase='compaction';await runner.compact();assert.equal(runner.compactionDiagnostics.completed,1);
          phase='after_compaction';await verify(runner,22);
        }finally{await runner.dispose();}
        assert.equal(await readFile(file,'utf8'),original);
      }
      console.error(JSON.stringify({progress:true,...aggregate(arm)}));
    }
  }
  assert.equal(physical,rows.length,'Include every physical request, including compression');assert.equal(unexpectedTools,0);
  const result={model:profile.model,thinking:source.thinkingLevel,fixture:'4 siblings × 6 lookups; resume, isolated PI fork and compaction',
    resident_schema_count:resident.length,resident_schema_bytes:Buffer.byteLength(JSON.stringify(resident.map(t=>({name:t.name,description:t.description,parameters:t.parameters})))),
    physical,executions,verified:answers.length,answers,pricing_assumption_cny_per_million:{miss:2,hit:0.04,output:8},
    rollups:arms.flatMap(arm=>[aggregate(arm),...['cold','sibling_start','steady','restore','fork','compaction','after_compaction'].map(phase=>aggregate(arm,phase))]),rows,wire};
  await writeFile(outputFile,JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result.rollups,null,2));
  assert((aggregate('v7').hit_pct??0)>=95,'Full fixture cache hit below the 96±1% acceptance band; inspect saved evidence');
}finally{
  if(!pool.ended)await pool.end();
  await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
