import type {Database} from '../db/index.js';
import {pendingTaskOperations} from '../db/operation-journal.js';

export const PAUSE_CONFIRM_MS=15_000;

function interruptedWorkerRefs(rows:{intent_id:string;id:string}[]){
  return rows.slice(0,20).map(row=>`Worker #${row.intent_id}（操作 #${row.id}）`).join('、')+(rows.length>20?' 等':'');
}

// A running or resumed task can proceed with the Workers whose outcomes are known.
async function holdTaskOperations(tx:Database,taskID:number,expID:number,ids:string[],reason:'task_paused'|'lease_lost'){
  await tx.query(`UPDATE worker_operations SET status='uncertain',finished_at=COALESCE(finished_at,now()),
    result=COALESCE(result,jsonb_build_object('interruption',jsonb_build_object('source','executor',
      'reason',$3::text,'phase','unknown','recorded_at',now(),'message','执行中断，未取得完整操作回执')))
    WHERE task_id=$1 AND id=ANY($2::bigint[]) AND status<>'uncertain'`,[taskID,ids,reason]);
  await tx.query(`UPDATE exploration_nodes SET state='paused',owner='',completed_at=NULL,
    blocked_reason='上次执行中断，操作结果未知',
    payload=(payload-'resume_requested')||jsonb_build_object('execution_stop',
      COALESCE(payload->'execution_stop','{}'::jsonb)||jsonb_build_object(
        'version',1,'reason','operation_uncertain',
        'summary','上次执行中断，操作结果未知','recorded_at',COALESCE(payload#>>'{execution_stop,recorded_at}',now()::text),
        'accepted_result',false,'operations',held.operations))
      ||'{"operation_review_deferred":true}'::jsonb
    FROM (SELECT intent_id,jsonb_agg(jsonb_build_object('ref','operation:'||id,'tool',tool_name,
      'status',status) ORDER BY id) operations FROM worker_operations
      WHERE task_id=$1 AND id=ANY($2::bigint[]) GROUP BY intent_id) held
    WHERE exploration_nodes.id=held.intent_id AND exploration_id=$3
      AND state IN ('running','open','paused')`,[taskID,ids,expID]);
}

/** Called only by the new lease owner, in the same transaction as lease validation.
 * Fence interrupted operations before resetting the queue or waking the Planner. */
export async function recoverTaskQueue(tx:Database,taskID:number,expID:number){
  const task=await tx.query(`SELECT id FROM tasks WHERE id=$1 AND exploration_id=$2 AND status='running'
    AND NOT paused AND NOT queued AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE`,[taskID,expID]);
  if(!task.rowCount)return false;
  await tx.query('SELECT pg_advisory_xact_lock($1)',[-expID]);
  const pending=(await pendingTaskOperations(tx,taskID,expID))
    .filter(operation=>!operation.deferred);
  if(pending.length){
    const summary=`执行器中断，以下 Worker 因操作结果未知保持暂停：${interruptedWorkerRefs(pending)}。`;
    await holdTaskOperations(tx,taskID,expID,pending.map(row=>row.id),'lease_lost');
    await tx.exploration(expID).appendActivity({worker:'system',kind:'status',summary,
      metadata:{event_type:'lifecycle',source:'system',reason:'operation_uncertain'}});
  }
  await tx.exploration(expID).resetRunningIntents();
  return true;
}

// Caller holds the admission lock and the parent task row. Use the same queue
// lock as individual pause/cancel so their decisions cannot be overwritten.
export async function reconcileTaskPause(tx:Database,taskID:number,expID:number,explicitResume:boolean){
  await tx.query('SELECT pg_advisory_xact_lock($1)',[-expID]);
  const {rows}=await tx.query<{id:string;state:string}>(`
    SELECT id,state FROM exploration_nodes
    WHERE exploration_id=$1 AND kind='intent'
      AND (state='running' OR (state IN ('paused','open')
        AND payload#>>'{execution_stop,reason}'='task_paused'))
      AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'
      AND payload#>>'{execution_stop,accepted_result}' IS DISTINCT FROM 'true'
      AND NOT (payload ? 'execution_result')
    ORDER BY id FOR UPDATE`,[expID]);
  const pending=await pendingTaskOperations(tx,taskID,expID);
  if(pending.length){
    if(!explicitResume){
      throw Object.assign(new Error(`任务保持暂停，请使用任务的恢复操作：${interruptedWorkerRefs(pending)}。`),
        {statusCode:409,code:'WORKER_OPERATION_REVIEW_REQUIRED'});
    }
    const mode=await tx.tasks().executionMode(expID);
    if(mode==='manual'){
      await tx.query("UPDATE tasks SET queue_mode='' WHERE id=$1",[taskID]);
    }
    await holdTaskOperations(tx,taskID,expID,pending.map(row=>row.id),'task_paused');
    await tx.exploration(expID).appendActivity({worker:'system',kind:'status',
      summary:`以下 Worker 上次执行中断，保持暂停：${interruptedWorkerRefs(pending)}。`,
      metadata:{event_type:'lifecycle',source:'user',reason:'operation_uncertain',execution_mode:mode}});
  }

  // Only undo a parent pause. Keep identity, history, checkpoint and dispatch
  // permissions intact. The normal queue still owns all execution checks.
  const held=new Set(pending.map(row=>row.intent_id));
  const paused=rows.filter(row=>row.state==='paused'&&!held.has(row.id)).map(row=>row.id);
  if(!paused.length)return;
  // Starting unrelated work must not release a previously held Worker.
  if(!explicitResume)throw Object.assign(new Error('任务包含随任务暂停的 Worker，请由用户确认继续任务。'),{statusCode:409});
  await tx.query(`UPDATE exploration_nodes
    SET state='open',owner='',completed_at=NULL,blocked_reason=NULL
    WHERE exploration_id=$1 AND id=ANY($2::bigint[]) AND state='paused'`,[expID,paused]);
}

// Poll live ownership instead of retaining another wait on every outstanding
// promise each time the scheduler revisits a pause.
export function hasLocalExecutors(rt:{
  work:ReadonlyMap<number,unknown>;
  executions:ReadonlySet<unknown>;
  plannerReserved:boolean;
  plannerBusy:Promise<unknown>|null;
}|undefined){
  return !!rt && !!(rt.work.size||rt.executions.size||rt.plannerBusy||rt.plannerReserved);
}

// A pause request fences admission immediately. Only acknowledge after all
// local work and durable slots have drained. An expired lease cannot attest to
// an external result, so preserve any missing receipts for manual review.
export async function confirmPause(db:Database,taskID:number,owner:string|null,token:string|null){
  return db.transaction(async tx=>{
    await tx.query("SET LOCAL lock_timeout='1500ms'");
    const task=await tx.query('SELECT 1 FROM tasks WHERE id=$1 AND (paused OR queued) FOR UPDATE SKIP LOCKED',[taskID]);
    if(!task.rowCount)return false;
    const live=await tx.query(`SELECT 1 FROM runtime_session_leases
        WHERE key LIKE $2 AND expires_at>clock_timestamp()
      UNION ALL SELECT 1 FROM engine_task_leases l
        WHERE l.task_id=$1 AND l.expires_at>clock_timestamp() AND
          (l.token IS DISTINCT FROM $3 OR EXISTS(
            SELECT 1 FROM engine_worker_slots s WHERE s.task_id=l.task_id AND s.token=l.token))
      LIMIT 1`,[taskID,`main:${taskID}:%`,token]);
    if(live.rowCount)return false;
    const ack=await tx.query(`UPDATE runtime_task_commands SET status='acknowledged',acknowledged_at=now(),
        executor_owner=$2,detail='task workers and sessions stopped'
      WHERE task_id=$1 AND command='pause' AND status='pending' RETURNING id`,[taskID,owner]);
    if(ack.rowCount){
      // Stale slots from a crashed owner would otherwise prevent review.
      await tx.query(`DELETE FROM engine_worker_slots s WHERE s.task_id=$1 AND NOT EXISTS(
        SELECT 1 FROM engine_task_leases l WHERE l.task_id=s.task_id AND l.token=s.token AND l.expires_at>clock_timestamp())`,[taskID]);
      await tx.query(`UPDATE worker_operations SET status='uncertain',finished_at=now(),
        result=jsonb_build_object('interruption',jsonb_build_object('source','executor','reason','task_paused',
          'phase','unknown','recorded_at',now(),'message','暂停时外部操作未返回完整结果'))
        WHERE task_id=$1 AND status='running'`,[taskID]);
    }
    return true;
  });
}
