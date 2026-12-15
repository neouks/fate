import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from '../db/index.js';
import {Coordinator} from './coordinator.js';
import {confirmPause,hasLocalExecutors} from './pause-control.js';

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
