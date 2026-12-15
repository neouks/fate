import type {Database} from '../db/index.js';
import type {Node} from '../db/exploration.js';
import {operationReviewMessage,pendingWorkerOperations} from '../db/operation-journal.js';

import {TOKEN_LIMIT_REACHED, TOKEN_USAGE_UNCERTAIN, UNSETTLED_WORKER_USAGE} from '../db/worker-token-budget.js';

export type WorkerStopReason = 'completed'|'partial'|'blocked'|'missing_result'|'invalid_result'
  |'token_limit'|'token_usage_unknown'|'turn_limit'|'duration_limit'|'task_timeout'|'planner_terminated'|'main_terminated'|'user_cancelled'
  |'task_paused'|'intent_paused'|'task_completed'|'task_ended'|'service_shutdown'|'executor_stopped'
  |'lease_lost'|'executor_recovered'|'model_connection_error'|'model_error'|'compaction_error'|'aborted'|'operation_uncertain'|'basis_changed'|'basis_unavailable'|'tool_retries_exhausted';

const labels:Record<WorkerStopReason,string> = {
  completed:'当前意图执行结束',partial:'已提交部分结果',blocked:'已提交阻塞结果',missing_result:'会话结束但未提交可验收结果',invalid_result:'结果验收失败',
  token_limit:'Worker token 预算已结束',token_usage_unknown:TOKEN_USAGE_UNCERTAIN,
  turn_limit:'模型请求轮数预算耗尽',duration_limit:'Worker 执行时间预算耗尽',task_timeout:'任务时间上限已到',
  planner_terminated:'Planner 终止当前意图',main_terminated:'Main 终止当前意图',user_cancelled:'用户取消当前意图',
  task_paused:'任务已暂停',intent_paused:'当前意图已暂停',task_completed:'任务目标已达成',task_ended:'任务已结束或删除',
  service_shutdown:'服务关闭',executor_stopped:'执行器已停止',lease_lost:'执行租约失效',executor_recovered:'原执行器不可用，由新租约恢复',
  model_connection_error:'模型连接失败',model_error:'模型或会话执行失败',compaction_error:'会话压缩失败',aborted:'会话被中断（未提供原因）',
  operation_uncertain:'存在未核对的工具执行结果，已停止自动重放',
  tool_retries_exhausted:'工具连续失败超过 10 次，已停止探测并保留已写回的观察',
  basis_changed:'当前意图依据已变化，已停止新探测并结束收尾，待 Planner 重新评估',
  basis_unavailable:'当前意图依据已撤销或不可读，已停止新探测并结束收尾，待 Planner 重新评估',
};

export function failureReason(message:string):WorkerStopReason {
  if (message.includes(TOKEN_LIMIT_REACHED)) return 'token_limit';
  if (message.includes(TOKEN_USAGE_UNCERTAIN)) return 'token_usage_unknown';
  if (/会话压缩失败|摘要未完整生成|摘要重试耗尽/.test(message)) return 'compaction_error';
  return /connection error|fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EADDRNOTAVAIL|EPIPE|UND_ERR_|socket|network error|timed?\s*out/i.test(message)?'model_connection_error':'model_error';
}

/** Lifecycle controls and accepted domain blockers are not execution errors. */
export function workerStopIsError(reason:WorkerStopReason):boolean {
  return ['missing_result','invalid_result','token_usage_unknown','model_connection_error','model_error','compaction_error','aborted','operation_uncertain','basis_unavailable','tool_retries_exhausted'].includes(reason);
}

/** A pending human tool can observe durable control before the engine heartbeat.
 * Classify that interruption from authoritative state so a pause remains resumable. */
export async function persistedWorkerAbortCause(db:Database,taskID:number):Promise<'pause'|'task-timeout'|'task-completed'|'task-ended'|undefined>{
  const task=(await db.query(`SELECT status,paused,queued,deleted_at,
    deadline_at<=clock_timestamp() expired,
    EXISTS(SELECT 1 FROM runtime_task_commands c WHERE c.task_id=t.id AND c.command='pause' AND c.status='pending') pause_requested
    FROM tasks t WHERE id=$1`,[taskID])).rows[0];
  if(!task||task.deleted_at)return 'task-ended';
  if(task.status==='done')return 'task-completed';
  if(task.status==='timeout')return 'task-timeout';
  if(task.status!=='running')return 'task-ended';
  if(task.paused||task.queued||task.pause_requested)return 'pause';
  if(task.expired)return 'task-timeout';
}

function redactStopDetail(detail:string){
  return detail.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[redacted]@')
    .replace(/(?:Bearer\s+|\bsk-)[\w.-]+/gi,'[redacted]').slice(0,2000);
}

/** A host receipt is not model evidence or an accepted execution_result. */
export async function workerStopReceipt(db:Database,expID:number,node:Node,reason:WorkerStopReason,attemptID:string,detail='',pending?:Awaited<ReturnType<typeof pendingWorkerOperations>>) {
  const result=node.payload.execution_result as Record<string,unknown>|undefined;
  const finalIDs=result?(Array.isArray(result.publish_ids)?result.publish_ids:
    (Array.isArray(result.criteria)?result.criteria as {fact_ids:number[]}[]:[]).flatMap(c=>c.fact_ids)):null;
  const refs=await db.query(`SELECT DISTINCT n.id,n.content_version FROM exploration_edges e JOIN exploration_nodes n ON n.id=e.dst_id
    WHERE e.exploration_id=$1 AND e.src_id=$2 AND e.rel='yields' AND n.kind IN ('fact','finding')
    AND ($3::bigint[] IS NULL OR n.id=ANY($3))
    AND n.state='confirmed' AND exploration_node_readable($1,n.id) ORDER BY n.id LIMIT 40`,[expID,node.id,finalIDs]);
  const saved=(await db.query('SELECT progress FROM worker_checkpoints WHERE intent_id=$1',[node.id])).rows[0]?.progress;
  const progress=(saved??node.payload.progress) as Record<string,unknown>|undefined;
  pending??=await pendingWorkerOperations(db,node.id,reason==='intent_paused');
  const operations=pending.map(r=>({ref:`operation:${r.id}`,tool:r.tool_name,status:r.status}));
  const error=redactStopDetail(detail);
  let summary=error.startsWith(labels[reason])?error:labels[reason]+(error?`：${error}`:'');
  // The audit contains the redacted provider error. An admission failure has
  // no new physical request, so look up the unresolved receipt for this intent.
  const unsettled=reason==='token_usage_unknown'&&detail.includes(UNSETTLED_WORKER_USAGE);
  if(unsettled||reason==='model_connection_error'){
    const failure=(await db.query<{error:string}>(`SELECT a.error FROM llm_usage_ledger l
      JOIN tasks t ON t.id=l.task_id
      JOIN llm_request_attempts a ON a.request_id=l.request_id AND a.task_id=l.task_id
      WHERE t.exploration_id=$1 AND l.intent_id=$2 AND l.role='worker'
        AND l.source IN ('provider','request_audit') AND l.status='failed'
        AND (CASE WHEN $3::boolean THEN l.quality NOT IN ('complete','not_sent') ELSE l.turn_id=$4 END)
      ORDER BY l.created_at DESC,l.audit_id DESC LIMIT 1`,[expID,node.id,unsettled,attemptID])).rows[0];
    if(unsettled)summary=`${TOKEN_USAGE_UNCERTAIN}：${UNSETTLED_WORKER_USAGE}`;
    if(failure?.error){
      const original=redactStopDetail(failure.error);
      summary=unsettled?`模型请求原始错误：${original}\n${summary}`:`${labels[reason]}：${original}`;
    }
  }
  const changedBasis=reason==='basis_changed'||reason==='basis_unavailable';
  const basis=(node.payload.contract as {basis?:{node_id:number}[]}|undefined)?.basis??[];
  const recovery=reason==='completed'?'':changedBasis
    ?`由 Planner 重新读取当前意图、依据 ${basis.map(b=>`node:${b.node_id}`).join(', ')||'引用'} 和已保存事实，核对最新版本及剩余条件后重新评估；Worker 不自行恢复探测。`
    :String(result?.remaining||('先读取当前意图、最新已保存观察及工具结果，核对未完成条件，不重复已完成操作。'+(progress?.next_step?' 较早检查点（可能已完成）：'+progress.next_step:progress?.blocker?' 阻塞：'+progress.blocker:''))).slice(0,2000);
  const history=reason==='completed'?null:{intent_id:node.id,activity_search:{types:['activity'],intent_id:node.id},
    note:'已保存事实为空仅表示未发布到图谱；前次工具调用和回执可能仍在活动记录及原生会话中。检索并核对后再判断。'};
  const activityRecovery=history?`先用 context_search(types=["activity"],intent_id=${node.id}) 核对前次工具回执；无已发布事实不等于无执行记录。`:'';
  return {version:1,attempt_id:attemptID,reason,summary,
    recorded_at:new Date().toISOString(),progress_at:progress?.updated_at??null,
    fact_refs:refs.rows.map(r=>({node_id:Number(r.id),version:Number(r.content_version)})),
    recovery:(pending.length?operationReviewMessage(pending):activityRecovery+recovery).trim().slice(0,2000),
    history,operations,accepted_result:false};
}
