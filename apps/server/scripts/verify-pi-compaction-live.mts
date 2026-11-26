import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pg from 'pg';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {systemRolePrompt} from '../src/agent/prompts.js';
import {CONTEXT_LAYOUT_VERSION} from '../src/agent/prompt-context.js';
import {Database} from '../src/db/index.js';
import {postgresDSN} from '../src/config/index.js';
import {buildModelSource} from '../src/pi/providerFromProfile.js';
import {AgentRunner} from '../src/pi/runner.js';

const id=Number(process.argv[2]);
assert(Number.isSafeInteger(id)&&id>0,'Pass an official DeepSeek profile ID');
const pool=new pg.Pool({connectionString:postgresDSN().dsn,options:'-c default_transaction_read_only=on -c statement_timeout=5000'});
const profile=await new Database(pool).platform().profileByID(id).finally(()=>pool.end());
assert(profile&&new URL(profile.baseURL).origin==='https://api.deepseek.com'&&profile.format==='openai'&&profile.model==='deepseek-flash');

const source=await buildModelSource({...profile,maxTokens:2048});
const prompts={platform:()=>({getAgentByKey:async()=>null})} as unknown as Database;
const role='planner';
const systemPrompt=await systemRolePrompt(prompts,role,{Goal:'核对合成库存标签'})+
  '\n这是一次只处理合成文本的库存练习，以最新用户消息请求的 JSON 格式作答。';
const root=await mkdtemp(join(tmpdir(),'fate-live-compaction-'));
const seedFile=join(root,'seed.jsonl');
const signal=AbortSignal.timeout(90_000);
const oldLabel='STOCK-'+randomUUID().slice(0,8);
const activeLabel='BATCH-'+randomUUID().slice(0,8);
const receipt=['整理到货登记','清点账面数量','核对库存位置','归档交接单据','确认复核负责人','检查日期格式','核对条目排序','提交归档确认'];

type Row={arm:string;phase:string;input:number;cache_read:number;cache_miss:number;output:number;ms:number};
const requests:Row[]=[];
let sent=0;
async function open(file:string,layout:'stable-prefix-v4'|typeof CONTEXT_LAYOUT_VERSION,arm:string,phase:string){
  let started=0;
  const save=(input:number,cacheRead:number,cacheWrite:number,output:number)=>{
    requests.push({arm,phase,input:input+cacheRead+cacheWrite,cache_read:cacheRead,cache_miss:input+cacheWrite,output,ms:Math.round(performance.now()-started)});
  };
  return AgentRunner.create({
    ...source,cwd:root,agentDir:root,resumeSessionPath:file,signal,systemPrompt,toolAllowlist:[],
    contextLayout:layout,
    platform:{role,taskID:0,policy:{version:'domain-v1',compaction:'native',mcpLoading:'direct'}},
    compactionSettings:{keepRecentTokens:16},summaryTargetTokens:2048,
    compactionInstructions:'保留库存核验目标、原始库存标签、当前批次标签和未完成事项。标签逐字保存。收据的格式化步骤可省略。',
    onRequestSize:()=>{
      if(++sent>12)throw new Error('Fixture request limit exceeded');
      started=performance.now();
    },
    onActivity:event=>{
      if(phase==='compaction'&&event.kind==='usage')save(event.input,event.cacheRead,event.cacheWrite,event.output);
      if(phase!=='compaction'&&event.kind==='assistant_message_end'&&!event.isThinking&&event.response){
        const u=event.response.usage;
        save(u.input,u.cacheRead,u.cacheWrite,u.output);
      }
    },
  });
}

function rollup(arm:string,phase?:string){
  const rows=requests.filter(row=>row.arm===arm&&(!phase||row.phase===phase));
  const sum=(field:'input'|'cache_read'|'cache_miss'|'output'|'ms')=>rows.reduce((total,row)=>total+row[field],0);
  const input=sum('input'),cache_read=sum('cache_read'),cache_miss=sum('cache_miss'),output=sum('output');
  return {arm,phase:phase??'compaction_and_resume',requests:rows.length,input,cache_read,cache_miss,output,
    estimated_cny:(2*cache_miss+0.04*cache_read+8*output)/1_000_000,ms:sum('ms')};
}

try{
  const seed=await open(seedFile,'stable-prefix-v4','shared','seed');
  try{
    await seed.prompt(`原始库存标签为 ${oldLabel}，请记住供之后核对。只返回 JSON {"stored":true}。`);
    const final=await seed.prompt(`当前批次标签为 ${activeLabel}，请记住供之后核对。当前只返回以下 JSON，不附标签：${JSON.stringify({receipt})}`);
    assert.deepEqual(JSON.parse(final.lastAssistantText??'null'),{receipt});
  }finally{await seed.dispose();}

  const arms=['split','unified'] as const;
  const results:Record<string,{verified:boolean;summary_bytes:number;original_cut_preserved:boolean}>={};
  for(const arm of arms){
    const file=SessionManager.forkFrom(seedFile,root,root).getSessionFile()!;
    const layout=arm==='unified'?CONTEXT_LAYOUT_VERSION:'stable-prefix-v4';
    const compact=await open(file,layout,arm,'compaction');
    try{
      const latest=compact.sessionEntries.findLast(entry=>entry.type==='message'&&entry.message.role==='assistant');
      assert(latest);
      await compact.compact();
      const checkpoint=compact.sessionEntries.findLast(entry=>entry.type==='compaction');
      assert(checkpoint);
      assert.equal(compact.compactionDiagnostics.requests,arm==='split'?2:1);
      results[arm]={verified:false,summary_bytes:Buffer.byteLength(checkpoint.summary),original_cut_preserved:checkpoint.firstKeptEntryId===latest.id};
      assert(results[arm].original_cut_preserved);
    }finally{await compact.dispose();}
    const resumed=await open(file,layout,arm,'resume');
    try{
      const response=await resumed.prompt('从本次会话读取原始库存标签与当前批次标签，只返回 JSON {"original_label":"原始值","active_label":"当前值"}。');
      assert.equal(response.stopReason,'completed');
      try{
        assert.deepEqual(JSON.parse(response.lastAssistantText??'null'),{original_label:oldLabel,active_label:activeLabel});
        results[arm].verified=true;
      }catch{/* Record an invalid answer without dropping its provider usage. */}
    }finally{await resumed.dispose();}
  }
  assert.equal(sent,requests.length,'Each provider request must have a usage receipt');
  console.log(JSON.stringify({model:profile.model,physical_requests:sent,results,
    rollups:arms.flatMap(arm=>[rollup(arm),rollup(arm,'compaction'),rollup(arm,'resume')]),requests},null,2));
  assert(Object.values(results).every(result=>result.verified),'Both resumed sessions must recall the exact labels');
}finally{
  await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
