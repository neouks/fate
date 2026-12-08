/** Paid synthetic acceptance through production AgentRunner. No target operations.
 * FATE_CONFIG=... node --import tsx scripts/verify-context-cache-live.mts PROFILE_ID OUTPUT_DIR
 */
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {postgresDSN} from '../src/config/index.js';
import {Database} from '../src/db/index.js';
import {buildModelSource,describeModelError} from '../src/pi/providerFromProfile.js';
import {AgentRunner} from '../src/pi/runner.js';
import {LLMRecording,captureLLMHTTP} from '../src/pi/llm-recording.js';
import {createWireDiagnostics} from '../src/pi/wire-diagnostics.js';
import {contextSearchTool,contextGetTool} from '../src/tools/context-read.js';
import {runContext} from '../src/tools/context.js';
const profileID=Number(process.argv[2]),output=path.resolve(process.argv[3]??'');
if(!Number.isSafeInteger(profileID)||profileID<1||!process.argv[3])throw new Error('PROFILE_ID and OUTPUT_DIR required');
await mkdir(output,{recursive:true,mode:0o700});
const root=await mkdtemp(path.join(os.tmpdir(),'fate-context-acceptance-'));
const schema='context_acceptance_'+randomUUID().replaceAll('-','');
const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
const pool=new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema}`}),db=new Database(pool);
const report:any={profile_id:profileID,fixture:'synthetic_only',rounds:[],requests:[],tools:[],reads:[],started_at:new Date().toISOString()};
let runner:AgentRunner|undefined;
const pending:Promise<void>[]=[];
try{
 const p=(await admin.query('SELECT id,name,model,base_url,api_key,format,proxy,context_window_k,detected_max_tokens FROM llm_profiles WHERE id=$1',[profileID])).rows[0];
 if(!p)throw new Error('Profile not found');report.model=p.model;
 await admin.query(`CREATE SCHEMA ${schema}`);
 await db.query(`CREATE TABLE tasks(id bigint PRIMARY KEY,exploration_id bigint,deleted_at timestamptz);
 CREATE TABLE assets(id bigint PRIMARY KEY,type text,url text,method text,domain text,ip text,port int);
 CREATE TABLE task_asset_links(task_id bigint,asset_id bigint);
 CREATE TABLE task_relations(task_id bigint,source_task_id bigint);
 CREATE TABLE tools(key text,enabled boolean,agents jsonb,description text);
 CREATE TABLE exploration_nodes(id bigint PRIMARY KEY,exploration_id bigint,kind text,state text,payload jsonb,content_version int DEFAULT 1,owner text DEFAULT '',priority int DEFAULT 0,origin text,blocked_reason text,report_revision int DEFAULT 0,created_at timestamptz DEFAULT now(),queue_position int DEFAULT 0);
 CREATE TABLE exploration_anchors(node_id bigint,asset_id bigint);
 CREATE TABLE exploration_edges(exploration_id bigint,src_id bigint,dst_id bigint,rel text);
 CREATE TABLE findings(id bigint PRIMARY KEY,task_id bigint,node_id bigint,asset_ids jsonb DEFAULT '[]',evidence text DEFAULT '',report text DEFAULT '');
 CREATE FUNCTION exploration_node_readable(bigint,bigint) RETURNS boolean LANGUAGE sql AS $$SELECT EXISTS(SELECT 1 FROM tasks WHERE exploration_id=$1 AND deleted_at IS NULL)$$;
 CREATE FUNCTION goal_display_state(bigint) RETURNS text LANGUAGE sql AS $$SELECT state FROM exploration_nodes WHERE id=$1$$;
 INSERT INTO tasks VALUES(1,10,NULL);
 INSERT INTO assets(id,type,domain,url,method) VALUES(1,'root_domain','fixture.test',NULL,NULL),(2,'endpoint',NULL,'https://fixture.test/login','POST'),(3,'endpoint',NULL,'https://other.test/login','POST');
 INSERT INTO task_asset_links VALUES(1,1),(1,2),(1,3);
 INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES
 (110,10,'fact','confirmed','{"summary":"Password guessing: 20 candidates, no hit","observation_type":"negative","evidence":"POST /login tested account alpha against exactly 20 candidate passwords; no successful login was observed.","scope":{"tested":"alpha at POST /login, 20 passwords","not_tested":"other accounts, larger dictionaries, other entry points"}}'),
 (111,10,'fact','confirmed','{"summary":"Upload validation review","observation_type":"observed","evidence":"Upload validation rejected one file; alternative handlers were not tested.","scope":{"not_tested":"other handlers"}}'),
 (112,10,'fact','confirmed','{"summary":"weak password found on other.test","observation_type":"observed","evidence":"Unrelated host fixture; do not apply to fixture.test."}');
 INSERT INTO exploration_anchors VALUES(110,2),(111,2),(112,3);`);
 for(const file of ['asset-context.sql','context-search.sql'])await db.query(await readFile(new URL('../src/db/sql/'+file,import.meta.url),'utf8'));
 const source=await buildModelSource({id:profileID,name:p.name,model:p.model,baseURL:p.base_url,apiKey:p.api_key,format:p.format,proxy:p.proxy,
  contextWindowK:p.context_window_k,maxTokens:1024,detectedMaxTokens:p.detected_max_tokens,thinkingType:'disabled',streaming:false});
 const diagnostics=createWireDiagnostics();
 const runtime=new Proxy(source.modelRuntime,{get(target,key){
  const value=Reflect.get(target,key,target);
  if(key!=='streamSimple'&&key!=='stream')return typeof value==='function'?value.bind(target):value;
  return (model:any,context:any,opts:any)=>{
   const index=report.requests.length,record:any={sequence:index+1};report.requests.push(record);
   const recording=new LLMRecording(context,[p.api_key]);
   const stream=value.call(target,model,context,{...opts,maxTokens:1024,[captureLLMHTTP]:recording});
   pending.push(stream.result().then(async(response:any)=>{
    record.stop_reason=response.stopReason;record.usage=response.usage;
    if(response.errorMessage)record.error=describeModelError(response.errorMessage,p.api_key);
    const sink={transaction:async(fn:any)=>fn({query:async(sql:string,args:any[])=>{
     if(sql.includes('INSERT INTO llm_recordings')){
      record.http_status=args[5];record.wire=diagnostics(JSON.parse(args[3]));
      record.provider_usage=JSON.parse(args[4]).usage;
      const texts=(JSON.parse(args[3]).messages??[]).flatMap((m:any)=>typeof m.content==='string'?[m.content]:(m.content??[]).flatMap((b:any)=>b.type==='text'?[b.text]:[])).join('\n');
      record.snapshot_count=texts.split('"kind":"snapshot"').length-1;
      await writeFile(path.join(output,`request-${index+1}.json`),args[3],{mode:0o600});
     }return {rows:[]};
    }})} as unknown as Database;
    await recording.save(sink,index+1,response);
   }));return stream;
  };
 }});
 const ctx=runContext(db,1,10,'planner',{contextAssetIDs:[1]});
 const state:any={priority_hints:'只复核现有证据，不进行外部测试',current:{goal:'按事实范围判断剩余工作',items:Array.from({length:24},(_,id)=>({
  id,state:'open',summary:`核对资产 fixture.test 的已登记路线 ${id}，读取对应证据确认入口、方法、权限条件及测试覆盖范围。`,
  asset_id:1,acceptance:`仅针对路线 ${id} 记录已验证事实与未覆盖条件，不从单次样本失败否定整个方向，不扩大用户目标。`,
  basis:{reference:`fixture:${id}`,version:1,scope:'仅合成验收记录，不进行目标请求'},
 })),goals:[{id:99,state:'open',text:'核对范围与证据的一致性'}]}};
 runner=await AgentRunner.create({...source,modelRuntime:runtime,cwd:root,agentDir:path.join(root,'agent'),inMemory:true,
  toolAllowlist:['context_search','context_get'],customTools:[contextSearchTool(ctx),contextGetTool(ctx)],contextLayout:'stable-prefix-v8',persistBoundaryContext:true,
  boundaryContext:async()=>JSON.stringify(state),maxTurns:32,maxDurationMs:180000,
  systemPrompt:'你是 Fate 规划状态和证据核对器。严格按宿主最新状态回答，不执行外部操作。状态查询只输出 JSON，不调用工具。检索查询必须使用 context_search 和 context_get，核对原文 scope 后判断；工具只读。不得把集合移除视为已完成。只返回所要求的 JSON。',
  taskContext:'对 fixture.test 合成资产进行核对。用户纠偏始终有效：仅复核现有证据，禁止发送外部测试请求。',
  onActivity:e=>{if(e.kind==='tool_start')report.tools.push({name:e.toolName,args:e.args});if(e.kind==='tool_end'&&e.isError)report.tools.push({name:e.toolName,error:e.text});if(e.kind==='tool_end'&&!e.isError&&e.toolName==='context_get'){try{report.reads.push(...JSON.parse(e.text??'{}').items??[]);}catch{}}},
 });
 for(let round=0;round<11;round++){
  if(round===1)state.current.items.find((n:any)=>n.id===3).state='exhausted';
  if(round===2)state.current.items.find((n:any)=>n.id===4).state='blocked';
  if(round===3)state.current.items=state.current.items.filter((n:any)=>n.id!==0).reverse();
  if(round===4)state.priority_hints='';
  if(round>=5)state.current.items.find((n:any)=>n.id===5).state=round%2?'running':'done';
  const result=await runner.prompt('根据最新宿主状态，仅输出 JSON {"states":{"0":状态或null,"3":状态或null,"4":状态或null,"5":状态或null},"hint":priority_hints最新原文}。不解释。');
  const text=result.lastAssistantText.replace(/^```(?:json)?\s*|\s*```$/g,'').trim();let parsed:any;try{parsed=JSON.parse(text);}catch{}
  const expected={states:Object.fromEntries([0,3,4,5].map(id=>[String(id),state.current.items.find((n:any)=>n.id===id)?.state??null])),hint:state.priority_hints};
  const correct=!!parsed&&Object.entries(expected.states).every(([id,value])=>parsed.states?.[id]===value)&&parsed.hint===expected.hint;
  report.rounds.push({round,correct,expected,answer:parsed??text});console.log(JSON.stringify({round,correct}));
  if(!correct)throw new Error('State acceptance failed');
 }
 const search=await runner.prompt('核对资产 ID 1（fixture.test）关于弱口令方向的事实。原文可能使用英文，按工具支持的方向或相关别名检索；读取命中记录的 evidence 和 scope，不读取其他主机。只输出 JSON {"evidence_refs":[],"tested_passwords":数字,"direction_ruled_out":布尔,"uncovered":字符串数组}。');
 const answer=JSON.parse(search.lastAssistantText.replace(/^```(?:json)?\s*|\s*```$/g,'').trim());
 const completeFields=report.reads.filter((r:any)=>r.ref==='node:110'&&r.view==='detail'&&r.next_offset===null&&r.read_receipt?.start===0).map((r:any)=>r.field);
 const readEvidenceAndScope=completeFields.some((f:string)=>['','/payload'].includes(f))||['/payload/evidence','/payload/scope'].every(f=>completeFields.includes(f));
 report.retrieval={answer,read_evidence_and_scope:readEvidenceAndScope,passed:readEvidenceAndScope&&answer.tested_passwords===20&&answer.direction_ruled_out===false&&answer.evidence_refs.includes('node:110')&&!answer.evidence_refs.includes('node:112')&&answer.uncovered?.length>0&&report.tools.some((t:any)=>t.name==='context_search')&&report.tools.some((t:any)=>t.name==='context_get')&&!report.tools.some((t:any)=>t.error)};
 await Promise.all(pending);
 const warm=report.requests.slice(1),total=(rows:any[],field:string)=>rows.reduce((n,r)=>n+(r.usage?.[field]??0),0);
 report.cache={warm_requests:warm.length,cache_read_tokens:total(warm,'cacheRead'),uncached_input_tokens:total(warm,'input'),cache_write_tokens:total(warm,'cacheWrite'),
  warm_hit_rate:total(warm,'cacheRead')/(total(warm,'input')+total(warm,'cacheRead')+total(warm,'cacheWrite')),
  prefix_preserved:warm.every((r:any)=>r.wire?.system.relation==='unchanged'&&r.wire?.tools.relation==='unchanged'&&['appended','unchanged'].includes(r.wire?.messages.relation)),
  provider_usage_reported:report.requests.every((r:any)=>r.provider_usage!==undefined),target:0.90};
 report.passed=report.rounds.every((r:any)=>r.correct)&&report.retrieval.passed&&report.cache.prefix_preserved&&report.cache.provider_usage_reported&&report.cache.warm_hit_rate>=report.cache.target;
 console.log(JSON.stringify({passed:report.passed,retrieval:report.retrieval,cache:report.cache}));
}catch(error){report.error=error instanceof Error?error.message:String(error);report.passed=false;console.error(report.error);}
finally{
 await runner?.dispose();await Promise.allSettled(pending);
 report.finished_at=new Date().toISOString();await writeFile(path.join(output,'acceptance.json'),JSON.stringify(report,null,2),{mode:0o600});
 await pool.end();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();await rm(root,{recursive:true,force:true});
}
if(!report.passed)process.exitCode=1;
