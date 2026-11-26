import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {Database,openDatabase} from '../db/index.js';
import {syncPlannerHistory} from '../db/planner-history.js';
import {Coordinator} from '../engine/coordinator.js';
import {runContext} from '../tools/context.js';
import {contextGetTool} from '../tools/context-read.js';
import {todoWriteTool} from '../tools/intents.js';

const dsn=process.env.TEST_DIRECTION_LOCKS_DSN;
test('todo review uses native read receipts without locking out its own history index',{
  skip:!dsn&&'isolated PostgreSQL required',
},async t=>{
  assert.match(new URL(dsn!).pathname,/^\/test_[a-z0-9_]+$/);
  process.env.SERIES_PG_DSN=dsn;
  const migrated=await openDatabase();await migrated.close();
  const db=new Database(new pg.Pool({connectionString:dsn,options:'-c lock_timeout=750ms'}));
  const dir=await mkdtemp(join(tmpdir(),'direction-locks-'));
  t.after(async()=>{await db.close();await rm(dir,{recursive:true,force:true});});
  const expID=await db.createExploration('local lock regression','local fixture');
  const taskID=Number((await db.query("INSERT INTO tasks(description,goal,exploration_id,status) VALUES('fixture','fixture',$1,'running') RETURNING id",[expID])).rows[0]!.id);
  const coordinator=new Coordinator(db,3),token=(await coordinator.acquire(taskID))!;
  const ctx=runContext(db,taskID,expID,'planner',{hooks:{assertOwnership:async tx=>{
    await coordinator.assert(taskID,token,tx);
    await tx.query('SELECT id FROM tasks WHERE id=$1 FOR SHARE',[taskID]);
  }}});
  const nodeID=await db.exploration(expID).addNode('fact',{summary:'local evidence',evidence:'fixture bytes',scope:{tested:'local fixture'}},0,'confirmed','fixture',[]);
  const result=await contextGetTool(ctx).execute('read',{items:[{ref:`node:${nodeID}`,view:'detail',field:''}]});
  assert(!result.isError,JSON.stringify(result));
  const file=join(dir,'planner.jsonl');
  const header={type:'session',version:3,id:'fixture-session',timestamp:new Date().toISOString(),cwd:dir};
  const receipt={type:'message',id:'read-receipt',parentId:null,timestamp:new Date().toISOString(),message:{role:'toolResult',toolCallId:'read',toolName:'context_get',content:result.content,isError:false,timestamp:Date.now()}};
  await writeFile(file,[header,receipt].map(x=>JSON.stringify(x)).join('\n')+'\n');
  // Production plannerState flushes/indexes through a separate connection.
  // Empty in-memory entries ensure the test actually uses the native index.
  ctx.sessionEntries=()=>[];
  let syncs=0;
  ctx.plannerState=async()=>{
    syncs++;
    const snapshot=await syncPlannerHistory(db,taskID,expID,file);
    await coordinator.renew(taskID,token);
    await db.exploration(expID).appendActivity({worker:'worker',kind:'status',summary:'concurrent activity'});
    return snapshot;
  };
  const closed={content:'checked local fixture',status:'completed' as const,review:{state:'closed' as const,basis:[{node_id:nodeID,version:0}],scope:'local fixture',reason:'verified receipt'}};
  const saved=await todoWriteTool(ctx).execute('close',{todos:[closed]});
  assert(!saved.isError,JSON.stringify(saved));
  assert.equal(syncs,1);
  assert.deepEqual((await db.query('SELECT planner_todos FROM explorations WHERE id=$1',[expID])).rows[0]!.planner_todos,[closed]);
  assert.equal(Number((await db.query("SELECT count(*) n FROM activity WHERE exploration_id=$1 AND metadata->>'event_type'='direction_review'",[expID])).rows[0]!.n),1);
  // A saved review still needs no new read; changed evidence must be rejected.
  assert(!(await todoWriteTool(ctx).execute('preserve',{todos:[closed]})).isError);
  await t.test('queued todo review and graph writer use the same lock order',async()=>{
    const snapshot=await ctx.plannerState!(),sync=ctx.plannerState;
    ctx.plannerState=async()=>snapshot;
    const graph=await db.pool.connect();let pending:ReturnType<ReturnType<typeof todoWriteTool>['execute']>|undefined;
    try{
      await graph.query('BEGIN');await graph.query('SELECT pg_advisory_xact_lock($1)',[-expID]);
      const pid=Number((await graph.query('SELECT pg_backend_pid() pid')).rows[0].pid);
      pending=todoWriteTool(ctx).execute('concurrent-review',{todos:[closed]});
      let waiting=false;
      for(let i=0;i<50&&!waiting;i++){
        waiting=!!(await db.query('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))',[pid])).rowCount;
        if(!waiting)await delay(10);
      }
      assert(waiting,'todo writer must wait for the graph queue lock');
      // Before the fix todo_write held this row while waiting for graph's lock.
      await graph.query('UPDATE explorations SET view_revision=view_revision+1 WHERE id=$1',[expID]);
      await graph.query('COMMIT');
      const result=await pending;assert(!result.isError,JSON.stringify(result));
    }finally{await graph.query('ROLLBACK');graph.release();await pending;ctx.plannerState=sync;}
  });
  await db.query("UPDATE exploration_nodes SET payload=payload||'{\"detail\":\"changed\"}'::jsonb WHERE id=$1",[nodeID]);
  const stale=await todoWriteTool(ctx).execute('stale',{todos:[{...closed,review:{...closed.review,reason:'changed decision'}}]});
  assert(stale.isError);
  assert.match(JSON.stringify(stale),/依据已变化/);
  await coordinator.assert(taskID,token);
  const intentID=await db.exploration(expID).addNode('intent',{summary:'recover original intent'},0,'running','fixture',[]);
  await db.query("UPDATE exploration_nodes SET owner='work#old' WHERE id=$1",[intentID]);
  await db.transaction(async tx=>{await coordinator.assert(taskID,token,tx);await tx.exploration(expID).resetRunningIntents();});
  const recovered=await db.exploration(expID).getNode(intentID);
  assert.equal(recovered?.state,'open');assert(!recovered?.owner);assert.equal(recovered?.payload.resume_requested,true);
});

test('queue lock timeout does not return an aborted transaction to the pool',{
  skip:!dsn&&'isolated PostgreSQL required',
},async t=>{
  assert.match(new URL(dsn!).pathname,/^\/test_[a-z0-9_]+$/);
  const pool=new pg.Pool({connectionString:dsn,max:1,options:'-c lock_timeout=100ms'}),db=new Database(pool);
  const blocker=new pg.Client({connectionString:dsn});await blocker.connect();
  t.after(async()=>{await blocker.end();await db.close();});
  const expID=await db.createExploration('queue timeout fixture','local fixture');
  for(const action of [()=>db.exploration(expID).resetRunningIntents(),()=>db.tasks().setExecutionMode(expID,'manual')]){
    await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock($1)',[-expID]);
    await assert.rejects(action(),/lock timeout/);
    await blocker.query('ROLLBACK');
    assert.equal((await db.query('SELECT 1 ok')).rows[0]!.ok,1);
  }
});
