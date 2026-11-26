import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {Database,openDatabase} from '../db/index.js';
import previous from './fixtures/pre-series-incremental.json' with {type:'json'};
import {systemRolePrompt} from './prompts.js';
import {PLANNER_STRATEGY_GUIDANCE,normalizePlannerInstructions} from './planner-strategy.js';
import {WORKER_FACT_GUIDANCE,normalizeWorkerInstructions} from './worker-fact-policy.js';
import {migrateSeriesIncremental,SERIES_INCREMENTAL_MIGRATION} from './series-incremental-migration.js';
import {recordFactTool} from '../tools/graph.js';
import {runContext} from '../tools/context.js';
import {pendingPlannerContext,acknowledgePlannerContext} from '../db/planner-context.js';
import {contextGetTool} from '../tools/context-read.js';

const custom='用户要求：仅处理离线样本，保留原始证据。';
test('old embedded policies and closing overrides normalize without conflicting copies',async()=>{
  for(const role of ['worker','planner'] as const){
    const old=role==='worker'?previous.worker_fact+'\n'+previous.worker_strategy:previous.planner_strategy;
    const normalize=role==='worker'?normalizeWorkerInstructions:normalizePlannerInstructions;
    const guidance=role==='worker'?WORKER_FACT_GUIDANCE:PLANNER_STRATEGY_GUIDANCE;
    const text=old+'\n'+custom;
    assert.equal(normalize(normalize(text)),normalize(text));
    const db={platform:()=>({getAgentByKey:async()=>({id:1}),currentPrompt:async()=>text})} as unknown as Database;
    for(const override of [undefined,text]){
      const prompt=await systemRolePrompt(db,role,{},false,override);
      assert(prompt.includes(custom));assert(!prompt.includes(old));
      assert.equal(prompt.split(guidance).length-1,1);
      assert(!prompt.includes('在完成、受阻或预算收尾时用 record_fact 一次写回'));
    }
    if(role==='planner')assert(!(await systemRolePrompt(db,role,{},true)).includes(PLANNER_STRATEGY_GUIDANCE));
  }
});

const dsn=process.env.TEST_SERIES_INCREMENTAL_DSN;
test('selected prompts migrate once; running Worker facts reach Planner before completion',{skip:!dsn&&'isolated PostgreSQL required'},async t=>{
  assert.match(new URL(dsn!).pathname,/^\/test_[a-z0-9_]+$/);process.env.SERIES_PG_DSN=dsn;
  const db=await openDatabase();t.after(()=>db.close());
  await db.query('DELETE FROM settings WHERE key=$1',[SERIES_INCREMENTAL_MIGRATION]);
  const selected=[];
  for(const role of ['worker','planner'] as const){
    const agent=(await db.platform().getAgentByKey(role))!;
    const old=(role==='worker'?previous.worker_fact+'\n'+previous.worker_strategy:previous.planner_strategy)+'\n'+custom;
    const prompt=(await db.query(`INSERT INTO agent_prompts(agent_id,version,template_text,note,updated_by)
      SELECT $1,COALESCE(max(version),0)+1,$2,'fixture','test' FROM agent_prompts WHERE agent_id=$1 RETURNING id`,[agent.id,old])).rows[0]!;
    await db.query('UPDATE agents SET current_prompt_id=$2,wrapup_prompt=$3,task_timeout_wrapup_prompt=$3 WHERE id=$1',[agent.id,prompt.id,old]);
    selected.push({role,agentID:agent.id,oldID:prompt.id,old});
  }
  await db.query("UPDATE tools SET description=$1 WHERE key='record_fact' AND kind='builtin'",[previous.fact_description]);
  await migrateSeriesIncremental(db);
  const count=async()=>(await db.query('SELECT count(*) count FROM agent_prompts')).rows[0]!.count;
  const after=await count();await migrateSeriesIncremental(db);assert.equal(await count(),after);
  for(const s of selected){
    const normalize=s.role==='worker'?normalizeWorkerInstructions:normalizePlannerInstructions;
    assert.equal(await db.platform().currentPrompt(s.agentID),normalize(s.old));
    assert.equal((await db.query('SELECT template_text FROM agent_prompts WHERE id=$1',[s.oldID])).rows[0]!.template_text,s.old);
    const row=(await db.query('SELECT wrapup_prompt,task_timeout_wrapup_prompt FROM agents WHERE id=$1',[s.agentID])).rows[0]!;
    assert.equal(row.wrapup_prompt,normalize(s.old));assert.equal(row.task_timeout_wrapup_prompt,normalize(s.old));
    await db.query('UPDATE agents SET current_prompt_id=$2 WHERE id=$1',[s.agentID,s.oldID]);
    await migrateSeriesIncremental(db);assert.equal(await db.platform().currentPrompt(s.agentID),s.old);
    assert(!(await systemRolePrompt(db,s.role)).includes(s.role==='worker'?previous.worker_fact:previous.planner_strategy),'selected old versions remain safe at read time');
  }
  assert.match(String((await db.query("SELECT description FROM tools WHERE key='record_fact' AND kind='builtin'")).rows[0]!.description),/不等意图结束/);
  // Pure custom text/descriptions are not silently replaced by the migration.
  await db.query('DELETE FROM settings WHERE key=$1',[SERIES_INCREMENTAL_MIGRATION]);
  await db.query('UPDATE agents SET wrapup_prompt=$1 WHERE key IN (\'worker\',\'planner\')',[custom]);
  await db.query("UPDATE tools SET description=$1 WHERE key='record_fact' AND kind='builtin'",[custom]);
  await migrateSeriesIncremental(db);
  assert.equal((await db.query("SELECT description FROM tools WHERE key='record_fact' AND kind='builtin'")).rows[0]!.description,custom);
  assert.equal((await db.query("SELECT wrapup_prompt FROM agents WHERE key='worker'")).rows[0]!.wrapup_prompt,custom);

  const exp=await db.createExploration('incremental fixture','read offline samples');
  const task=Number((await db.query("INSERT INTO tasks(description,goal,exploration_id,status) VALUES('fixture','offline samples',$1,'running') RETURNING id",[exp])).rows[0]!.id);
  const graph=db.exploration(exp),intent=await graph.addNode('intent',{summary:'read offline samples'},0,'running','fixture',[]);
  await db.query("UPDATE exploration_nodes SET owner='w1' WHERE id=$1",[intent]);
  const tool=recordFactTool(runContext(db,task,exp,'worker',{intentID:intent,workerName:'w1'}));
  const write=async(id:string,summary:string)=>{
    const r=await tool.execute(id,{summary,evidence:'sample A: 42',observation_type:'inferred',confidence:'low',scope:{tested:'sample A',not_tested:'sample B'}},undefined,undefined,{} as never);
    assert(!r.isError,JSON.stringify(r));return JSON.parse((r.content[0] as {text:string}).text).fact_id as number;
  };
  const fact=await write('first','A suggests a new route');
  assert.equal(await write('first','A suggests a new route'),fact,'same call replay remains idempotent');
  const snapshot=await pendingPlannerContext(db,task,exp);
  const change=snapshot.changes.find(c=>c.ref===`node:${fact}`)!;
  assert(change);assert.equal(change.intent_id,intent);assert.equal(change.observation_type,'inferred');assert.equal(change.confidence,'low');
  assert.equal((await graph.getNode(intent))!.state,'running');
  const read=await contextGetTool(runContext(db,task,exp,'planner')).execute('read',{items:[{...(change.evidence_read as object),view:'detail'}]},undefined,undefined,{} as never);
  assert(!read.isError,JSON.stringify(read));assert(JSON.stringify(read.content).includes('sample A: 42'));
  const later=await write('second','B is an independent later conclusion');
  await acknowledgePlannerContext(db,exp,randomUUID(),snapshot.ids);
  const pending=await pendingPlannerContext(db,task,exp);
  assert(pending.changes.some(c=>c.ref===`node:${later}`),'writes after the consumed snapshot must remain pending');
  assert(!pending.changes.some(c=>c.ref===`node:${fact}`));
  assert.equal((await graph.getNode(intent))!.state,'running');
  const finding=await graph.addNode('finding',{summary:'offline finding',from_intent:intent},0,'confirmed','w1',[]);
  await db.query(`INSERT INTO findings(task_id,node_id,vulnclass,name,severity,summary,evidence,worker,asset_ids,status)
    VALUES($1,$2,'fixture','offline finding','medium','fixture','finding-specific proof','w1','[]'::jsonb,'pending')`,[task,finding]);
  const findingChange=(await pendingPlannerContext(db,task,exp)).changes.find(c=>c.ref===`node:${finding}`)!;
  const findingRead=await contextGetTool(runContext(db,task,exp,'planner')).execute('read-finding',{items:[findingChange.evidence_read]},undefined,undefined,{} as never);
  assert(!findingRead.isError,JSON.stringify(findingRead));assert(JSON.stringify(findingRead.content).includes('finding-specific proof'));
});
