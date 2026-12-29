import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import Fastify from 'fastify';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from '../db/index.js';
import {Coordinator} from './coordinator.js';
import {confirmPause,hasLocalExecutors,recoverTaskQueue} from './pause-control.js';
import {goalIntegritySQL} from '../db/goal-integrity-migration.js';
import {hasDeferredOperationReview,migrateOperationJournal,pendingTaskOperations,pendingWorkerOperations} from '../db/operation-journal.js';
import {registerOperationRoutes} from '../http/routes/operations.js';
import {registerCompatRoutes} from '../http/routes/compat.js';

test('stop checks do not wait on a stalled executor or acknowledge its exit',()=>{
  const pending=new Promise<void>(()=>{});
  const rt={work:new Map([[1,{}]]),executions:new Set([pending]),plannerReserved:false,plannerBusy:null};
  assert.ok(hasLocalExecutors(rt));
  rt.work.clear();
  assert.ok(hasLocalExecutors(rt));
  rt.executions.clear();
  assert.ok(hasLocalExecutors({...rt,plannerBusy:pending}));
  assert.ok(hasLocalExecutors({...rt,plannerReserved:true}));
  assert.equal(hasLocalExecutors(rt),false);
});

test('pause waits for local slots, remote owners and main sessions, then fences missing receipts',{
  skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:15000,
},async t=>{
  const schema='pause_'+randomUUID().replaceAll('-',''),connectionString=postgresDSN().dsn;
  const admin=new pg.Client({connectionString});
  await admin.connect();
  await admin.query('CREATE SCHEMA '+schema);
  const db=new Database(new pg.Pool({connectionString,options:'-c search_path='+schema}));
  t.after(async()=>{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();});
  await db.query(`CREATE TABLE tasks(id bigint PRIMARY KEY, paused boolean, queued boolean,deleted_at timestamptz,archived_at timestamptz,
      paused_at timestamptz,queued_at timestamptz,queue_mode text,status text DEFAULT 'running');
    CREATE TABLE runtime_task_commands(id bigserial,task_id bigint,command text,status text DEFAULT 'pending',acknowledged_at timestamptz,executor_owner text,detail text);
    CREATE UNIQUE INDEX one_pending ON runtime_task_commands(task_id,command) WHERE status='pending';
    CREATE TABLE runtime_session_leases(key text,expires_at timestamptz);
    CREATE TABLE engine_task_leases(task_id bigint,token text,expires_at timestamptz);
    CREATE TABLE engine_worker_slots(task_id bigint,token text);
    CREATE TABLE worker_operations(task_id bigint,status text,finished_at timestamptz,result jsonb);
    INSERT INTO tasks VALUES(50,false,false);
    INSERT INTO worker_operations VALUES(50,'running'),(50,'returned'),(51,'running');
    INSERT INTO engine_task_leases VALUES(50,'owner-token',now()+interval '1 minute');
    INSERT INTO engine_worker_slots VALUES(50,'owner-token')`);
  const pause=await db.tasks().applyTaskPause(50);
  assert.deepEqual(await db.tasks().applyTaskPause(50),pause);
  assert.ok(pause.commandID);
  const confirm=()=>confirmPause(db.control(),50,'owner','owner-token');
  assert.equal(await confirm(),false);
  await assert.rejects(db.transaction(tx=>new Coordinator(db,1).admit(tx,50)),/暂停尚未确认/);
  await db.query("DELETE FROM engine_worker_slots");
  assert.equal(await confirmPause(db,50,null,null),false);
  assert.equal(await confirmPause(db,50,'old','invalid-token'),false);
  await db.query("INSERT INTO runtime_session_leases VALUES('main:50:1',now()+interval '1 minute')");
  assert.equal(await confirm(),false);
  assert.equal((await db.query('SELECT status FROM runtime_task_commands')).rows[0]?.status,'pending');
  await db.query('DELETE FROM runtime_session_leases');
  await db.transaction(async tx=>{
    await tx.query('SELECT id FROM tasks WHERE id=50 FOR UPDATE');
    assert.equal(await confirm(),false);
  });
  assert.equal(await confirm(),true);
  const ack=(await db.query('SELECT * FROM runtime_task_commands')).rows[0]!;
  assert.equal(ack.status,'acknowledged');
  assert.ok(ack.acknowledged_at);
  const rows=(await db.query('SELECT * FROM worker_operations ORDER BY task_id,status')).rows;
  assert.deepEqual(rows.map(r=>r.status),['returned','uncertain','running']);
  assert.equal(rows[1]?.result.interruption.reason,'task_paused');
  await db.query('UPDATE tasks SET paused=false');
  assert.equal(await confirm(),false);
  await db.query(`UPDATE tasks SET paused=true;
    UPDATE engine_task_leases SET expires_at=now()-interval '1 minute';
    INSERT INTO engine_worker_slots VALUES(50,'owner-token');
    INSERT INTO runtime_task_commands(task_id,command,status) VALUES(50,'pause','pending')`);
  assert.equal(await confirmPause(db,50,null,null),true);
  assert.equal((await db.query('SELECT * FROM engine_worker_slots')).rowCount,0);
});

test('task resume checks the journal atomically and preserves individual worker controls',{
  skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:15000,
},async t=>{
  const schema='resume_'+randomUUID().replaceAll('-','');
  const pool=new pg.Pool({connectionString:postgresDSN().dsn});
  const client=await pool.connect();
  t.after(async()=>{try{await client.query('ROLLBACK');}finally{client.release();await pool.end();}});
  const db=new Database(pool,client);
  await db.query('BEGIN; CREATE SCHEMA '+schema+'; SET LOCAL search_path='+schema);
  await db.query(`
    CREATE TABLE tasks(id bigint PRIMARY KEY,exploration_id bigint,paused boolean,queued boolean,status text,
      deleted_at timestamptz,archived_at timestamptz,paused_at timestamptz,queued_at timestamptz,queue_mode text,
      completed_at timestamptz,status_reason text,first_run_at timestamptz,deadline_at timestamptz);
    CREATE TABLE runtime_task_commands(task_id bigint,command text,status text);
    CREATE TABLE engine_task_leases(task_id bigint,expires_at timestamptz);
    CREATE TABLE settings(key text,value text);
    CREATE FUNCTION task_chain_exhausted(bigint) RETURNS boolean LANGUAGE SQL AS 'SELECT false';
    CREATE TABLE exploration_nodes(id bigint PRIMARY KEY,exploration_id bigint,state text,payload jsonb,
      kind text DEFAULT 'intent',owner text DEFAULT '',completed_at timestamptz,blocked_reason text);
    CREATE TABLE worker_operations(id bigint,task_id bigint,intent_id bigint,status text,volatile boolean DEFAULT false);
    INSERT INTO tasks(id,exploration_id,paused,queued,status) VALUES (1,10,true,false,'running'),(2,20,false,false,'running');
    INSERT INTO runtime_task_commands VALUES(1,'pause','acknowledged');
    INSERT INTO exploration_nodes(id,exploration_id,state,payload) VALUES
      (11,10,'paused','{"execution_stop":{"reason":"task_paused"},"progress":{"page":4},"dispatch_requested":true}'),
      (12,10,'paused','{"execution_stop":{"reason":"task_paused"}}'),
      (13,10,'paused','{"execution_stop":{"reason":"intent_paused"}}'),
      (14,10,'paused','{"execution_stop":{"reason":"task_paused"},"cancelled_by_user":true}'),
      (15,10,'done','{"execution_stop":{"reason":"task_paused"}}'),
      (16,10,'paused','{"execution_stop":{"reason":"operation_uncertain"}}'),
      (17,10,'open','{"execution_stop":{"reason":"task_paused"},"resume_requested":true}'),
      (18,10,'paused','{"execution_stop":{"reason":"task_paused","accepted_result":true}}'),
      (19,10,'paused','{}'),
      (21,20,'paused','{"execution_stop":{"reason":"task_paused"}}');
    INSERT INTO worker_operations VALUES(31,1,11,'uncertain'),(32,1,12,'running'),(33,2,21,'uncertain')`);
  const coordinator=new Coordinator(db,1);
  const resume=()=>coordinator.admit(db,1,'resume');
  const states=async()=> (await db.query('SELECT state FROM exploration_nodes ORDER BY id')).rows.map(r=>r.state);
  const original=await states();
  await assert.rejects(coordinator.admit(db,1),{statusCode:409,code:'WORKER_OPERATION_REVIEW_REQUIRED'});
  assert.equal((await db.query('SELECT paused FROM tasks WHERE id=1')).rows[0]?.paused,true);
  assert.deepEqual(await states(),original);
  await db.query("UPDATE worker_operations SET status='confirmed' WHERE id=31; UPDATE worker_operations SET status='returned',volatile=true WHERE id=32");
  await assert.rejects(coordinator.admit(db,1),{code:'WORKER_OPERATION_REVIEW_REQUIRED'});
  assert.deepEqual(await states(),original);
  await db.query("UPDATE worker_operations SET volatile=false WHERE id=32");
  await assert.rejects(coordinator.admit(db,1),/由用户确认/);
  assert.deepEqual(await states(),original);
  await db.query("INSERT INTO settings VALUES ('task_concurrency_enabled','true'),('task_concurrency_limit','1')");
  assert.equal(await resume(),false);
  assert.deepEqual((await db.query('SELECT paused,queued FROM tasks WHERE id=1')).rows[0],{paused:false,queued:true});
  assert.deepEqual(await states(),['open','open',...original.slice(2)]);
  const node=(await db.query('SELECT payload FROM exploration_nodes WHERE id=11')).rows[0]!;
  assert.deepEqual(node.payload,{execution_stop:{reason:'task_paused'},progress:{page:4},dispatch_requested:true});
  await db.query("UPDATE tasks SET paused=true WHERE id=2");
  assert.equal(await resume(),true);
  assert.equal(await resume(),true);
  assert.deepEqual(await states(),['open','open',...original.slice(2)]);
  assert.equal((await db.query('SELECT * FROM worker_operations')).rowCount,3);
});

test('executor recovery and explicit resume isolate missing receipts to affected Workers',{
  skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000,
},async t=>{
  const schema='recovery_'+randomUUID().replaceAll('-','');
  const pool=new pg.Pool({connectionString:postgresDSN().dsn});
  const client=await pool.connect();
  t.after(async()=>{try{await client.query('ROLLBACK');}finally{client.release();await pool.end();}});
  const db=new Database(pool,client);
  await db.query('BEGIN; CREATE SCHEMA '+schema+'; SET LOCAL search_path='+schema);
  for(const file of ['schema','command-gate','usage-ledger','finding-reproduction','intent-work-index','planner-context-deltas','asset-context','graph-projection'])
    await db.query(readFileSync(new URL('../db/sql/'+file+'.sql',import.meta.url),'utf8'));
  await db.query(goalIntegritySQL);
  await migrateOperationJournal(db);
  await db.query(`INSERT INTO explorations(id,goal) VALUES(10,'fixture');
    INSERT INTO tasks(id,exploration_id,description,goal,status) VALUES(1,10,'fixture','fixture','running');
    INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES
      (11,10,'intent','running','{"summary":"missing","resume_requested":true,"progress":{"page":4}}'),
      (12,10,'intent','running','{"summary":"clean","dispatch_requested":true}'),
      (13,10,'intent','paused','{"summary":"held","execution_stop":{"reason":"operation_uncertain"}}'),
      (14,10,'intent','running','{"summary":"volatile"}')`);
  await db.query(`INSERT INTO worker_operations(id,task_id,intent_id,execution_id,tool_call_id,tool_name,fingerprint,status,volatile)
    SELECT i,1,i,$1::uuid,i::text,'fixture',i::text,s,i=14
      FROM (VALUES(11,'running'),(12,'returned'),(13,'uncertain'),(14,'returned')) v(i,s)`,[randomUUID()]);
  await db.query(`INSERT INTO worker_operations(id,task_id,intent_id,execution_id,tool_call_id,tool_name,fingerprint,status)
    VALUES(21,1,11,$1,'earlier','fixture','earlier','returned')`,[randomUUID()]);
  const graph=db.exploration(10),coordinator=new Coordinator(db,1);
  const recover=()=>recoverTaskQueue(db,1,10);
  const states=async()=> (await db.query('SELECT state FROM exploration_nodes ORDER BY id')).rows.map(r=>r.state);
  assert.equal(await recover(),true);
  assert.equal(await recover(),true);
  assert.equal((await db.query('SELECT count(*) FROM runtime_task_commands')).rows[0]?.count,'0');
  assert.equal((await db.query('SELECT count(*) FROM activity')).rows[0]?.count,'1');
  assert.deepEqual(await states(),['paused','open','paused','paused']);
  const held=(await db.query('SELECT payload FROM exploration_nodes WHERE id=11')).rows[0]!.payload;
  assert.equal(held.resume_requested,undefined);
  assert.equal(held.progress.page,4);
  assert.equal(held.execution_stop.operations[0].ref,'operation:11');
  assert.match((await db.query('SELECT summary FROM activity')).rows[0]?.summary,/#11.*#13.*#14/);
  const resume=()=>coordinator.admit(db,1,'resume');
  assert.deepEqual((await db.query('SELECT paused,queued,execution_mode FROM tasks WHERE id=1')).rows[0],
    {paused:false,queued:false,execution_mode:'managed'});
  assert.deepEqual(await states(),['paused','open','paused','paused']);
  assert.equal(await recover(),true);
  const pending=await pendingTaskOperations(db,1,10);
  assert.deepEqual(pending.map(row=>[Number(row.intent_id),row.deferred]),[[11,true],[13,true],[14,true]]);
  for(const id of [11,13,14]){
    assert.equal((await pendingWorkerOperations(db,id,true))[0]?.status,'uncertain');
    assert.equal(await graph.claimNextWorker('fixture',intent=>intent.id===id),null);
  }
  const app=Fastify().decorate('db',db);
  t.after(()=>app.close());
  registerOperationRoutes(app);
  const history=await app.inject({method:'GET',url:'/api/tasks/1/operations?intent_id=11&limit=1'});
  assert.equal(history.statusCode,200,history.body);
  assert.equal(history.json().items[0]?.status,'uncertain');
  const retiredRoute=await app.inject({method:'POST',url:'/api/tasks/1/operations/11/resolve'});
  assert.equal(retiredRoute.statusCode,404);
  assert.equal((await graph.claimNextWorker('fixture'))?.id,12);
  assert.deepEqual(await states(),['paused','running','paused','paused']);
  await db.tasks().applyTaskPause(1);
  assert.equal(await confirmPause(db,1,null,null),true);
  assert.equal(await resume(),true);
  assert.equal(await recover(),true);
  assert.deepEqual(await states(),['paused','open','paused','paused']);
  assert.deepEqual(await pendingTaskOperations(db,1,10),pending);

  await db.query(`INSERT INTO explorations(id,goal) VALUES(30,'accounting fixture');
    INSERT INTO tasks(id,exploration_id,description,goal,status) VALUES(3,30,'fixture','fixture','running')`);
  const accounting=db.exploration(30);
  const add=(args:Record<string,unknown>)=>accounting.addPlannerIntentDeduplicated({summary:'accounting',...args},1,[],'planner');
  const first=await add({});
  await db.query(`UPDATE exploration_nodes SET state='blocked',payload=payload||'{"execution_stop":{"reason":"token_usage_unknown"}}' WHERE id=$1`,[first.id]);
  await db.query(`INSERT INTO llm_usage_ledger(request_id,task_id,intent_id,scope_key,role,model,status,created_at)
    VALUES('lost',3,$1,'fixture','worker','fixture','aborted',now())`,[first.id]);
  const retry={retry_of:first.id,retry_kind:'transient_failure',retry_reason:'fixture'};
  await assert.rejects(add(retry),/用量仍待核对/);
  await db.query("UPDATE llm_usage_ledger SET quality='not_sent' WHERE request_id='lost'");
  const queued=await add(retry);
  assert.equal(queued.created,true);
  // Simulate a retry that was already in the queue before the upgrade.
  await db.query("UPDATE llm_usage_ledger SET quality='unknown' WHERE request_id='lost'");
  assert.equal(await accounting.claimNextWorker('fixture',n=>n.id===queued.id),null);
  const heldRetry=await accounting.getNode(queued.id);
  assert.equal(heldRetry?.state,'paused');
  assert.match(heldRetry?.blocked_reason??'',/用量仍待核对/);
  assert.equal(await graph.claimNextWorker('fixture',n=>n.id===12).then(n=>n?.id),12);

  await t.test('explicit resume restores a task that needs attention without authorizing more work',async()=>{
    await db.query(`INSERT INTO explorations(id,goal) VALUES(20,'fixture');
      INSERT INTO tasks(id,exploration_id,description,goal,status,paused,execution_mode)
        VALUES(2,20,'fixture','fixture','needs_attention',false,'manual');
      INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload) VALUES
        (22,20,'intent','paused','{"execution_stop":{"reason":"task_paused"},"dispatch_requested":true}'),
        (23,20,'intent','paused','{"summary":"already authorized","execution_stop":{"reason":"task_paused"},"dispatch_requested":true,"resume_requested":true}'),
        (24,20,'intent','open','{"summary":"awaiting authorization"}');
      INSERT INTO worker_operations(id,task_id,intent_id,execution_id,tool_call_id,tool_name,fingerprint,status)
        VALUES(22,2,22,gen_random_uuid(),'fixture','fixture','fixture','uncertain')`);
    assert.equal(await coordinator.admit(db,2,'resume'),true);
    assert.equal(await recoverTaskQueue(db,2,20),true);
    const manualGraph=db.exploration(20);
    assert.equal((await manualGraph.getNode(23))?.payload.dispatch_requested,true);
    assert.equal((await manualGraph.getNode(23))?.payload.resume_requested,true);
    assert.equal((await manualGraph.getNode(22))?.state,'paused');
    assert.equal(await manualGraph.claimNextWorker('fixture',intent=>intent.id===24),null);

    const modes=Fastify().decorate('db',db).decorate('engine',{notify:()=>{}});
    try {
      registerCompatRoutes(modes);
      const change=await modes.inject({method:'PATCH',url:'/api/tasks/2/execution-mode',payload:{execution_mode:'managed'}});
      assert.equal(change.statusCode,200,change.body);
      assert.deepEqual(change.json(),{id:'2',execution_mode:'managed',changed:true});
      assert.equal(await db.tasks().executionMode(20),'managed');
      assert.equal(await hasDeferredOperationReview(db,2,20),true);
      assert.equal(await manualGraph.claimNextWorker('fixture',intent=>intent.id===22),null);
      assert.equal(await manualGraph.claimNextWorker('fixture',intent=>intent.id===24),null);
      assert.equal((await manualGraph.claimNextWorker('fixture'))?.id,23);
    } finally {
      await modes.close();
    }
  });
});
