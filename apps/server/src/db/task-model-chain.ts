import {PRIORITY_HINT_CHANNEL} from '../engine/priority-hint-listener.js';
import {MODEL_CHAIN_CHANGED} from '../engine/planner-wakeup.js';
import type {Database} from './index.js';
import {streamChanges} from '../engine/stream-changes.js';

export const MODEL_CHAIN_STOP_REASON='任务模型候补链已耗尽';

export async function taskChainExhausted(db:Database,taskID:number){
  return (await db.query('SELECT task_chain_exhausted($1) exhausted',[taskID])).rows[0]?.exhausted===true;
}

export async function failTaskModelProfile(db:Database,input:{taskID:number;revision:number;profileID:number;error:string;hard:boolean;attempted:number[]}){
  const {taskID,revision,profileID,error,hard,attempted}=input;
  const result=await db.transaction(async tx=>{
    const task=(await tx.query(`SELECT exploration_id,llm_chain_revision,active_llm_profile_id FROM tasks
      WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE`,[taskID])).rows[0];
    if(!task)return {retry:false};
    if(Number(task.llm_chain_revision)!==revision)return {retry:true};
    const failed=await tx.query(`UPDATE task_llm_profiles SET last_error=$3,
      status=CASE WHEN $4 THEN 'quota_exhausted' ELSE status END,
      exhausted_at=CASE WHEN $4 THEN now() ELSE exhausted_at END
      WHERE task_id=$1 AND profile_id=$2 AND status='ready' RETURNING profile_id`,[taskID,profileID,error,hard]);
    const {rows:[next]}=await tx.query<{id:string;name:string;can_retry:boolean}>(`SELECT p.id,p.name,
        NOT (c.profile_id=ANY($2::bigint[])) can_retry FROM task_llm_profiles c
      JOIN llm_profiles p ON p.id=c.profile_id WHERE c.task_id=$1 AND c.status='ready'
      ORDER BY can_retry DESC,(c.profile_id=$3) DESC NULLS LAST,c.position LIMIT 1`,[taskID,[...new Set([profileID,...attempted])],task.active_llm_profile_id]);
    const exhausted=!next&&await taskChainExhausted(tx,taskID);
    const active=next?.id??(exhausted?null:task.active_llm_profile_id);
    const changed=active!==task.active_llm_profile_id;
    if(changed)await tx.query('UPDATE tasks SET active_llm_profile_id=$2 WHERE id=$1',[taskID,active]);
    if(changed||exhausted&&!!failed.rowCount){
      const expID=Number(task.exploration_id);
      await tx.exploration(expID).appendActivity({worker:'system',kind:'llm_failover',is_error:exhausted,
        summary:next?`已自动切换任务模型至 ${next.name}`:MODEL_CHAIN_STOP_REASON,
        metadata:{llm_transition:{mode:exhausted?'exhausted':'automatic',reason:hard?'provider_quota_or_auth':'provider_unavailable'}}});
      return {retry:next?.can_retry===true,expID};
    }
    return {retry:next?.can_retry===true};
  });
  if(result.expID!==undefined)streamChanges.emit('change','task',result.expID);
  return result;
}

// The durable event survives a disconnected listener. PostgreSQL only delivers
// the latency hint at commit, when the new chain is visible to every owner.
async function wakePlanner(tx:Database,taskIDs:number[]){
  if(!taskIDs.length)return;
  await tx.query(`WITH saved AS (
    INSERT INTO blackboard_wakeups(exploration_id,event_key,kind)
    SELECT exploration_id,'model-chain:'||llm_chain_revision,$2 FROM tasks
    WHERE id=ANY($1::bigint[]) AND status='running' AND NOT paused AND NOT queued
      AND execution_mode='managed' AND deleted_at IS NULL AND archived_at IS NULL
    ON CONFLICT DO NOTHING RETURNING exploration_id
  ) SELECT pg_notify($3,t.id::text) FROM saved JOIN tasks t USING(exploration_id)`,
    [taskIDs,MODEL_CHAIN_CHANGED,PRIORITY_HINT_CHANNEL]);
}

// Admission already holds the task lock. Only an explicit restart of a fully
// exhausted chain retries the same credentials. Never rearm on a scheduler tick.
export async function retryExhaustedChain(tx:Database,taskID:number){
  if(!await taskChainExhausted(tx,taskID))return;
  await tx.query(`UPDATE task_llm_profiles SET status='ready',last_error=NULL,exhausted_at=NULL WHERE task_id=$1`,[taskID]);
  await tx.query('UPDATE tasks SET active_llm_profile_id=llm_profile_id,llm_chain_revision=llm_chain_revision+1 WHERE id=$1',[taskID]);
  await wakePlanner(tx,[taskID]);
}

// Lock tasks in ID order, then read chain state in a fresh statement. A
// failover may have committed while we waited. Fence even ready entries so an
// in-flight 402 from the old credentials cannot invalidate their replacement.
export async function profileRouteChanged(tx:Database,profileID:number){
  const locked=await tx.query(`SELECT t.id FROM tasks t JOIN task_llm_profiles c ON c.task_id=t.id
    WHERE c.profile_id=$1 AND t.deleted_at IS NULL AND t.archived_at IS NULL
    AND t.status NOT IN ('done','failed','timeout') ORDER BY t.id FOR UPDATE OF t`,[profileID]);
  if(!locked.rows.length)return;
  const affected=await tx.query(`SELECT task_id,task_chain_exhausted(task_id) exhausted
    FROM task_llm_profiles WHERE profile_id=$1 AND task_id=ANY($2::bigint[])`,
    [profileID,locked.rows.map(r=>r.id)]);
  const ids=affected.rows.map(r=>Number(r.task_id));
  const restored=affected.rows.filter(r=>r.exhausted).map(r=>Number(r.task_id));
  await tx.query(`UPDATE task_llm_profiles SET status='ready',last_error=NULL,exhausted_at=NULL
    WHERE profile_id=$1 AND task_id=ANY($2::bigint[])`,[profileID,ids]);
  await tx.query(`UPDATE tasks SET llm_chain_revision=llm_chain_revision+1,
    active_llm_profile_id=CASE WHEN id=ANY($2::bigint[]) THEN $3 ELSE active_llm_profile_id END
    WHERE id=ANY($1::bigint[])`,[ids,restored,profileID]);
  await wakePlanner(tx,restored);
}

export async function replaceTaskModelChain(db:Database,taskID:number,ids:number[],activeID:number|null,
  resumeBudgetStopped?:(tx:Database)=>Promise<boolean>){
  return db.transaction(async tx=>{
    // Serialize new bindings with profile edits before taking the task lock.
    if(ids.length)await tx.query('SELECT id FROM llm_profiles WHERE id=ANY($1::bigint[]) ORDER BY id FOR SHARE',[ids]);
    const {rows:[task]}=await tx.query(`SELECT exploration_id,status,status_reason,paused,queued,manual_completed,
      auto_scenario,auto_finish_requested_at FROM tasks WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE`,[taskID]);
    if(!task)throw Object.assign(new Error('task not found'),{statusCode:404});
    const previous=(await tx.query(`SELECT profile_id,status,last_error,exhausted_at FROM task_llm_profiles WHERE task_id=$1`,[taskID])).rows;
    const exhausted=previous.length>0&&previous.every(row=>row.status==='quota_exhausted');
    const legacyTimeout=task.status==='timeout'&&task.status_reason===''&&exhausted&&
      (await tx.query(`SELECT COALESCE(bool_and(c.exhausted_at<=t.completed_at AND c.exhausted_at IS NOT NULL),false) stopped
        FROM tasks t JOIN task_llm_profiles c ON c.task_id=t.id WHERE t.id=$1`,[taskID])).rows[0]?.stopped===true;
    const budgetStopped=['needs_attention','failed','timeout'].includes(String(task.status))&&
      (task.status_reason===MODEL_CHAIN_STOP_REASON||legacyTimeout);
    const selected=activeID??ids[0]??null;
    await tx.query(`UPDATE tasks SET llm_profile_id=$2,active_llm_profile_id=$3,
      llm_chain_revision=llm_chain_revision+1 WHERE id=$1`,[taskID,ids[0]??null,selected]);
    await tx.query('DELETE FROM task_llm_profiles WHERE task_id=$1',[taskID]);
    const priorByID=new Map(previous.map(row=>[Number(row.profile_id),row]));
    for(const [pos,id] of ids.entries()){
      const prior=id===selected?undefined:priorByID.get(id);
      await tx.query(`INSERT INTO task_llm_profiles(task_id,profile_id,position,status,last_error,exhausted_at)
        VALUES($1,$2,$3,$4,$5,$6)`,[taskID,id,pos,prior?.status??'ready',prior?.last_error??null,prior?.exhausted_at??null]);
    }
    let resumed=false,queued=false,reopenedIntents=0;
    const hasDefaultRoute=()=>tx.query(`SELECT EXISTS(SELECT 1 FROM llm_profiles WHERE is_default OR (COALESCE(api_key,'')<>'' AND COALESCE(model,'')<>''))
      OR EXISTS(SELECT 1 FROM agents WHERE key IN ('planner','worker') AND enabled AND llm_profile_id IS NOT NULL) available`);
    if((exhausted||budgetStopped)&&!task.paused&&!task.queued&&!task.manual_completed&&
      (selected!==null||(await hasDefaultRoute()).rows[0]?.available===true)){
      const expID=Number(task.exploration_id);
      await tx.query('SELECT pg_advisory_xact_lock($1)',[-expID]);
      const complete=task.auto_scenario?!!task.auto_finish_requested_at:(await tx.exploration(expID).executionCounts()).goalsSatisfied;
      if(!complete&&budgetStopped&&resumeBudgetStopped){queued=!await resumeBudgetStopped(tx);resumed=true;}
      if(!complete&&(task.status==='running'||resumed)){
        if(task.status==='running'&&exhausted)await tx.query(`UPDATE tasks SET deadline_at=
          CASE WHEN timeout_seconds>0 THEN now()+make_interval(secs=>timeout_seconds) END
          WHERE id=$1 AND deadline_at<=now()`,[taskID]);
        resumed=true;
        const saved=await tx.query(`UPDATE exploration_nodes n SET state='open',owner='',completed_at=NULL,blocked_reason=NULL,
          payload=payload||'{"resume_requested":true}'::jsonb
          WHERE n.exploration_id=$1 AND n.kind='intent' AND n.payload->>'dispatch_requested'='true'
            AND n.payload->>'cancelled_by_user' IS DISTINCT FROM 'true' AND NOT (n.payload ? 'execution_result')
            AND ((n.state='blocked' AND n.payload#>>'{execution_stop,reason}' IN ('model_quota','model_auth','model_config'))
              OR ($2 AND n.state='exhausted' AND n.payload#>>'{execution_stop,reason}'='task_timeout'))
            AND NOT EXISTS (SELECT 1 FROM worker_operations o WHERE o.intent_id=n.id
              AND (o.status IN ('running','uncertain') OR (o.status='returned' AND o.volatile)))`,[expID,budgetStopped]);
        reopenedIntents=saved.rowCount??0;
      }
    }
    await wakePlanner(tx,[taskID]);
    return {active_llm_profile_id:selected,llm_failover_state:ids.length?'ready':'default',resumed,queued,reopened_intents:reopenedIntents};
  });
}
