import type {Database} from '../db/index.js';

export const PAUSE_CONFIRM_MS=15_000;

// Called under the task row and queue locks, before any new executor can run.
// Include holds left by earlier versions, even if no Worker paused with the parent.
async function pendingTaskOperations(tx:Database,taskID:number,expID:number){
  const {rows}=await tx.query<{intent_id:string;id:string}>(`
    SELECT o.intent_id,o.id FROM worker_operations o JOIN exploration_nodes n ON n.id=o.intent_id
    WHERE o.task_id=$1 AND n.exploration_id=$2 AND n.kind='intent'
      AND (n.state IN ('running','open') OR (n.state='paused' AND
        n.payload#>>'{execution_stop,reason}' IN ('operation_uncertain','task_paused','lease_lost','service_shutdown')))
      AND n.payload->>'cancelled_by_user' IS DISTINCT FROM 'true'
      AND n.payload#>>'{execution_stop,accepted_result}' IS DISTINCT FROM 'true'
      AND (o.status IN ('running','uncertain') OR (o.status='returned' AND o.volatile))
    ORDER BY o.intent_id,o.id`,[taskID,expID]);
  return rows;
}

function reviewRefs(rows:{intent_id:string;id:string}[]){
  return rows.slice(0,20).map(row=>`Worker #${row.intent_id}（操作 #${row.id}）`).join('、')+(rows.length>20?' 等':'');
}

/** Called only by the new lease owner, in the same transaction as lease validation.
 * Fence interrupted operations before resetting the queue or waking the Planner. */
export async function recoverTaskQueue(tx:Database,taskID:number,expID:number){
  const task=await tx.query(`SELECT id FROM tasks WHERE id=$1 AND exploration_id=$2 AND status='running'
    AND NOT paused AND NOT queued AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE`,[taskID,expID]);
  if(!task.rowCount)return false;
  await tx.query('SELECT pg_advisory_xact_lock($1)',[-expID]);
  const pending=await pendingTaskOperations(tx,taskID,expID);
  if(pending.length){
    const summary=`执行器中断，任务已暂停。请先核对以下操作结果，再恢复任务：${reviewRefs(pending)}。`;
    await tx.tasks().applyTaskPause(taskID);
    await tx.query('UPDATE tasks SET status_reason=$2 WHERE id=$1',[taskID,summary]);
    await tx.query(`UPDATE worker_operations SET status='uncertain',finished_at=COALESCE(finished_at,now()),
      result=COALESCE(result,jsonb_build_object('interruption',jsonb_build_object('source','executor',
        'reason','lease_lost','phase','unknown','recorded_at',now(),'message','执行器中断，未取得完整操作回执')))
      WHERE task_id=$1 AND id=ANY($2::bigint[]) AND status<>'uncertain'`,[taskID,pending.map(row=>row.id)]);
    await tx.query(`UPDATE exploration_nodes SET state='paused',owner='',completed_at=NULL,
      payload=(payload-'resume_requested')||jsonb_build_object('execution_stop',jsonb_build_object(
        'version',1,'reason','task_paused','summary','执行器中断，操作结果待人工核对',
        'recorded_at',now(),'accepted_result',false,'operations',held.operations))
      FROM (SELECT intent_id,jsonb_agg(jsonb_build_object('ref','operation:'||id,'tool',tool_name,
        'status',status) ORDER BY id) operations FROM worker_operations
        WHERE task_id=$1 AND id=ANY($2::bigint[]) GROUP BY intent_id) held
      WHERE exploration_nodes.id=held.intent_id AND exploration_id=$3 AND state IN ('running','open')`,
      [taskID,pending.map(row=>row.id),expID]);
    await tx.exploration(expID).appendActivity({worker:'system',kind:'status',summary,
      metadata:{event_type:'lifecycle',source:'system',status:'paused',reason:'operation_uncertain'}});
  }
  await tx.exploration(expID).resetRunningIntents();
  return !pending.length;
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
  // A missing receipt requires operator review while the task is still paused.
  // Never clear the journal, replay a tool, or start just the parent Planner.
  const pending=await pendingTaskOperations(tx,taskID,expID);
  if(pending.length){
    throw Object.assign(new Error(`任务仍保持暂停，以下操作结果待人工核对：${reviewRefs(pending)}。`),
      {statusCode:409,code:'WORKER_OPERATION_REVIEW_REQUIRED'});
  }

  // Only undo a parent pause. Keep identity, history, checkpoint and dispatch
  // permissions intact. The normal queue still owns all execution checks.
  const paused=rows.filter(row=>row.state==='paused').map(row=>row.id);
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
          'phase','unknown','recorded_at',now(),'message','暂停时未收到完整工具回执，外部结果待核对'))
        WHERE task_id=$1 AND status='running'`,[taskID]);
    }
    return true;
  });
}
