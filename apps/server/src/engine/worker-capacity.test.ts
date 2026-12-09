import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from '../db/index.js';
import {goalIntegritySQL} from '../db/goal-integrity-migration.js';
import {registerConfigRoutes} from '../http/routes/config.js';
import {Coordinator,executionSnapshot,executionSnapshots} from './coordinator.js';
import {parseGlobalWorkerLimit} from './worker-capacity.js';

test('global Worker capacity defaults to 20 for existing installs without a setting',()=>{
  assert.equal(parseGlobalWorkerLimit(null),20);
  assert.equal(parseGlobalWorkerLimit('20'),20);
  assert.equal(parseGlobalWorkerLimit('128'),128);
  for(const value of ['0','129','1.5','NaN',''])assert.equal(parseGlobalWorkerLimit(value),20);
});

test('global Worker slots follow settings and snapshots (isolated PostgreSQL schema)',
  {skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
    const schema='worker_capacity_'+randomUUID().replaceAll('-','');
    const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
    const app=Fastify();app.decorate('db',db);registerConfigRoutes(app);
    let coordinator:Coordinator|undefined,taskID:number|undefined,token:string|undefined;
    t.after(async()=>{
      if(coordinator&&taskID!==undefined&&token)await coordinator.release(taskID,token);
      await app.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();
    });
    for(const file of ['schema.sql','graph-maintenance.sql','intent-work-index.sql','planner-context-deltas.sql','graph-projection.sql','asset-context.sql'])
      await db.query(readFileSync(new URL('../db/sql/'+file,import.meta.url),'utf8'));
    await db.query(goalIntegritySQL);
    await db.platform().setWorkers(32);
    const task=await db.tasks().createTaskWithOptions('Capacity fixture','Verify slots',{timeoutSeconds:60,coverageEnabled:false});
    await db.query("UPDATE tasks SET status='running' WHERE id=$1",[task.id]);
    coordinator=new Coordinator(db,32);
    taskID=task.id;
    token=await coordinator.acquire(task.id);assert.ok(token);

    const initialSettings=await app.inject({method:'GET',url:'/api/settings'});
    assert.equal(initialSettings.statusCode,200,initialSettings.body);
    assert.equal(initialSettings.json().global_worker_limit,20);
    assert.equal((await executionSnapshot(db,task.id)).global_limit,20);
    assert.equal((await executionSnapshots(db))(task.id).global_limit,20);
    const slots:string[]=[];
    for(let i=0;i<20;i++){
      const slot=await coordinator.workerSlot(task.id,token);
      assert.ok(slot,`slot ${i+1} should be available`);
      slots.push(slot);
    }
    assert.equal(await coordinator.workerSlot(task.id,token),undefined);
    assert.equal((await executionSnapshot(db,task.id)).available,0);

    for(const value of [0,129,1.5,'5']){
      const response=await app.inject({method:'PUT',url:'/api/settings',payload:{global_worker_limit:value}});
      assert.equal(response.statusCode,400,response.body);
    }
    const saved=await app.inject({method:'PUT',url:'/api/settings',payload:{global_worker_limit:5}});
    assert.equal(saved.statusCode,200,saved.body);
    assert.equal(saved.json().global_worker_limit,5);
    assert.equal((await executionSnapshot(db,task.id)).global_limit,5);
    assert.equal((await executionSnapshots(db))(task.id).available,0);
    assert.equal(await coordinator.workerSlot(task.id,token),undefined);
    for(const slot of slots.slice(0,16))await coordinator.releaseSlot(slot);
    assert.equal((await executionSnapshot(db,task.id)).available,1);
    assert.ok(await coordinator.workerSlot(task.id,token));
    assert.equal(await coordinator.workerSlot(task.id,token),undefined);
  });
