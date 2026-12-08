/** Synthetic acceptance with a configured model; never accesses a test target.
 * FATE_CONFIG=... node --import tsx scripts/verify-goal-completion-live.mts PROFILE_ID OUTPUT_JSON
 */
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm,mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {postgresDSN} from '../src/config/index.js';
import {Database} from '../src/db/index.js';
import {goalIntegritySQL} from '../src/db/goal-integrity-migration.js';
import {buildModelSource} from '../src/pi/providerFromProfile.js';
import {AgentRunner} from '../src/pi/runner.js';
import {proveGoalTool} from '../src/tools/findings.js';
import {contextGetTool} from '../src/tools/context-read.js';
import {runContext} from '../src/tools/context.js';
import {GOAL_PROOF_PROTOCOL} from '../src/agent/goal-proof-policy.js';
const profileID=Number(process.argv[2]),output=process.argv[3];
if(!Number.isSafeInteger(profileID)||profileID<1||!output)throw new Error('PROFILE_ID OUTPUT_JSON required');
const schema='goal_completion_live_'+randomUUID().replaceAll('-',''),root=await mkdtemp(path.join(os.tmpdir(),'fate-goal-completion-'));
const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema}`}));
const result:any={started_at:new Date().toISOString(),fixture:'synthetic_only',profile_id:profileID,tools:[],passed:false};
let runner:AgentRunner|undefined;
try{
 const p=(await admin.query('SELECT id,name,model,base_url,api_key,format,proxy,context_window_k,detected_max_tokens FROM llm_profiles WHERE id=$1',[profileID])).rows[0];
 if(!p)throw new Error('Profile not found');result.model=p.model;
 await admin.query(`CREATE SCHEMA ${schema}`);
 for(const file of ['schema.sql','graph-maintenance.sql','intent-work-index.sql','planner-context-deltas.sql','graph-projection.sql','asset-context.sql'])await db.query(await readFile(new URL('../src/db/sql/'+file,import.meta.url),'utf8'));
 await db.query(goalIntegritySQL);
 const task=await db.tasks().createTaskWithOptions('Synthetic report acceptance','证明合成接口返回验收标记 fixture-result',{coverageEnabled:false});
 const graph=db.exploration(task.exploration_id),goal=await graph.addGoal({text:task.goal},'user');
 const fact=await graph.addNode('fact',{summary:'合成接口已返回验收标记',observation_type:'observed',
  evidence:'POST /fixture HTTP/1.1\r\nHost: fixture.test\r\nContent-Type: text/plain\r\n\r\nfixture-input\nHTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nfixture-result',
  scope:{tested:'仅合成 fixture.test/fixture，一次 POST',not_tested:'其他入口与权限场景未测试'}},0,'confirmed','user',[]);
 const source=await buildModelSource({id:profileID,name:p.name,model:p.model,baseURL:p.base_url,apiKey:p.api_key,format:p.format,proxy:p.proxy,contextWindowK:p.context_window_k,maxTokens:2048,detectedMaxTokens:p.detected_max_tokens,thinkingType:'disabled',streaming:false});
 const ctx=runContext(db,task.id,task.exploration_id,'planner');
 runner=await AgentRunner.create({...source,cwd:root,agentDir:path.join(root,'agent'),inMemory:true,contextLayout:'stable-prefix-v8',
  toolAllowlist:['context_get','prove_goal'],customTools:[contextGetTool(ctx),proveGoalTool(ctx)],maxTurns:8,maxDurationMs:120000,
  systemPrompt:'你是 Fate 的目标验收规划者。只能整理合成数据，不能执行外部测试。'+GOAL_PROOF_PROTOCOL,
  taskContext:`目标节点 ${goal}：${task.goal}。主要证据节点 ${fact}。先用 context_get 读取其完整 detail，再根据真实原文整理报告并通过 prove_goal 提交。成功后简述 finding 编号与结论。`,
  onActivity:e=>{if(e.kind==='tool_end')result.tools.push({name:e.toolName,error:e.isError===true});},
 });
 const turn=await runner.prompt('请完成本目标验收。执行过程与原始证据必须保存到独立的目标达成发现，不能只口头回答。');
 result.answer=turn.lastAssistantText;result.usage=turn.usage;
 const rows=(await db.query('SELECT id,name,goal_id,goal_completion,report,evidence,report_evidence_version,evidence_version FROM findings WHERE task_id=$1',[task.id])).rows;
 assert.equal(rows.length,1);const finding=rows[0]!;
 assert.equal(Number(finding.goal_id),goal);assert.ok(finding.goal_completion.steps.length>0);
 assert.match(String(finding.report),/执行过程/);assert.match(String(finding.report),/fixture-result/);
 assert.match(String(finding.report),/POST \/fixture HTTP\/1.1/);
 assert.equal(finding.report_evidence_version,finding.evidence_version);
 assert.equal((await graph.executionCounts()).goalsSatisfied,true);
 assert.ok(result.tools.some((r:any)=>r.name==='context_get'));assert.ok(result.tools.some((r:any)=>r.name==='prove_goal'));assert.ok(result.tools.every((r:any)=>!r.error));
 result.finding={id:Number(finding.id),report_characters:String(finding.report).length,steps:finding.goal_completion.steps.length};
 await db.query("UPDATE tasks SET status='done' WHERE id=$1",[task.id]);
 result.passed=true;
 console.log(JSON.stringify({passed:true,model:result.model,tools:result.tools,finding:result.finding}));
}finally{
 await runner?.dispose();await db.close();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();await rm(root,{recursive:true,force:true});
 await mkdir(path.dirname(path.resolve(output)),{recursive:true});await writeFile(output,JSON.stringify(result,null,2)+'\n',{mode:0o600});
}
