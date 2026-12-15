import type {Database} from '../db/index.js';

export const PAUSE_CONFIRM_MS=15_000;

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
