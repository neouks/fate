import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from '../db/index.js';
import {acknowledgePlannerContext,pendingPlannerContext} from '../db/planner-context.js';
import {idleReviewKey,isIdleReview,PlannerIdleGuard,plannerHeartbeatDue,plannerWakeupReady} from './planner-wakeup.js';

const counts={goals:3,met:0,goalsReady:true,goalsSatisfied:false,goalOperator:'AND' as const,running:0};
const key=idleReviewKey(counts,7,false,false)!;

test('idle reviews exclude active, satisfied, empty and automatic tasks',()=>{
  assert.ok(key);
  assert.equal(idleReviewKey(counts,7,true,false),null);
  assert.equal(idleReviewKey({...counts,running:1},7,false,false),null);
  assert.equal(idleReviewKey({...counts,goalOperator:'OR',met:1,goalsSatisfied:true},7,false,false),null);
  assert.equal(idleReviewKey({...counts,goals:0},7,false,false),null);
  assert.equal(idleReviewKey(counts,7,false,true),null);
});

test('only unchanged, confirmed idle reviews count towards the limit',()=>{
  for(const changed of [null,idleReviewKey(counts,8,false,false),idleReviewKey({...counts,met:1},7,false,false)]){
    const guard=new PlannerIdleGuard();
    assert.equal(guard.completed(key,key),false);
    assert.equal(guard.completed(key,key),false);
    assert.equal(guard.completed(key,changed),false);
    assert.equal(guard.completed(key,key),false);
    assert.equal(guard.completed(key,key),false);
    assert.equal(guard.completed(key,key),true);
    assert.equal(guard.completed(key,key),false);
  }
  assert.equal(isIdleReview(1,0,false,[]),false);
  assert.equal(isIdleReview(0,1,false,[]),false);
  assert.equal(isIdleReview(0,0,true,[]),false);
  assert.equal(isIdleReview(0,0,false,[{kind:'cold_summaries'},{kind:'goal'}]),false);
});

test('26 idle ticks with six index updates are bounded and pending context is preserved',{
  skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:15000,
},async t=>{
  const pool=new pg.Pool({connectionString:postgresDSN().dsn});
  const client=await pool.connect();
  t.after(async()=>{try{await client.query('ROLLBACK');}finally{client.release();await pool.end();}});
  const db=new Database(pool,client);
  await db.query(`BEGIN;
    SET LOCAL search_path=pg_temp;
    CREATE TEMP TABLE tasks(id bigint,exploration_id bigint,deleted_at timestamptz);
    CREATE TEMP TABLE exploration_context_events(id bigserial,exploration_id bigint,node_id bigint,kind text,
      subject_type text,subject_id bigint,subject_version bigint,source_task_id bigint,changed_fields text[],acknowledged_at timestamptz);
    INSERT INTO tasks VALUES(1,1,NULL)`);
  const guard=new PlannerIdleGuard();
  let calls=0,notices=0,lastPlannedAt=0;
  for(let tick=1;tick<=26;tick++){
    if(tick%4===3)await db.query("INSERT INTO exploration_context_events(exploration_id,kind,subject_type,subject_id) VALUES(1,'cold_summaries','index',1)");
    const now=tick*126500;
    const heartbeatDue=plannerHeartbeatDue({now,lastPlannedAt,heartbeatMs:600000,running:0,
      revisionChanged:false,unfinished:true,hasActiveIntent:false});
    assert.ok(plannerWakeupReady([],{now,heartbeatDue,hasControl:false,running:0}));
    if(await guard.suppressHeartbeat(db,1,key,false))continue;
    calls++;
    const pending=await pendingPlannerContext(db,1,1);
    await acknowledgePlannerContext(db,1,'fixture',pending.ids);
    const before=isIdleReview(0,0,pending.more,pending.changes)?key:null;
    if(guard.completed(before,key))notices++;
    lastPlannedAt=now;
  }
  assert.deepEqual({calls,notices},{calls:3,notices:1});
  assert.equal((await pendingPlannerContext(db,1,1)).ids.length,5);
  assert.equal(await guard.suppressHeartbeat(db,1,key,true),false);
  assert.equal(await guard.suppressHeartbeat(db,1,idleReviewKey(counts,8,false,false),false),false);
  assert.equal(await guard.suppressHeartbeat(db,1,null,false),false);
  await db.query("INSERT INTO exploration_context_events(exploration_id,kind) VALUES(2,'update'),(1,'update')");
  assert.equal(await guard.suppressHeartbeat(db,1,key,false),false);
  await db.query("UPDATE exploration_context_events SET acknowledged_at=now() WHERE exploration_id=1 AND kind='update'");
  assert.equal(await guard.suppressHeartbeat(db,1,key,false),true);
  guard.completed(null,null);
  assert.equal(await guard.suppressHeartbeat(db,1,key,false),false);
});
