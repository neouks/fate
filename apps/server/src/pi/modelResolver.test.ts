import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from '../db/index.js';
import {goalIntegritySQL} from '../db/goal-integrity-migration.js';
import {registerTaskRoutes} from '../http/routes/tasks.js';
import {makeModelResolver,resolveModelProfiles} from './modelResolver.js';

test('running PI sessions route the next request to the newly selected task model',
  {skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
    const schema='model_switch_'+randomUUID().replaceAll('-','');
    const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
    const app=Fastify();app.decorate('db',db);registerTaskRoutes(app);
    t.after(async()=>{await app.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
    for(const file of ['schema.sql','graph-maintenance.sql','intent-work-index.sql','planner-context-deltas.sql','graph-projection.sql','asset-context.sql'])
      await db.query(readFileSync(new URL('../db/sql/'+file,import.meta.url),'utf8'));
    await db.query(goalIntegritySQL);
    const first=await db.platform().saveProfile({name:'first',format:'openai',model:'first-model',baseURL:'http://127.0.0.1:1/v1',apiKey:'test-key'});
    const second=await db.platform().saveProfile({name:'second',format:'openai',model:'second-model',baseURL:'http://127.0.0.1:1/v1',apiKey:'test-key'});
    const task=await db.tasks().createTaskWithOptions('Model switch fixture','Switch during execution',
      {llmProfileIDs:[first,second],timeoutSeconds:0,coverageEnabled:false});
    await db.query("UPDATE tasks SET status='running' WHERE id=$1",[task.id]);
    for(const session of ['plan','intent:1','main:0'])
      await db.query('INSERT INTO task_session_profiles(task_id,session_key,profile_id) VALUES($1,$2,$3)',[task.id,session,first]);
    const resolve=makeModelResolver(db);
    const sessions=await Promise.all((['planner','worker','mainagent'] as const).map(async role=>({role,
      source:await resolve(task.id,role,{sessionKey:role==='planner'?'plan':role==='worker'?'intent:1':'main:0'})})));
    const chosen=async(source:(typeof sessions)[number]['source'])=>
      (await source.modelRuntime.resolveModel(source.model,[],{reason:'direct',thinkingLevel:'off'})).model.id;
    for(const session of sessions)assert.equal(await chosen(session.source),'first-model',session.role);
    await sessions.find(session=>session.role==='worker')!.source.modelPolicy!.onResponse?.({
      provider:`fate-p${first}`,stopReason:'error',errorMessage:'HTTP 401 invalid API key',
    } as never);

    const switched=await app.inject({method:'PUT',url:`/api/tasks/${task.id}/llm`,payload:{llm_profile_ids:[first,second],active_llm_profile_id:second}});
    assert.equal(switched.statusCode,200,switched.body);
    assert.equal(await sessions.find(session=>session.role==='worker')!.source.modelPolicy!.failover?.(),true);
    assert.equal((await db.query('SELECT active_llm_profile_id FROM tasks WHERE id=$1',[task.id])).rows[0]?.active_llm_profile_id,String(second));
    for(const session of sessions){
      assert.equal((await resolveModelProfiles(db,task.id,session.role,{sessionKey:session.role==='planner'?'plan':session.role==='worker'?'intent:1':'main:0'})).resolution.profile_id,second);
      assert.equal(await chosen(session.source),'second-model',session.role);
    }
    await db.query('UPDATE tasks SET paused=true WHERE id=$1',[task.id]);
    const pausedSwitch=await app.inject({method:'PUT',url:`/api/tasks/${task.id}/llm`,payload:{llm_profile_ids:[first,second],active_llm_profile_id:first}});
    assert.equal(pausedSwitch.statusCode,200,pausedSwitch.body);
    for(const session of sessions)assert.equal(await chosen(session.source),'first-model',`${session.role} after pause`);
    const worker=sessions.find(session=>session.role==='worker')!.source;
    await worker.modelPolicy!.onResponse({provider:`fate-p${first}`,stopReason:'error',errorMessage:'HTTP 401 invalid API key'});
    assert.equal(await worker.modelPolicy!.failover(),true);
    assert.equal((await db.query('SELECT active_llm_profile_id FROM tasks WHERE id=$1',[task.id])).rows[0]?.active_llm_profile_id,String(second));
    assert.equal(await chosen(worker),'second-model');
  });
