import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {appendFile,mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import pg from 'pg';
import {plannerSessionFile} from '../agent/planner-memory.js';
import {recoverPlannerRoundSettlement} from '../agent/planner-round-recovery.js';
import {postgresDSN} from '../config/index.js';
import {readPlannerReport} from '../http/routes/planner-report.js';
import {addIntentTool} from '../tools/intents.js';
import {goalIntegritySQL} from './goal-integrity-migration.js';
import {restoreConfiguredGoal} from './goals-bootstrap.js';
import {Database} from './index.js';
import {migrateOperationJournal} from './operation-journal.js';
import {pendingPlannerDispatchRound,settlePlannerDispatchRound} from './planner-dispatch-progress.js';
import {beginPlannerDisplayRound,PLANNER_ROUND_SETTLEMENT_ENTRY,type PlannerRoundSettlement} from './planner-rounds.js';

test('Planner recovers empty rounds without scheduling template work',{
  skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:45_000,
},async t=>{
  const dsn=postgresDSN().dsn;
  const admin=new pg.Client({connectionString:dsn});
  const schema='dispatch_progress_'+randomUUID().replaceAll('-','');
  const dataDir=await mkdtemp(join(tmpdir(),'fate-dispatch-progress-'));
  await admin.connect();
  await admin.query('CREATE SCHEMA '+schema);
  const pool=new pg.Pool({connectionString:dsn,options:'-c search_path='+schema+' -c jit=off'});
  const db=new Database(pool);
  t.after(async()=>{
    await db.close();
    try{await admin.query('DROP SCHEMA '+schema+' CASCADE');}
    finally{await admin.end();await rm(dataDir,{recursive:true,force:true});}
  });
  for(const file of ['schema','finding-reproduction','planner-context-deltas','graph-projection','planner-rounds','planner-history']){
    const sql=readFileSync(new URL('./sql/'+file+'.sql',import.meta.url),'utf8');
    // Receipt lookups do not use the optional text-search index. Keep the test's
    // search path isolated from other schemas and their installed extensions.
    await db.query(sql.replace(/^CREATE EXTENSION IF NOT EXISTS pg_trgm;\n/m,'').replace(/^CREATE INDEX IF NOT EXISTS planner_history_literal .*;\n/m,''));
  }
  await db.query(goalIntegritySQL);
  await migrateOperationJournal(db);
  await db.query(`INSERT INTO explorations(id,goal) VALUES(1,'Catalogue items');
    INSERT INTO tasks(id,exploration_id,description,goal,status,first_run_at)
    VALUES(1,1,'Catalogue items','Catalogue items','running',now());
    INSERT INTO exploration_nodes(exploration_id,kind,state,payload) VALUES
    (1,'goal','open','{"text":"Count catalogue items"}'),(1,'goal','open','{"text":"List missing labels"}');`);
  const graph=db.exploration(1);
  const held=await graph.addNode('intent',{summary:'Interrupted catalogue import',operation_review_deferred:true},5,'paused','planner',[]);
  await db.query(`INSERT INTO worker_operations(task_id,intent_id,execution_id,tool_call_id,tool_name,fingerprint,status)
    VALUES(1,$1,gen_random_uuid(),'fixture','fixture','fixture','uncertain')`,[held]);
  const start=(id:string)=>beginPlannerDisplayRound(db,1,id,1);
  const receipt=(roundID:string,status:PlannerRoundSettlement['status']='completed'):PlannerRoundSettlement=>
    ({roundID,status,contextIDs:[],wakeupIDs:[]});
  const settle=(roundID:string,settlement=receipt(roundID))=>db.transaction(tx=>settlePlannerDispatchRound(tx,1,1,roundID,settlement));
  async function round(id:string){await start(id);return settle(id);}
  const streak=async()=> (await db.query('SELECT rounds_without_intent FROM planner_dispatch_progress WHERE exploration_id=1')).rows[0]?.rounds_without_intent;
  const templates=async()=> (await db.query(`SELECT id FROM exploration_nodes WHERE exploration_id=1 AND kind='intent'
    AND payload ? 'planner_fallback_round' ORDER BY id`)).rows.map(row=>Number(row.id));
  const notices=async()=> (await db.query(`SELECT (metadata->>'rounds_without_intent')::int AS rounds
    FROM activity WHERE exploration_id=1 AND metadata->>'event_type'='planner_dispatch_stalled' ORDER BY id`)).rows.map(row=>row.rounds);

  const file=plannerSessionFile(dataDir,1);
  const timestamp=new Date().toISOString();
  await mkdir(dirname(file),{recursive:true});
  await writeFile(file,JSON.stringify({type:'session',version:3,id:'catalogue-fixture',timestamp,cwd:dataDir})+'\n');
  let parentId:string|null=null;
  async function journal(settlement:PlannerRoundSettlement){
    const id=randomUUID();
    await appendFile(file,JSON.stringify({type:'custom',id,parentId,timestamp,customType:PLANNER_ROUND_SETTLEMENT_ENTRY,data:{settlement}})+'\n');
    parentId=id;
  }
  const recover=(roundID:string)=>recoverPlannerRoundSettlement(db,{taskID:1,expID:1,dataDir,roundID});

  assert.equal(await round('1'),undefined);
  assert.equal(await settle('1'),undefined);
  assert.equal(await streak(),1);
  await start('2');
  const wakeup=(await db.query(`INSERT INTO blackboard_wakeups(exploration_id,event_key,kind)
    VALUES(1,'catalogue','bootstrap') RETURNING id`)).rows[0]!.id;
  assert.equal(await settle('2',{...receipt('2','budget'),wakeupIDs:[Number(wakeup)]}),undefined);
  assert.equal((await db.query('SELECT acknowledged_at FROM blackboard_wakeups WHERE id=$1',[wakeup])).rows[0]?.acknowledged_at,null);
  assert.equal(await streak(),2);

  await start('3');
  await journal(receipt('3')); // No context or wakeup IDs to recover through inbox matching.
  await assert.rejects(db.transaction(async tx=>{
    await settlePlannerDispatchRound(tx,1,1,'3',receipt('3'));
    throw new Error('fixture settlement rollback');
  }),/fixture settlement rollback/);
  assert.deepEqual(await templates(),[]);
  assert.deepEqual(await notices(),[]);
  assert.equal(await streak(),2);
  assert.equal(await pendingPlannerDispatchRound(db,1),'3');
  const recovered=await recover('3');
  assert.deepEqual(recovered,receipt('3'));
  await Promise.all([settle('3',recovered),settle('3',recovered)]);
  assert.deepEqual(await notices(),[3]);
  assert.deepEqual(await templates(),[]);
  assert.equal(await streak(),3);
  assert.equal(await pendingPlannerDispatchRound(db,1),undefined);
  const offsets={dispatch:0,steering:0};
  await db.query(`INSERT INTO activity(exploration_id,worker,kind,metadata) VALUES
    (1,'planner','round','{"turn_id":"2","event_type":"planner_round_start"}'),
    (1,'planner','result','{"turn_id":"2","event_type":"lifecycle","status":"completed"}'),
    (1,'planner','round','{"turn_id":"3","event_type":"planner_round_start"}'),
    (1,'planner','result','{"turn_id":"3","event_type":"lifecycle","status":"completed"}')`);
  assert.equal((await readPlannerReport(db,1,'2',offsets))?.dispatch.created_total,0);
  const report=await readPlannerReport(db,1,'3',offsets);
  assert.equal(report?.dispatch.created_total,0);
  assert.equal(report?.dispatch.rounds_without_intent,3);
  assert.equal((await graph.getNode(held))?.state,'paused');

  await round('4');
  await round('5');
  assert.equal(await settle('3'),undefined); // An older replay cannot disturb the current streak.
  await round('6');
  assert.equal(await streak(),6);
  assert.deepEqual(await notices(),[3,6]);
  assert.equal(await graph.hasOpenIntent(),false);
  const planner=addIntentTool({db,role:'planner',taskID:1,expID:1,hooks:{}});
  for(const priorID of [7004,7021]){
    const refusal=await planner.execute('template-'+priorID,{intents:[{
      summary:`核对意图 #${priorID} 之后新增的结果能否推进尚未验收的目标 #1，整理剩余缺口和下一步`,
    }]});
    assert.equal(refusal.isError,true);
    assert.match(JSON.stringify(refusal.content),/PLANNER_REVIEW_TEMPLATE/);
  }
  assert.equal(await graph.hasOpenIntent(),false);

  await round('7');
  await round('8');
  await start('9');
  await graph.addNode('intent',{summary:'Count new catalogue entries'},5,'running','planner',[]);
  await journal(receipt('9'));
  const dispatchedRound=await recover('9');
  assert.deepEqual(dispatchedRound,receipt('9'));
  assert.equal(await settle('9',dispatchedRound),undefined);
  assert.equal(await streak(),0);
  assert.deepEqual(await templates(),[]);

  await start('interrupted');
  assert.equal(await recover('interrupted'),undefined);
  await db.transaction(tx=>settlePlannerDispatchRound(tx,1,1,'interrupted'));
  assert.equal(await streak(),0);
  await round('10');
  await round('11');
  await start('12');
  await db.query("UPDATE tasks SET paused=true WHERE id=1");
  assert.equal(await settle('12'),undefined);
  assert.equal(await pendingPlannerDispatchRound(db,1),'12');
  await db.query("UPDATE tasks SET paused=false,execution_mode='manual' WHERE id=1");
  assert.equal(await settle('12'),undefined);
  assert.equal(await pendingPlannerDispatchRound(db,1),'12');
  await db.query("UPDATE tasks SET execution_mode='managed',goal_operator='OR' WHERE id=1");

  const goal=(await graph.listByKind('goal',1))[0]!.id;
  const evidence=await graph.addNode('fact',{summary:'Catalogue contains two items'},0,'confirmed','system',[]);
  await db.query("UPDATE exploration_nodes SET state='met' WHERE id=$1",[goal]);
  await db.query(`INSERT INTO goal_acceptance(task_id,goal_id,goal_hash,goal_text,evidence_id,evidence_hash,method,status)
    VALUES(1,$1,goal_text_hash($1),'Count catalogue items',$2,goal_evidence_hash($2),'evidence','approved')`,[goal,evidence]);
  assert.equal((await graph.executionCounts()).goalsSatisfied,true);
  assert.equal(await settle('12'),undefined);
  assert.equal(await graph.hasOpenIntent(),false);

  await db.query("UPDATE tasks SET auto_scenario='default' WHERE id=1");
  await round('13');
  assert.equal(await streak(),3);
  assert.equal((await graph.getNode(held))?.state,'paused');
  for(const id of ['14','15','16'])await round(id);
  assert.equal(await streak(),6);
  await start('17');
  await db.query('UPDATE tasks SET auto_finish_requested_at=now() WHERE id=1');
  assert.equal(await settle('17'),undefined);
  assert.equal(await streak(),6);
  assert.deepEqual(await templates(),[]);

  await db.query('UPDATE tasks SET auto_finish_requested_at=NULL WHERE id=1');
  const failedWakeup=(await db.query(`INSERT INTO blackboard_wakeups(exploration_id,event_key,kind)
    VALUES(1,'model-retry','bootstrap') RETURNING id`)).rows[0]!.id;
  for (const id of ['18','19','20','21','22','23']) {
    await start(id);
    await journal({...receipt(id,'failed'),wakeupIDs:[Number(failedWakeup)]});
    const saved=await recover(id);
    assert.equal(saved?.status,'failed');
    await settle(id,saved);
    assert.equal(await settle(id,saved),undefined);
  }
  assert.equal((await db.query('SELECT acknowledged_at FROM blackboard_wakeups WHERE id=$1',[failedWakeup])).rows[0]?.acknowledged_at,null);
  assert.deepEqual(await templates(),[]);
  assert.deepEqual(await notices(),[3,6,3,6,9,12]);
  assert.equal(await streak(),12);

  const legacy=await graph.addNode('intent',{summary:'Historical review fixture',planner_fallback_round:'legacy'},5,'done','planner',[]);
  await db.query(`INSERT INTO activity(exploration_id,worker,kind,metadata) VALUES
    (1,'planner','round','{"turn_id":"legacy","event_type":"planner_round_start"}'),
    (1,'planner','result','{"turn_id":"legacy","event_type":"lifecycle","status":"completed"}')`);
  const storedReport=await readPlannerReport(db,1,'legacy',offsets);
  assert.equal(storedReport?.dispatch.created_total,1);
  assert.equal(storedReport?.dispatch.items[0]?.intent_id,legacy);
  assert.equal(storedReport?.dispatch.items[0]?.status,'automatic');

  await db.query(`INSERT INTO explorations(id,goal) VALUES(2,'Count catalogue labels');
    INSERT INTO tasks(id,exploration_id,description,goal,status,first_run_at)
    VALUES(2,2,'Catalogue background','Count catalogue labels','running',now());
    INSERT INTO goals_bootstrap(task_id,description,goal) VALUES(2,'Catalogue background','Count catalogue labels');`);
  const restore=()=>db.transaction(tx=>restoreConfiguredGoal(tx,2,2));
  assert.equal(await restore(),false);
  await db.query('DELETE FROM goals_bootstrap WHERE task_id=2');
  const restorations=await Promise.all([restore(),restore()]);
  assert.equal(restorations.filter(Boolean).length,1);
  const goals=await db.exploration(2).listByKind('goal');
  assert.deepEqual(goals.map(goal=>goal.payload.text),['Count catalogue labels']);

  await db.query(`INSERT INTO explorations(id,goal) VALUES(3,'Fixture auto scenario');
    INSERT INTO tasks(id,exploration_id,description,goal,status,first_run_at,auto_scenario)
    VALUES(3,3,'Fixture auto scenario','','running',now(),'default');`);
  for(const turnID of ['auto-1','auto-2','auto-3']){
    await beginPlannerDisplayRound(db,3,turnID,3);
    await db.transaction(tx=>settlePlannerDispatchRound(tx,3,3,turnID,receipt(turnID)));
  }
  assert.equal(await db.exploration(3).hasOpenIntent(),false);
});
