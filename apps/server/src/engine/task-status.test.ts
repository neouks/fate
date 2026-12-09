import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import Fastify from 'fastify';
import {postgresDSN} from '../config/index.js';
import {Database} from '../db/index.js';
import {goalIntegritySQL} from '../db/goal-integrity-migration.js';
import {Coordinator} from './coordinator.js';
import {Engine} from './engine.js';
import {registerCompatRoutes} from '../http/routes/compat.js';
import {hintTool} from '../tools/hints.js';
import {roleExecutionGuard} from '../agent/roles.js';
import {registerTaskRoutes} from '../http/routes/tasks.js';
import {addIntentTool} from '../tools/intents.js';
import {runContext} from '../tools/context.js';
import {proposeGoalAcceptance} from '../db/goal-integrity.js';

test('human task lifecycle and post-completion dispatch (isolated PostgreSQL schema)',{skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
  const schema='task_status_test_'+randomUUID().replaceAll('-','');
  const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
  const app=Fastify();
  t.after(async()=>{await app.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
  for(const file of ['schema.sql','graph-maintenance.sql','intent-work-index.sql','planner-context-deltas.sql','graph-projection.sql','asset-context.sql'])
    await db.query(readFileSync(new URL('../db/sql/'+file,import.meta.url),'utf8'));
  await db.query(goalIntegritySQL);
  const coordinator=new Coordinator(db,3);
  // Exercise the production control/dispatch paths without starting model or target work.
  const engine=Object.create(Engine.prototype) as Engine;
  Object.assign(engine,{db,coordinator,rt:()=>undefined,notify:()=>{},stopMainChat:async()=>{},run:async()=>{},stop:async()=>{}});
  app.decorate('db',db);app.decorate('engine',engine);registerTaskRoutes(app);registerCompatRoutes(app);
  const create=()=>db.tasks().createTaskWithOptions('Synthetic lifecycle test','Synthetic goal',{timeoutSeconds:60,coverageEnabled:false});
  const prove=async(task:Awaited<ReturnType<typeof create>>)=>{
    const goal=await db.exploration(task.exploration_id).addGoal({text:'Synthetic verified conclusion'},'user');
    const fact=await db.exploration(task.exploration_id).addNode('fact',{summary:'Synthetic evidence',evidence:'Fixture proof'},0,'confirmed','user',[]);
    const proof=await proposeGoalAcceptance(db,task.id,goal,fact,'fixture');
    return {goal,fact,proof};
  };
  const verified=async()=>{const task=await create();await prove(task);return task;};
  const set=(id:number,status:string)=>app.inject({method:'PATCH',url:`/api/tasks/${id}/status`,payload:{status}});
  const raw=async(id:number)=>(await db.query('SELECT *,task_display_status(id) display_status FROM tasks WHERE id=$1',[id])).rows[0]!;

  await t.test('manual completion requires neither goals nor findings and survives schema reload',async()=>{
    const task=await create();
    const response=await set(task.id,'done');assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().status,'done');assert.match(response.json().status_reason,/手工标记完成/);
    assert.equal((await raw(task.id)).manual_completed,true);
    assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
    await db.query(goalIntegritySQL);
    assert.equal((await raw(task.id)).display_status,'done');
    assert.equal((await db.query("SELECT count(*) n FROM activity WHERE exploration_id=$1 AND metadata->>'source'='user'",[task.exploration_id])).rows[0]?.n,'1');
  });

  await t.test('manual completion preserves unverified goals and is not revoked by goal or evidence changes',async()=>{
    const task=await create(),{goal,fact}=await prove(task);
    const open=await db.exploration(task.exploration_id).addGoal({text:'Still unverified'},'user');
    assert.equal((await set(task.id,'done')).statusCode,200);
    assert.equal((await db.exploration(task.exploration_id).getNode(open))?.state,'open');
    await db.query("UPDATE exploration_nodes SET payload=payload||'{\"evidence\":\"Changed\"}' WHERE id=$1",[fact]);
    await db.query("UPDATE exploration_nodes SET payload=payload||'{\"text\":\"Changed goal\"}' WHERE id=$1",[goal]);
    await db.exploration(task.exploration_id).addGoal({text:'New goal'},'user');
    await db.query('DELETE FROM exploration_nodes WHERE id=$1',[open]);
    await db.tasks().setGoalOperator(task.id,'OR');
    assert.equal((await raw(task.id)).display_status,'done');
    assert.equal((await db.exploration(task.exploration_id).executionCounts()).goalsSatisfied,false);
    assert.equal((await db.query('SELECT count(*) n FROM findings WHERE task_id=$1',[task.id])).rows[0]?.n,'0');
  });

  await t.test('all supported non-running states update timestamps and flags; invalid/archived/deleted tasks reject edits',async()=>{
    const task=await verified();
    for(const status of ['failed','timeout','needs_attention','paused','done']){
      const response=await set(task.id,status);assert.equal(response.statusCode,200,response.body);
      const row=await raw(task.id);assert.equal(row.display_status,status);assert.equal(row.queued,false);
      assert.equal(Boolean(row.completed_at),['done','failed','timeout'].includes(status));
      assert.equal(row.manual_completed,status==='done');assert.equal(row.paused,status==='paused');
    }
    assert.equal((await set(task.id,'queued')).statusCode,400);
    await db.query('UPDATE tasks SET archived_at=now() WHERE id=$1',[task.id]);assert.equal((await set(task.id,'running')).statusCode,404);
    await db.query('UPDATE tasks SET archived_at=NULL,deleted_at=now() WHERE id=$1',[task.id]);assert.equal((await set(task.id,'done')).statusCode,404);
    assert.equal((await set(999999,'done')).statusCode,404);
  });

  await t.test('active worker/chat leases and pending pause do not veto manual completion',async()=>{
    const task=await create();
    const token=await coordinator.acquire(task.id);assert.ok(token);
    await db.query("INSERT INTO runtime_session_leases(key,token,expires_at) VALUES($1,'token',now()+interval '1 minute')",[`main:${task.id}:0`]);
    await db.tasks().applyTaskPause(task.id);
    const response=await set(task.id,'done');assert.equal(response.statusCode,200,response.body);
    assert.equal((await raw(task.id)).display_status,'done');
    assert.equal((await raw(task.id)).paused,false);
    assert.equal((await db.query('SELECT stop_requested FROM runtime_session_leases WHERE key=$1',[`main:${task.id}:0`])).rows[0]?.stop_requested,true);
    assert.equal((await db.exploration(task.exploration_id).claimNextWorker('late-worker')),null);
    assert.equal((await db.tasks().setTaskStatusGuarded(task.id,'timeout')),false);
    await coordinator.release(task.id,token);
    await db.query('DELETE FROM runtime_session_leases WHERE key=$1',[`main:${task.id}:0`]);
  });

  for(const hasRuntime of [false,true])await t.test(`slow cleanup does not delay manual completion (runtime=${hasRuntime})`,async()=>{
    const task=await create(),stop=engine.stop,stopMainChat=engine.stopMainChat,rt=(engine as any).rt;
    let release!:()=>void;
    const pending=()=>new Promise<void>(resolve=>{release=resolve;});
    (engine as any).rt=()=>hasRuntime?{}:undefined;
    engine.stop=pending;engine.stopMainChat=pending;
    try{
      const response=await set(task.id,'done');assert.equal(response.statusCode,200,response.body);
      assert.equal((await raw(task.id)).display_status,'done');
      assert.ok(release,'background cleanup was started');
    }finally{release?.();engine.stop=stop;engine.stopMainChat=stopMainChat;(engine as any).rt=rt;}
  });

  for(const operator of ['AND','OR'])await t.test(`${operator}: completed task accepts Main add_intent and Worker claim despite old satisfied goals`,async()=>{
    const task=await create(),exp=task.exploration_id;
    await db.query('UPDATE tasks SET goal_operator=$2 WHERE id=$1',[task.id,operator]);
    const goal=await db.exploration(exp).addGoal({text:'Synthetic verified conclusion'},'user');
    const fact=await db.exploration(exp).addNode('fact',{summary:'Synthetic evidence',evidence:'Fixture proof'},0,'confirmed','user',[]);
    await proposeGoalAcceptance(db,task.id,goal,fact,'fixture');
    assert.equal((await db.exploration(exp).executionCounts()).goalsSatisfied,true);
    await db.query("UPDATE tasks SET status='done',completed_at=now(),first_run_at=now()-interval '2 hours',deadline_at=now()-interval '1 hour' WHERE id=$1",[task.id]);
    const old=await db.exploration(exp).addNode('intent',{summary:'Old unrequested work',dispatch_requested:true},5,'open','planner',[]);
    let dispatched:number|undefined;
    const ctx=runContext(db,task.id,exp,'mainagent',{mainSegment:0,hooks:{dispatchIntent:async(_exp,id)=>{dispatched=id;await engine.dispatchIntent(task.id,id,0);}}});
    const result=await addIntentTool(ctx).execute('new-work',{summary:'New explicitly requested synthetic review'},undefined,undefined,undefined as never);
    assert.ok(dispatched,JSON.stringify(result));
    const after=await raw(task.id);assert.equal(after.status,'running');assert.equal(after.execution_mode,'manual');
    assert.equal(after.completed_at,null);assert.equal(after.first_run_at,null);assert.equal(after.deadline_at,null);assert.equal(after.manual_completed,false);
    assert.equal((await db.exploration(exp).getNode(old))?.payload.dispatch_requested,undefined);
    assert.equal((await db.exploration(exp).claimNextWorker('test-worker'))?.id,dispatched);
    assert.equal((await db.exploration(exp).executionCounts()).goalsSatisfied,true);
  });

  await t.test('reopen honors task concurrency and withdraws pending pause; running tasks retain execution mode',async()=>{
    const task=await verified();await set(task.id,'done');
    await db.query("INSERT INTO settings(key,value) VALUES('task_concurrency_enabled','true'),('task_concurrency_limit','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    const response=await set(task.id,'running');assert.equal(response.statusCode,200,response.body);
    const row=await raw(task.id);assert.equal(row.queued,true);assert.equal(row.execution_mode,'manual');
    await db.query("UPDATE settings SET value='false' WHERE key='task_concurrency_enabled'");
    await set(task.id,'paused');await set(task.id,'running');
    assert.equal((await raw(task.id)).queued,false);
    assert.equal((await db.query("SELECT count(*) n FROM runtime_task_commands WHERE task_id=$1 AND status='pending'",[task.id])).rows[0]?.n,'0');
    const active=await create();await set(active.id,'running');
    assert.equal((await raw(active.id)).execution_mode,'managed');
  });

  await t.test('reopening through paused or needs-attention also resets expired clocks and uses manual mode',async()=>{
    for(const status of ['paused','needs_attention']){
      const task=await verified();await set(task.id,'done');
      await db.query("UPDATE tasks SET first_run_at=now()-interval '2 hours',deadline_at=now()-interval '1 hour' WHERE id=$1",[task.id]);
      assert.equal((await set(task.id,status)).statusCode,200);
      const row=await raw(task.id);assert.equal(row.execution_mode,'manual');assert.equal(row.deadline_at,null);assert.equal(row.first_run_at,null);
      assert.equal(row.manual_completed,false);assert.ok(row.paused_at);
      assert.equal((await set(task.id,'running')).statusCode,200);
    }
  });

  await t.test('reopen waits for prior completion cleanup and clears old grants even when already manual',async()=>{
    const task=await verified();await set(task.id,'done');
    await db.tasks().setExecutionMode(task.exploration_id,'manual');
    const old=await db.exploration(task.exploration_id).addNode('intent',{summary:'Old grant',dispatch_requested:true,resume_requested:true},5,'open','user',[]);
    const token=await coordinator.acquire(task.id);assert.ok(token);
    assert.equal((await set(task.id,'running')).statusCode,409);
    assert.equal((await raw(task.id)).status,'done');
    await coordinator.release(task.id,token);
    assert.equal((await set(task.id,'running')).statusCode,200);
    const node=await db.exploration(task.exploration_id).getNode(old);
    assert.equal(node?.payload.dispatch_requested,undefined);assert.equal(node?.payload.resume_requested,undefined);
    assert.equal(await db.exploration(task.exploration_id).claimNextWorker('test-worker'),null);
  });
  await t.test('execution mode API validates input, preserves lifecycle and audits real changes',async()=>{
    const task=await create();
    const mode=(value:unknown)=>app.inject({method:'PATCH',url:`/api/tasks/${task.id}/execution-mode`,payload:{execution_mode:value}});
    for(const value of ['invalid','',null,{},1])assert.equal((await mode(value)).statusCode,400);
    assert.equal((await raw(task.id)).execution_mode,'managed');
    await set(task.id,'paused');
    const first=await mode('manual');assert.equal(first.statusCode,200,first.body);assert.equal(first.json().changed,true);
    assert.equal((await raw(task.id)).paused,true,'mode switching does not resume a task');
    assert.equal((await mode('manual')).json().changed,false);
    assert.equal((await db.query("SELECT count(*) n FROM activity WHERE exploration_id=$1 AND metadata->>'event_type'='execution_mode'",[task.exploration_id])).rows[0]?.n,'1');
    assert.equal((await db.query("SELECT count(*) n FROM blackboard_wakeups WHERE exploration_id=$1 AND kind='execution_mode_changed'",[task.exploration_id])).rows[0]?.n,'1');
    assert.equal((await mode('managed')).json().execution_mode,'managed');
    assert.equal((await raw(task.id)).paused,true);
    await db.query('UPDATE tasks SET archived_at=now() WHERE id=$1',[task.id]);
    assert.equal((await mode('manual')).statusCode,404);
  });

  await t.test('manual mode stops Planner admission and guards, keeps running work and permits explicit Main dispatch',async()=>{
    const task=await create(),exp=task.exploration_id,s=db.exploration(exp);
    await set(task.id,'running');
    const old=await s.addNode('intent',{summary:'pending automatic work',dispatch_requested:true},5,'open','planner',[]);
    const running=await s.addNode('intent',{summary:'active worker'},5,'running','planner',[]);
    await db.tasks().setExecutionMode(exp,'manual');
    assert.equal((await s.getNode(old))?.payload.dispatch_requested,undefined);
    assert.equal((await s.getNode(running))?.payload.dispatch_requested,true);
    await assert.rejects(s.addPlannerIntentDeduplicated({summary:'late planner output'},5,[],'planner'),/manual|手工/);
    const guard=roleExecutionGuard(runContext(db,task.id,exp,'planner'));
    assert.equal((await guard({toolName:'prove_goal'} as never))?.block,true);
    assert.equal(await s.claimNextWorker('mode-test-worker'),null);
    await engine.dispatchIntent(task.id,old);
    assert.equal((await s.claimNextWorker('mode-test-worker'))?.id,old);
    const ctx=runContext(db,task.id,exp,'mainagent');
    const receipt=await hintTool(ctx).execute('mode-hint',{message:'Synthetic pending review'},undefined,undefined,undefined as never);
    assert.match(JSON.stringify(receipt),/waiting_for_managed/);
    await db.tasks().setExecutionMode(exp,'managed');
    const next=await s.addNode('intent',{summary:'managed pending work'},5,'open','user',[]);
    assert.equal((await s.claimNextWorker('mode-test-worker-2'))?.id,next);
  });

  await t.test('late Planner completion cannot finish a task after switching to manual',async()=>{
    const task=await verified();await set(task.id,'running');
    const token=await coordinator.acquire(task.id);assert.ok(token);
    try{
      await db.tasks().setExecutionMode(task.exploration_id,'manual');
      const completed=await (engine as any).finishTask({taskID:task.id,expID:task.exploration_id,lease:token,stopped:false},'done','stale planner');
      assert.equal(completed,false);assert.equal((await raw(task.id)).status,'running');
    }finally{await coordinator.release(task.id,token);}
  });

});
