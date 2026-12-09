import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from './index.js';
import {goalIntegritySQL} from './goal-integrity-migration.js';
import {proposeGoalAcceptance} from './goal-integrity.js';
import {proveGoalTool} from '../tools/findings.js';
import {runContext} from '../tools/context.js';

test('goals use existing versioned evidence without additional reports',{skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
 const schema='goal_completion_test_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
 const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
 t.after(async()=>{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
 for(const file of ['schema.sql','graph-maintenance.sql','intent-work-index.sql','planner-context-deltas.sql','graph-projection.sql','asset-context.sql'])await db.query(readFileSync(new URL('./sql/'+file,import.meta.url),'utf8'));
 await db.query(goalIntegritySQL);
 const create=()=>db.tasks().createTaskWithOptions('Synthetic goal proof','Verify fixture',{coverageEnabled:true});
 const rawEvidence='POST /fixture HTTP/1.1\r\nHost: fixture.test\r\n\r\nfixture-input\nHTTP/1.1 200 OK\r\n\r\nfixture-result';
 const nodes=async(task:Awaited<ReturnType<typeof create>>,text='Verify fixture')=>{
  const g=db.exploration(task.exploration_id);
  return {goal:await g.addGoal({text},'user'),fact:await g.addNode('fact',{summary:'Fixture observation',evidence:rawEvidence,observation_type:'observed'},0,'confirmed','user',[])};
 };
 const submit=(task:Awaited<ReturnType<typeof create>>,goal:number,fact:number)=>proposeGoalAcceptance(db,task.id,goal,fact,'fixture');

 await t.test('existing evidence is sufficient; retries preserve proof and create no findings',async()=>{
  const task=await create(),{goal,fact}=await nodes(task);
  const result=await submit(task,goal,fact);
  assert.equal(result.met,true);assert.equal(result.completion_satisfied,true);
  assert.equal((await submit(task,goal,fact)).acceptance_id,result.acceptance_id);
  assert.equal((await db.query('SELECT count(*) n FROM findings WHERE task_id=$1',[task.id])).rows[0]?.n,'0');
  assert.equal((await db.exploration(task.exploration_id).getNode(goal))?.state,'met');
 });

 await t.test('tool requires only goal and evidence IDs and notifies goal completion without a finding',async()=>{
  const task=await create(),{goal,fact}=await nodes(task);
  let notified=false;
  const tool=proveGoalTool(runContext(db,task.id,task.exploration_id,'planner',{hooks:{notifyGoalMet:()=>{notified=true;},notifyFinding:()=>{assert.fail('No extra finding should be emitted');}}}));
  assert.deepEqual((tool.parameters as any).required,['goal_id','evidence_node_id']);
  const result=await tool.execute('prove-fixture',{goal_id:goal,evidence_node_id:fact},undefined,undefined,undefined as never);
  assert.notEqual(result.isError,true,JSON.stringify(result));assert.equal(notified,true);
  assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,true);
 });

 await t.test('automatic completion still rejects bare goal flags and invalid evidence',async()=>{
  const task=await create(),{goal,fact}=await nodes(task);
  await db.exploration(task.exploration_id).setNodeState(goal,'met');
  await assert.rejects(db.query("UPDATE tasks SET status='done' WHERE id=$1",[task.id]),/目标完成条件/);
  for(const observation_type of ['inferred','unknown','negative']){
   await db.query("UPDATE exploration_nodes SET payload=payload||jsonb_build_object('observation_type',$2::text) WHERE id=$1",[fact,observation_type]);
   await assert.rejects(submit(task,goal,fact),/实际证据/);
  }
  await db.query("UPDATE exploration_nodes SET payload=payload||'{\"observation_type\":\"observed\",\"evidence\":\"\"}' WHERE id=$1",[fact]);
  await assert.rejects(submit(task,goal,fact),/有效观察/);
 });

 for(const operator of ['AND','OR'] as const)await t.test(`${operator} uses evidence-backed proofs under its own completion rule`,async()=>{
  const task=await create();await db.tasks().setGoalOperator(task.id,operator);
  const a=await nodes(task,'Goal A'),b=await nodes(task,'Goal B');
  const first=await submit(task,a.goal,a.fact);assert.equal(first.completion_satisfied,operator==='OR');
  if(operator==='AND')await assert.rejects(db.query("UPDATE tasks SET status='done' WHERE id=$1",[task.id]),/目标完成条件/);
  const second=await submit(task,b.goal,b.fact);assert.equal(second.completion_satisfied,true);
  await db.query("UPDATE tasks SET status='done' WHERE id=$1",[task.id]);
  await db.query('DELETE FROM exploration_nodes WHERE id=$1',[b.fact]);
  assert.equal((await db.query('SELECT task_display_status($1) status',[task.id])).rows[0]?.status,operator==='OR'?'done':'needs_attention');
  await db.query('DELETE FROM exploration_nodes WHERE id=$1',[a.fact]);
  assert.equal((await db.query('SELECT task_display_status($1) status',[task.id])).rows[0]?.status,'needs_attention');
 });

 await t.test('changed primary evidence or goal text invalidates automatic completion',async()=>{
  const task=await create(),{goal,fact}=await nodes(task);
  const original=await submit(task,goal,fact);
  await db.query("UPDATE tasks SET status='done' WHERE id=$1",[task.id]);
  await db.query("UPDATE exploration_nodes SET payload=payload||'{\"evidence\":\"Changed observation\"}' WHERE id=$1",[fact]);
  assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
  assert.equal((await db.query('SELECT task_display_status($1) status',[task.id])).rows[0]?.status,'needs_attention');
  const refreshed=await submit(task,goal,fact);assert.notEqual(refreshed.acceptance_id,original.acceptance_id);
  await db.query("UPDATE exploration_nodes SET payload=payload||'{\"text\":\"New requirement\"}' WHERE id=$1",[goal]);
  assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
 });

 await t.test('foreign evidence requires explicit inheritance; revocation invalidates it',async()=>{
  const source=await create(),other=await nodes(source),task=await create(),own=await nodes(task);
  await assert.rejects(submit(task,own.goal,other.fact));
  await db.query('INSERT INTO task_relations(task_id,source_task_id) VALUES($1,$2)',[task.id,source.id]);
  const proof=await submit(task,own.goal,other.fact);assert.equal(proof.completion_satisfied,true);
  await db.query('DELETE FROM task_relations WHERE task_id=$1',[task.id]);
  assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
 });

 await t.test('coverage proof uses actual coverage and creates no report',async()=>{
  const task=await create(),{goal,fact}=await nodes(task,'资产测试覆盖度达到100%');
  await assert.rejects(submit(task,goal,fact),/覆盖度未达成/);
  const aid=Number((await db.query("INSERT INTO assets(type,ip) VALUES('ip','192.0.2.1') RETURNING id")).rows[0]!.id);
  await db.query('INSERT INTO task_asset_links(task_id,asset_id) VALUES($1,$2)',[task.id,aid]);
  await db.query('INSERT INTO exploration_anchors(node_id,asset_id) VALUES($1,$2)',[fact,aid]);
  await db.query(`UPDATE exploration_nodes SET payload=payload||'{"scope":{"tested":"fixture asset"},"writeback":{"coverage_eligible":true}}' WHERE id=$1`,[fact]);
  const result=await submit(task,goal,fact);assert.equal(result.verification,'host_verified');assert.equal(result.completion_satisfied,true);
  assert.equal((await submit(task,goal,fact)).completion_satisfied,true);
 });
});
