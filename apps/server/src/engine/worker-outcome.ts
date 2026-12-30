import {diagnosticText,isRequestTimeout} from '../pi/diagnostic.js';
import type {Database} from '../db/index.js';
import type {Node} from '../db/exploration.js';
import {OperationUncertainError,interruptedOperationMessage,pendingWorkerOperations} from '../db/operation-journal.js';

import {readWorkerUsageBlocker, TOKEN_LIMIT_REACHED, TOKEN_USAGE_UNCERTAIN, UNSETTLED_WORKER_USAGE} from '../db/worker-token-budget.js';

const usageBlockerDetails = {
  history_gap: '历史活动的用量记录未能与模型请求完整对应，累计用量无法核对。',
  executor_expired: '先前模型请求的执行器租约已过期，未取得完整用量回执。',
  pending: '先前模型请求仍在结算，尚未取得最终用量回执。',
  incomplete: '先前模型请求已结束，但用量回执缺失或不完整。',
};

// Keep retired tool-failure codes readable in historical receipts. The runner
// no longer emits them or uses failure counts to stop execution.
const failures={
  tool_arguments_exhausted:['工具参数纠正次数已用尽','检查未执行回执中的字段和类型，并核对模型配置的工具约束测试结果。'],
  model_quota:['模型服务余额或额度不足','检查当前模型账户余额、可用额度和配额重置时间。'],
  model_auth:['模型服务认证或授权失败','核对 API Key 和该账户的模型访问权限。'],
  model_config:['模型配置缺失或不可用','检查 Worker 绑定的模型、服务地址、协议和密钥配置。'],
  model_rate_limit:['模型服务限流','检查提供方的请求频率和并发限制。'],
  model_output_limit:['模型输出达到上限，回复被截断','检查模型输出上限和本次返回长度，截断内容可能不完整。'],
  model_context_limit:['模型输入超出上下文窗口','核对模型实际窗口和预留的输出空间。'],
  model_timeout:['模型请求超时','检查模型服务响应时间和网络超时记录。'],
  host_error:['Worker 宿主执行异常','检查服务日志、文件权限和本地存储状态。'],
  usage_storage_error:['用量记录保存失败','检查计量存储及数据库连接。'],
  compaction_timeout:['会话压缩时摘要请求超时','检查摘要请求耗时和模型服务状态。原始会话已保留。'],
  compaction_output_limit:['压缩摘要达到输出上限','检查摘要输出上限和推理用量。未采用截断的摘要。'],
  compaction_size_limit:['压缩摘要超出正文预算','摘要过长，未覆盖此前的会话记录。'],
  compaction_budget:['会话压缩时请求次数已耗尽','核对本轮模型调用和摘要请求次数。'],
  compaction_error:['会话压缩失败','检查摘要模型返回及会话存储记录。'],
  model_connection_error:['模型连接失败','检查服务地址、代理和网络连接。'],
  model_error:['模型请求失败','查看本轮模型请求的服务端返回。'],
} as const;

export type WorkerStopReason = keyof typeof failures | 'completed'|'partial'|'blocked'|'missing_result'|'invalid_result'
  |'token_limit'|'token_usage_unknown'|'turn_limit'|'duration_limit'|'task_timeout'|'planner_terminated'|'main_terminated'|'user_cancelled'
  |'task_paused'|'intent_paused'|'task_completed'|'task_ended'|'service_shutdown'|'executor_stopped'
  |'lease_lost'|'executor_recovered'|'aborted'|'operation_uncertain'|'basis_changed'|'basis_unavailable'|'tool_retries_exhausted';

const labels:Record<WorkerStopReason,string> = {
  completed:'当前意图执行结束',partial:'已提交部分结果',blocked:'已提交阻塞结果',missing_result:'会话结束但未提交可验收结果',invalid_result:'结果验收失败',
  token_limit:'Worker 已按单次执行 token 预算收尾（含收尾预留额度）',token_usage_unknown:TOKEN_USAGE_UNCERTAIN,
  turn_limit:'模型请求轮数预算耗尽',duration_limit:'Worker 执行时间预算耗尽',task_timeout:'任务时间上限已到',
  planner_terminated:'Planner 终止当前意图',main_terminated:'Main 终止当前意图',user_cancelled:'用户取消当前意图',
  task_paused:'任务已暂停',intent_paused:'当前意图已暂停',task_completed:'任务目标已达成',task_ended:'任务已结束或删除',
  service_shutdown:'服务关闭',executor_stopped:'执行器已停止',lease_lost:'执行租约失效',executor_recovered:'原执行器不可用，由新租约恢复',
  ...(Object.fromEntries(Object.entries(failures).map(([code,[text]])=>[code,text])) as Record<keyof typeof failures,string>),
  aborted:'会话被中断（未提供原因）',
  operation_uncertain:'Worker 已暂停，等待核对工具执行结果，未自动重放',
  tool_retries_exhausted:'工具连续失败超过 10 次，已停止探测并保留已写回的观察',
  basis_changed:'执行依据的版本已变化',
  basis_unavailable:'执行依据已撤销或不可读',
};

export function failureReason(message:string,source:'host'|'model'='model'):WorkerStopReason {
  if(message.includes(TOKEN_LIMIT_REACHED))return 'token_limit';
  if(message.includes(TOKEN_USAGE_UNCERTAIN))return 'token_usage_unknown';
  if(message.includes('用量保存暂不可用'))return 'usage_storage_error';
  if(message.startsWith('模型输入超出上下文窗口'))return 'model_context_limit';
  if(/会话压缩失败|摘要未完整生成|摘要重试耗尽|摘要模型请求失败|摘要正文超过|摘要(?:总处理|单次请求)超过/.test(message)){
    if(isRequestTimeout(message)||/摘要(?:总处理|单次请求)超过/.test(message))return 'compaction_timeout';
    if(message.includes('模型请求预算已用尽'))return 'compaction_budget';
    if(message.includes('检查点预算'))return 'compaction_size_limit';
    if(/输出上限|摘要未完整生成（length）/.test(message))return 'compaction_output_limit';
    return 'compaction_error';
  }
  const http=message.match(/(?:^(?:Error:\s*)?|\bHTTP(?:\/[\d.]+)?\s*|["']?status(?:Code)?["']?\s*[:=]\s*["']?)(401|402|403|429)\b/i)?.[1];
  if(http==='402'||/余额不足|额度不足|配额不足|insufficient[_ ](?:quota|balance|funds|credits?)|quota is not enough|credit balance is too low|exceeded your current quota|billing_hard_limit/i.test(message))return 'model_quota';
  if(/模型配置|未配置可用 LLM|模型候补链已耗尽|未配置.*模型|未选择.*模型|缺少.*模型|模型不存在|model_not_found|no api key|missing api key|api key.*(?:missing|not set)/i.test(message))return 'model_config';
  if(http==='401'||http==='403'||/invalid[_ ]?api[_ ]?key|unauthorized|认证失败|无模型访问权限/i.test(message))return 'model_auth';
  if(http==='429'||/rate[_ ]?limit|too many requests|请求频率/i.test(message))return 'model_rate_limit';
  if(/模型响应达到输出上限|output token limit|finish_reason.{1,5}length/i.test(message))return 'model_output_limit';
  if(/context_length_exceeded|maximum context length|context window exceeded|超出上下文窗口/i.test(message))return 'model_context_limit';
  if(/\b(?:EPERM|EACCES|ENOSPC|EROFS|ENOENT|EMFILE)\b|宿主异常|会话落盘失败/i.test(message))return 'host_error';
  if(isRequestTimeout(message))return 'model_timeout';
  if(/connection error|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|EADDRNOTAVAIL|EPIPE|UND_ERR_|socket|network error/i.test(message))return 'model_connection_error';
  return source==='host'?'host_error':'model_error';
}

/** A live PI session has already consumed an uncertain tool result. Only recovery
 * before PI starts or a still-running operation needs a separate execution hold. */
export function workerReceiptDisposition(failure:unknown,pending:readonly {status:string}[]){
  if(failure instanceof OperationUncertainError||pending.some(op=>op.status!=='uncertain'))return 'hold';
  return pending.length?'review':'clear';
}

/** Lifecycle controls and accepted domain blockers are not execution errors. */
export function workerStopIsError(reason:WorkerStopReason):boolean {
  return Object.hasOwn(failures,reason)||['missing_result','invalid_result','token_usage_unknown','aborted','operation_uncertain','basis_changed','basis_unavailable','tool_retries_exhausted'].includes(reason);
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
  let error=diagnosticText(detail);
  let summary=error.startsWith(labels[reason])?error:labels[reason]+(error?`：${error}`:'');
  const unsettled=reason==='token_usage_unknown'&&detail.includes(UNSETTLED_WORKER_USAGE);
  if(unsettled){
    summary=`${TOKEN_USAGE_UNCERTAIN}：${UNSETTLED_WORKER_USAGE}`;
    const task=(await db.query<{id:string}>('SELECT id FROM tasks WHERE exploration_id=$1',[expID])).rows[0];
    const blocker=task&&await readWorkerUsageBlocker(db,Number(task.id),attemptID);
    if(blocker){
      const audit=blocker.audit_id?`模型请求 #${blocker.audit_id}。`:'';
      const original=diagnosticText(blocker.error);
      error=diagnosticText(audit+usageBlockerDetails[blocker.cause]+(original?`\n原始错误：${original}`:''));
    }else if(task){
      error='停止时本次执行用量待核对，生成诊断时已找不到仍阻塞本次执行的用量记录。';
    }
  }else if(reason==='model_connection_error'){
    const failure=(await db.query<{error:string}>(`SELECT a.error FROM llm_usage_ledger l
      JOIN tasks t ON t.id=l.task_id
      JOIN llm_request_attempts a ON a.request_id=l.request_id AND a.task_id=l.task_id
      WHERE t.exploration_id=$1 AND l.intent_id=$2 AND l.role='worker'
        AND l.source IN ('provider','request_audit') AND l.status='failed'
        AND l.turn_id=$3
      ORDER BY l.created_at DESC,l.audit_id DESC LIMIT 1`,[expID,node.id,attemptID])).rows[0];
    if(failure?.error){
      const original=diagnosticText(failure.error);
      error=original;
      summary=`${labels[reason]}：${original}`;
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
  const interruption=reason==='completed'&&pending.length
    ? `操作结果未知：${operations.map(o=>o.ref).join(', ')}。会话已结束，未确认的操作仍保持停止。`
    :pending.length?interruptedOperationMessage(pending):'';
  // A summary request can itself be rejected by the model service. Show both
  // the failed stage and its cause without reclassifying a checkpoint as a turn.
  const nested=reason==='compaction_error'&&error.includes('摘要模型请求失败')
    ?failureReason(error.split('摘要模型请求失败').at(-1)!.replace(/^[。：: ]+/,'')):undefined;
  const cause=nested&&nested!=='model_error'&&Object.hasOwn(failures,nested)
    ?failures[nested as keyof typeof failures]:undefined;
  const advice=cause?cause[1]:Object.hasOwn(failures,reason)?failures[reason as keyof typeof failures][1]:
    changedBasis?'核对引用的事实版本和可读状态。原执行依据已失效。':undefined;
  const diagnostic={title:cause?labels[reason]+' · '+cause[0]:labels[reason],detail:error||
    (reason==='blocked'||reason==='partial'?diagnosticText(result?.remaining||result?.summary):undefined),advice};
  return {version:1,attempt_id:attemptID,reason,summary,diagnostic,
    recorded_at:new Date().toISOString(),progress_at:progress?.updated_at??null,
    fact_refs:refs.rows.map(r=>({node_id:Number(r.id),version:Number(r.content_version)})),
    recovery:(interruption||activityRecovery+recovery).trim().slice(0,2000),
    history,operations,accepted_result:false};
}
