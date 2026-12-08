import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from './index.js';
import {goalIntegritySQL} from './goal-integrity-migration.js';
import {proposeGoalAcceptance} from './goal-integrity.js';
import type {GoalCompletionReport} from './goal-completion.js';

test('goal completion findings are an atomic, versioned completion prerequisite',{skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
 const schema='goal_completion_test_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
 const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
 t.after(async()=>{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
 for(const file of ['schema.sql','graph-maintenance.sql','intent-work-index.sql','planner-context-deltas.sql','graph-projection.sql','asset-context.sql'])await db.query(readFileSync(new URL('./sql/'+file,import.meta.url),'utf8'));
 await db.query(goalIntegritySQL);
 const create=()=>db.tasks().createTaskWithOptions('Synthetic completion report','Verify fixture',{coverageEnabled:true});
 const rawEvidence='POST /fixture HTTP/1.1\r\nHost: fixture.test\r\n\r\nfixture-input\nHTTP/1.1 200 OK\r\n\r\nfixture-result';
 const makeReport=(fact:number):GoalCompletionReport=>({summary:'Fixture achieved',steps:[{action:'Submit the fixture input',observation:'Observed the fixture result',evidence_node_ids:[fact]}],result:'Expected fixture result obtained',limitations:'Only the synthetic fixture was tested'});
 const nodes=async(task:Awaited<ReturnType<typeof create>>,text='Verify fixture')=>{
  const g=db.exploration(task.exploration_id);
  return {goal:await g.addGoal({text},'user'),fact:await g.addNode('fact',{summary:'Fixture observation',evidence:rawEvidence,observation_type:'observed'},0,'confirmed','user',[])};
 };
 const submit=(task:Awaited<ReturnType<typeof create>>,goal:number,fact:number,report=makeReport(fact))=>proposeGoalAcceptance(db,task.id,goal,fact,'fixture',undefined,undefined,report);
 const artifact=async(id:number)=>(await db.query('SELECT * FROM findings WHERE id=$1',[id])).rows[0]!;

 await t.test('missing or incomplete reports reject completion without mutating goals',async()=>{
  const task=await create(),{goal,fact}=await nodes(task);
  await assert.rejects(proposeGoalAcceptance(db,task.id,goal,fact),/completion_report/);
  await assert.rejects(submit(task,goal,fact,{...makeReport(fact),steps:[]}),/completion_report/);
  assert.equal((await db.exploration(task.exploration_id).getNode(goal))?.state,'open');
  assert.equal((await db.query('SELECT count(*) n FROM goal_acceptance WHERE task_id=$1',[task.id])).rows[0]?.n,'0');
  await assert.rejects(db.query("UPDATE tasks SET status='done',manual_completed=true WHERE id=$1",[task.id]),/finding/);
 });

 await t.test('report write failure rolls back finding, proof and goal state',async()=>{
  const task=await create(),{goal,fact}=await nodes(task);
  await db.query(`CREATE FUNCTION reject_completion_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.goal_id IS NOT NULL THEN RAISE EXCEPTION 'fixture disk failure'; END IF; RETURN NEW; END $$;
   CREATE TRIGGER reject_completion_fixture BEFORE INSERT ON findings FOR EACH ROW EXECUTE FUNCTION reject_completion_fixture()`);
  try{await assert.rejects(submit(task,goal,fact),/fixture disk failure/);}finally{await db.query('DROP TRIGGER reject_completion_fixture ON findings');}
  assert.equal((await db.query("SELECT count(*) n FROM exploration_nodes WHERE exploration_id=$1 AND kind='finding'",[task.exploration_id])).rows[0]?.n,'0');
  assert.equal((await db.exploration(task.exploration_id).getNode(goal))?.state,'open');
 });

 await t.test('saved finding contains full evidence and process; retries do not duplicate or churn versions',async()=>{
  const task=await create(),{goal,fact}=await nodes(task);
  const result=await submit(task,goal,fact),f=await artifact(result.completion_finding_id);
  assert.equal(result.met,true);assert.equal(result.completion_satisfied,true);assert.equal(f.severity,'info');assert.equal(f.vulnclass,'目标达成');
  assert.ok(String(f.report).includes(rawEvidence));assert.match(String(f.report),/执行过程/);assert.match(String(f.report),/验收结果/);assert.match(String(f.report),/范围与限制/);
  assert.equal((await db.query('SELECT finding_readable($1) visible',[f.id])).rows[0]?.visible,true);
  const before=(await db.exploration(task.exploration_id).getNode(result.completion_finding_node_id))!.content_version;
  const retry=await submit(task,goal,fact);assert.equal(retry.completion_finding_id,result.completion_finding_id);assert.equal(retry.acceptance_id,result.acceptance_id);
  assert.equal((await db.exploration(task.exploration_id).getNode(result.completion_finding_node_id))!.content_version,before);
  assert.equal((await artifact(result.completion_finding_id)).evidence_version,f.evidence_version);
 });

 for(const operator of ['AND','OR'] as const)await t.test(`${operator} requires report-backed proofs under its own completion rule`,async()=>{
  const task=await create();await db.tasks().setGoalOperator(task.id,operator);
  const a=await nodes(task,'Goal A'),b=await nodes(task,'Goal B');
  const first=await submit(task,a.goal,a.fact);assert.equal(first.completion_satisfied,operator==='OR');
  if(operator==='AND')await assert.rejects(db.query("UPDATE tasks SET status='done' WHERE id=$1",[task.id]),/目标完成条件/);
  const second=await submit(task,b.goal,b.fact);assert.equal(second.completion_satisfied,true);
  assert.notEqual(first.completion_finding_id,second.completion_finding_id);
  await db.query("UPDATE tasks SET status='done' WHERE id=$1",[task.id]);
  await db.query('DELETE FROM findings WHERE id=$1',[second.completion_finding_id]);
  assert.equal((await db.query('SELECT task_display_status($1) status',[task.id])).rows[0]?.status,operator==='OR'?'done':'needs_attention');
  await db.query('DELETE FROM findings WHERE id=$1',[first.completion_finding_id]);
  assert.equal((await db.query('SELECT task_display_status($1) status',[task.id])).rows[0]?.status,'needs_attention');
 });

 await t.test('changed primary/supporting evidence invalidates the report until refreshed; blank or stale report cannot complete',async()=>{
  const task=await create(),{goal,fact}=await nodes(task);
  const extra=await db.exploration(task.exploration_id).addNode('fact',{summary:'Extra',evidence:'Additional observation'},0,'confirmed','user',[]);
  const r=makeReport(fact);r.steps.push({action:'Read additional observation',observation:'Observed extra evidence',evidence_node_ids:[extra]});
  const original=await submit(task,goal,fact,r);
  await db.query("UPDATE exploration_nodes SET payload=payload||'{\"evidence\":\"Changed observation\"}' WHERE id=$1",[extra]);
  assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
  const refreshed=await submit(task,goal,fact,r);assert.equal(refreshed.completion_finding_id,original.completion_finding_id);
  await db.query("UPDATE findings SET report='' WHERE id=$1",[refreshed.completion_finding_id]);
  assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
  await submit(task,goal,fact,r);
  await db.query("UPDATE findings SET report='Only a success claim, no process' WHERE id=$1",[refreshed.completion_finding_id]);
  assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
  await submit(task,goal,fact,r);
  await db.query('UPDATE findings SET report_evidence_version=-1 WHERE id=$1',[refreshed.completion_finding_id]);
  assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
 });

 await t.test('foreign evidence is rejected; authorized inherited evidence is explicit and revocation invalidates it',async()=>{
  const source=await create(),other=await nodes(source),task=await create(),own=await nodes(task);
  const r=makeReport(own.fact);r.steps.push({action:'Use source observation',observation:'Source evidence supports this step',evidence_node_ids:[other.fact]});
  await assert.rejects(submit(task,own.goal,own.fact,r),/来源任务/);
  await db.query('INSERT INTO task_relations(task_id,source_task_id) VALUES($1,$2)',[task.id,source.id]);
  const proof=await submit(task,own.goal,own.fact,r);assert.equal(proof.completion_satisfied,true);
  await db.query('DELETE FROM task_relations WHERE task_id=$1',[task.id]);
  assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
 });

 await t.test('coverage proof remains valid after its report is stored and cannot invent coverage',async()=>{
  const task=await create(),{goal,fact}=await nodes(task,'资产测试覆盖度达到100%');
  await assert.rejects(submit(task,goal,fact),/覆盖度未达成/);
  const aid=Number((await db.query("INSERT INTO assets(type,ip) VALUES('ip','192.0.2.1') RETURNING id")).rows[0]!.id);
  await db.query('INSERT INTO task_asset_links(task_id,asset_id) VALUES($1,$2)',[task.id,aid]);
  await db.query('INSERT INTO exploration_anchors(node_id,asset_id) VALUES($1,$2)',[fact,aid]);
  await db.query(`UPDATE exploration_nodes SET payload=payload||'{"scope":{"tested":"fixture asset"},"writeback":{"coverage_eligible":true}}' WHERE id=$1`,[fact]);
  const result=await submit(task,goal,fact);assert.equal(result.verification,'host_verified');assert.equal(result.completion_satisfied,true);
  assert.deepEqual((await artifact(result.completion_finding_id)).asset_ids,[aid]);
  assert.equal((await submit(task,goal,fact)).completion_satisfied,true);
 });
});
