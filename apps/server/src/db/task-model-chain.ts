import {PRIORITY_HINT_CHANNEL} from '../engine/priority-hint-listener.js';
import {MODEL_CHAIN_CHANGED} from '../engine/planner-wakeup.js';
import type {Database} from './index.js';

export async function taskChainExhausted(db:Database,taskID:number){
  return (await db.query('SELECT task_chain_exhausted($1) exhausted',[taskID])).rows[0]?.exhausted===true;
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
  await tx.query('UPDATE tasks SET llm_chain_revision=llm_chain_revision+1 WHERE id=$1',[taskID]);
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

export async function replaceTaskModelChain(db:Database,taskID:number,ids:number[],activeID:number|null){
  await db.transaction(async tx=>{
    // Serialize new bindings with profile edits before taking the task lock.
    if(ids.length)await tx.query('SELECT id FROM llm_profiles WHERE id=ANY($1::bigint[]) ORDER BY id FOR SHARE',[ids]);
    const locked=await tx.query('SELECT id FROM tasks WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE',[taskID]);
    if(!locked.rowCount)throw Object.assign(new Error('task not found'),{statusCode:404});
    await tx.query(`UPDATE tasks SET llm_profile_id=$2,active_llm_profile_id=$3,
      llm_chain_revision=llm_chain_revision+1 WHERE id=$1`,[taskID,ids[0]??null,activeID??ids[0]??null]);
    await tx.query('DELETE FROM task_llm_profiles WHERE task_id=$1',[taskID]);
    for(const [pos,id] of ids.entries())await tx.query('INSERT INTO task_llm_profiles(task_id,profile_id,position) VALUES($1,$2,$3)',[taskID,id,pos]);
    await wakePlanner(tx,[taskID]);
  });
}
