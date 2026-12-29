import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Coordinator} from '../engine/coordinator.js';
import {newPriorityHints,pendingPlannerWakeups,plannerWakeupReady} from '../engine/planner-wakeup.js';
import {makeModelResolver,resolveModelProfiles} from '../pi/modelResolver.js';
import {goalIntegritySQL} from './goal-integrity-migration.js';
import {Database} from './index.js';
import {migrateOperationJournal} from './operation-journal.js';
import {failTaskModelProfile,MODEL_CHAIN_STOP_REASON,replaceTaskModelChain,taskChainExhausted} from './task-model-chain.js';

test('task model recovery after a hard failure', {skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000},async t=>{
  // One uncommitted schema, including NOTIFY. No model requests or task executors.
  const pool=new pg.Pool({connectionString:postgresDSN().dsn});
  const client=await pool.connect();
  t.after(async()=>{try{await client.query('ROLLBACK');}finally{client.release();await pool.end();}});
  const db=new Database(pool,client);
  const schema='chain_'+randomUUID().replaceAll('-','');
  await db.query('BEGIN; CREATE SCHEMA '+schema+'; SET LOCAL search_path='+schema);
  for(const file of ['schema','finding-reproduction','planner-context-deltas','graph-projection'])
    await db.query(readFileSync(new URL('./sql/'+file+'.sql',import.meta.url),'utf8'));
  await db.query(goalIntegritySQL);
  await migrateOperationJournal(db);
  const input={name:'fixture',model:'fixture',format:'openai',baseURL:'https://example.invalid/v1',apiKey:'fixture-key'};
  const id=await db.platform().saveProfile(input);
  await db.query(`INSERT INTO explorations(id,goal) VALUES(1,'fixture');
    INSERT INTO tasks(id,exploration_id,goal,description,status,llm_profile_id,active_llm_profile_id)
      VALUES(1,1,'fixture','','running',1,1);
    INSERT INTO engine_task_leases VALUES(1,'fixture','lease',now()+interval '1 hour');
    INSERT INTO task_llm_profiles(task_id,profile_id,position) VALUES(1,1,0)`);
  const alternate=await db.platform().saveProfile({...input,name:'alternate',model:'alternate'});
  const resolve=()=>resolveModelProfiles(db,1,'planner');
  const makeSource=makeModelResolver(db);
  let source:Awaited<ReturnType<typeof makeSource>>;
  const fail=async()=>{
    await source.modelPolicy!.onResponse({stopReason:'error',errorMessage:'402 Insufficient Balance',provider:'fate-p1'});
    return source.modelPolicy!.failover();
  };
  const display=async()=> (await db.query('SELECT task_display_status(1) status,task_display_reason(1) reason')).rows[0]!;
  const coordinator=new Coordinator(db,1);
  async function check(name:string,fn:()=>Promise<void>){
    await t.test(name,async()=>{
      await db.query('SAVEPOINT fixture');
      try{
        source=await makeSource(1,'planner');
        assert.equal(await fail(),false);
        assert.equal((await resolve()).resolution.reason,'任务模型候补链已耗尽');
        await fn();
      }finally{await db.query('ROLLBACK TO fixture; RELEASE SAVEPOINT fixture');}
    });
  }
  async function recovered(){
    const current=await resolve();
    assert.equal(current.resolution.available,true);
    assert.equal(await taskChainExhausted(db,1),false);
    assert.equal((await db.query('SELECT exhausted_at FROM task_llm_profiles WHERE task_id=1 ORDER BY position')).rows[0]?.exhausted_at,null);
    assert.equal(current.revision,1);
    assert.equal(current.chain[0]!.last_error,null);
    assert.equal((await display()).status,'running');
    const events=await pendingPlannerWakeups(db,1);
    assert.equal(events.length,1);
    assert.ok(plannerWakeupReady(events,{now:Date.now(),running:1,heartbeatDue:false,hasControl:false}));
    assert.equal(newPriorityHints(events,new Set()).length,1);
    assert.equal(newPriorityHints(events,new Set([Number(events[0]!.id)])).length,0);
    assert.equal(await fail(),true); // stale response cannot close the new revision
    assert.equal((await resolve()).resolution.available,true);
  }
  await check('an active lease cannot hide an exhausted chain',async()=>{
    assert.equal(await taskChainExhausted(db,1),true);
    assert.equal((await display()).status,'needs_attention');
    assert.match(String((await display()).reason),/候补链已耗尽/);
  });
  await check('credential replacement under the same profile ID restores routing',async()=>{
    await db.platform().saveProfile({...input,id,apiKey:'replacement'});
    await recovered();
  });
  await check('explicit resume of a still-running task retries once',async()=>{
    assert.ok(await coordinator.admit(db,1));
    assert.ok(await coordinator.admit(db,1));
    await recovered();
  });
  await check('resuming after a pause restores a fully exhausted chain',async()=>{
    await db.query("UPDATE tasks SET paused=true,paused_at=now() WHERE id=1");
    assert.equal((await display()).status,'paused');
    assert.ok(await coordinator.admit(db,1));
    await recovered();
  });
  await check('renaming or saving without replacing the key does not clear exhaustion',async()=>{
    await db.platform().saveProfile({...input,id,name:'renamed',apiKey:''});
    assert.equal((await resolve()).resolution.available,false);
    assert.equal((await resolve()).revision,0);
  });

  await check('task model switch routes the same live session through the replacement',async()=>{
    await replaceTaskModelChain(db,1,[alternate,id],alternate);
    await recovered();
    const routed=await source.modelRuntime.resolveModel(source.model,[],{reason:'continuation',thinkingLevel:'off'});
    assert.equal(routed.model.provider,'fate-p'+alternate);
    assert.equal((await resolveModelProfiles(db,1,'worker')).resolution.profile_id,alternate);
  });
  await check('failover uses current candidate health and publishes the model from the configured chain',async()=>{
    const third=await db.platform().saveProfile({...input,name:'third',baseURL:'https://third.invalid/v1'});
    const outside=await db.platform().saveProfile({...input,name:'outside'});
    await db.platform().setSetting('llm_pool_enabled','true');
    await replaceTaskModelChain(db,1,[id,alternate,third],id);
    const revision=(await resolve()).revision;
    source=await makeSource(1,'planner');
    await failTaskModelProfile(db,{taskID:1,revision,profileID:alternate,error:'429 insufficient_quota',hard:true,attempted:[]});
    assert.equal(await fail(),true);
    assert.equal((await resolve()).resolution.profile_id,third);
    assert.equal((await source.modelRuntime.resolveModel(source.model,[],{reason:'continuation',thinkingLevel:'off'})).model.provider,'fate-p'+third);
    assert.equal((await resolveModelProfiles(db,1,'worker')).resolution.profile_id,third);
    assert.equal((await db.query("SELECT count(*) FROM activity WHERE kind='llm_failover' AND metadata#>>'{llm_transition,mode}'='automatic'")).rows[0]?.count,'1');
    await source.modelPolicy!.onResponse({stopReason:'error',errorMessage:'429 配额不足',provider:'fate-p'+third});
    assert.equal(await source.modelPolicy!.failover(),false);
    assert.equal(await taskChainExhausted(db,1),true);
    assert.equal((await db.query('SELECT active_llm_profile_id FROM tasks WHERE id=1')).rows[0]?.active_llm_profile_id,null);
    assert.equal((await resolve()).chain.some(entry=>entry.profile_id===outside),false);
  });
  await check('switching models resumes a budget-stopped task without reopening affected work indiscriminately',async()=>{
    const graph=db.exploration(1);
    await graph.addGoal({text:'Check the catalogue'},'system');
    const resumable=await graph.addNode('intent',{summary:'Check catalogue entries',dispatch_requested:true,execution_stop:{reason:'model_quota'}},5,'blocked','planner',[]);
    const held=await graph.addNode('intent',{summary:'Unknown receipt',dispatch_requested:true,execution_stop:{reason:'operation_uncertain'}},5,'paused','planner',[]);
    const localBudget=await graph.addNode('intent',{summary:'Local token limit',dispatch_requested:true,execution_stop:{reason:'token_limit'}},5,'exhausted','planner',[]);
    await db.query(`UPDATE tasks SET status='timeout',status_reason=$1,timeout_seconds=60,
      first_run_at=now()-interval '10 minutes',deadline_at=now()-interval '1 minute',completed_at=now() WHERE id=1`,[MODEL_CHAIN_STOP_REASON]);
    const change=(ids:number[],chosen:number)=>db.transaction(async tx=>{
      await coordinator.lockAdmission(tx);
      return replaceTaskModelChain(tx,1,ids,chosen,inner=>coordinator.admit(inner,1,'model-resume'));
    });
    const saved=await change([id,alternate],alternate);
    assert.deepEqual(saved,{active_llm_profile_id:alternate,llm_failover_state:'ready',resumed:true,queued:false,reopened_intents:1});
    const task=(await db.query(`SELECT status,execution_mode,deadline_at>now() deadline_reset,completed_at FROM tasks WHERE id=1`)).rows[0];
    assert.deepEqual(task,{status:'running',execution_mode:'managed',deadline_reset:true,completed_at:null});
    assert.equal((await graph.getNode(resumable))?.state,'open');
    assert.equal((await graph.getNode(held))?.state,'paused');
    assert.equal((await graph.getNode(localBudget))?.state,'exhausted');
    assert.equal((await resolve()).chain[0]?.status,'quota_exhausted');
    await db.query("UPDATE tasks SET status='timeout',status_reason='人工修改任务状态为 timeout',completed_at=now() WHERE id=1");
    assert.equal((await change([id,alternate],alternate)).resumed,false);
    assert.equal((await display()).status,'timeout');
    await db.query("UPDATE tasks SET status='running',paused=true,status_reason='' WHERE id=1");
    assert.equal((await change([id,alternate],id)).resumed,false);
    assert.equal((await display()).status,'paused');
  });
  await check('a new failure after recovery closes the chain again until another explicit action',async()=>{
    await coordinator.admit(db,1);
    await source.modelRuntime.resolveModel(source.model,[],{reason:'continuation',thinkingLevel:'off'});
    assert.equal(await fail(),false);
    assert.equal(await taskChainExhausted(db,1),true);
    assert.equal((await resolve()).resolution.available,false);
    assert.equal((await resolve()).revision,1);
    const attempted=new Set((await pendingPlannerWakeups(db,1)).map(event=>Number(event.id)));
    assert.equal(newPriorityHints(await pendingPlannerWakeups(db,1),attempted).length,0);
    await coordinator.admit(db,1);
    const next=newPriorityHints(await pendingPlannerWakeups(db,1),attempted);
    assert.equal(next.length,1);
    assert.equal((await resolve()).revision,2);
  });
  await check('changing one exhausted profile preserves errors on other candidates',async()=>{
    await db.query(`INSERT INTO task_llm_profiles(task_id,profile_id,position,status,last_error,exhausted_at)
      VALUES(1,2,1,'quota_exhausted','402',now())`);
    await db.platform().saveProfile({...input,id:alternate,name:'alternate',model:'changed'});
    const result=await resolve();
    assert.deepEqual(result.profiles.map(p=>p.id),[alternate]);
    assert.equal(result.chain[0]?.status,'quota_exhausted');
    assert.equal(result.chain[0]?.last_error,'402 Insufficient Balance');
    assert.equal(result.chain[1]?.status,'ready');
    assert.equal((await db.query('SELECT active_llm_profile_id FROM tasks')).rows[0]?.active_llm_profile_id,String(alternate));
    assert.equal((await pendingPlannerWakeups(db,1)).length,1);
  });
  await check('a healthy fallback stays active and resume does not rearm failed peers',async()=>{
    await db.query(`INSERT INTO task_llm_profiles(task_id,profile_id,position) VALUES(1,2,1);
      UPDATE tasks SET active_llm_profile_id=2`);
    await coordinator.admit(db,1);
    assert.equal((await resolve()).chain[0]?.status,'quota_exhausted');
    await db.platform().saveProfile({...input,id,baseURL:'https://other.invalid/v1'});
    assert.deepEqual((await resolve()).profiles.map(p=>p.id),[alternate,id]);
    assert.equal((await pendingPlannerWakeups(db,1)).length,0);
  });
  await check('a change while the old credential is still in use fences late provider failures',async()=>{
    await db.query("UPDATE task_llm_profiles SET status='ready',exhausted_at=NULL,last_error=NULL");
    await db.platform().saveProfile({...input,id,apiKey:'new-key'});
    assert.equal(await fail(),true);
    assert.equal((await resolve()).resolution.available,true);
    assert.equal((await pendingPlannerWakeups(db,1)).length,0);
  });
  await check('a shared edit cannot launch paused, queued, manual or finished tasks',async()=>{
    await db.query(`INSERT INTO explorations(id,goal) SELECT i,'fixture' FROM generate_series(2,5) i;
      INSERT INTO tasks(id,exploration_id,goal,description,status,paused,queued,execution_mode,manual_completed)
        SELECT i,i,'fixture','',CASE WHEN i=5 THEN 'done' ELSE 'running' END,i=2,i=3,
        CASE WHEN i=4 THEN 'manual' ELSE 'managed' END,i=5 FROM generate_series(2,5) i;
      INSERT INTO task_llm_profiles(task_id,profile_id,position,status)
        SELECT i,1,0,'quota_exhausted' FROM generate_series(2,5) i`);
    await db.platform().saveProfile({...input,id,apiKey:'new-key'});
    assert.deepEqual((await db.query('SELECT exploration_id FROM blackboard_wakeups')).rows,[{exploration_id:'1'}]);
    const tasks=(await db.query('SELECT task_display_status(id) status,execution_mode,task_chain_exhausted(id) exhausted FROM tasks ORDER BY id')).rows;
    assert.deepEqual(tasks.map(r=>r.status),['running','paused','queued','needs_attention','done']);
    assert.equal(tasks[3]?.execution_mode,'manual');
    assert.deepEqual(tasks.map(r=>r.exhausted),[false,false,false,false,true]);
  });
  await check('clearing task bindings uses global routing even after exhaustion',async()=>{
    await replaceTaskModelChain(db,1,[],null);
    assert.equal(await taskChainExhausted(db,1),false);
    assert.equal((await resolve()).source,'global_profile');
    assert.equal((await resolve()).resolution.available,true);
  });
  await check('a model recovery event is visible despite a full inbox',async()=>{
    await db.query(`INSERT INTO blackboard_wakeups(exploration_id,event_key,kind)
      SELECT 1,'asset-'||i,'assets_changed' FROM generate_series(1,55) i`);
    await coordinator.admit(db,1);
    const events=await pendingPlannerWakeups(db,1);
    assert.equal(events.length,50);
    assert.equal(events[0]?.kind,'model_chain_changed');
    assert.equal(events[0]?.urgent,true);
  });
});
