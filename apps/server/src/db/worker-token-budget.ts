import type {Database} from './index.js';
import {CANONICAL_USAGE_CTE, USAGE_SUM_SQL, MEASURED_CACHE_READ_SQL, type UsageScope} from './usage-ledger.js';

export const WORKER_TOKEN_LIMIT = 'worker_total_token_limit';
export const WORKER_CACHE_READ_PERCENT = 'worker_cache_read_budget_percent';
export const TOKEN_LIMIT_REACHED = 'Worker 累计 token 额度已达到';
export const TOKEN_USAGE_UNCERTAIN = 'Worker 累计 token 用量待核对';
export const UNSETTLED_WORKER_USAGE = '先前请求尚未结算或缺少完整用量';

export async function workerCacheReadPercent(db:Database){
  const raw=await db.platform().getSetting(WORKER_CACHE_READ_PERCENT);
  if(raw===null)return 0;
  if(!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw))||Number(raw)>100)
    throw new Error(TOKEN_USAGE_UNCERTAIN+'：缓存读取计入比例必须为 0–100 的整数');
  return Number(raw);
}

export async function workerTokenLimit(db: Database) {
  const raw = await db.platform().getSetting(WORKER_TOKEN_LIMIT);
  if (raw === null) return 10_000_000;
  const limit = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit)) throw new Error(TOKEN_USAGE_UNCERTAIN + '：额度配置无效');
  return limit;
}

export interface WorkerTokenBudget {
  limit: number;
  used: number;
  remaining: number;
  reserve: number;
  closing: boolean;
  /** Conservative extra budget held for failed/aborted requests; not measured usage. */
  unverifiedReserve?: number;
  /** Raw accounting stays unchanged; only verified cache reads are discounted. */
  measured?:number;
  cacheReadPercent?:number;
  cacheReadDiscount?:number;
}

const WORKER_BUDGET_LEDGER = `${CANONICAL_USAGE_CTE.replace('/* usage_scope */', 'WHERE task_id=$1 AND intent_id=$2')}, bounded AS (
  SELECT *, CASE WHEN source='provider' AND status IN ('failed','aborted') AND NOT history_gap
    AND jsonb_typeof(usage->'_budget_ceiling')='number'
    AND (usage->>'_budget_ceiling') ~ '^[1-9][0-9]{0,15}$'
    THEN CASE WHEN (usage->>'_budget_ceiling')::numeric<=9007199254740991 THEN (usage->>'_budget_ceiling')::bigint END END budget_ceiling
  FROM measured
)`;
const UNCERTAIN_USAGE = `history_gap OR (quality NOT IN ('complete','not_sent') AND budget_ceiling IS NULL
  AND NOT (status='completed' AND COALESCE(usage->>'_input_total_known'='true'
    AND (usage->'_known_fields') ? 'output',false)))`;

/** Read the same receipts that blocked the budget check, even if their audit logs were deleted. */
export async function readWorkerUsageBlocker(db: Pick<Database,'query'>, taskID: number, intentID: number) {
  const {rows} = await db.query<{
    audit_id: string | null;
    cause: 'history_gap' | 'executor_expired' | 'pending' | 'incomplete';
    error: string | null;
  }>(`WITH ${WORKER_BUDGET_LEDGER}, blocker AS (
    SELECT audit_id,request_id,task_id,runtime_id,status,history_gap FROM bounded
    WHERE status='running' OR (${UNCERTAIN_USAGE})
    ORDER BY created_at DESC,request_id DESC LIMIT 1
  )
  SELECT b.audit_id, CASE
    WHEN b.history_gap THEN 'history_gap'
    WHEN (b.status='running' AND r.finished_at IS NULL AND r.expires_at<=clock_timestamp())
      OR (b.status IN ('running','aborted') AND r.effective->>'stop_reason'='executor_expired') THEN 'executor_expired'
    WHEN b.status='running' AND r.finished_at IS NULL THEN 'pending' ELSE 'incomplete' END AS cause,
    NULLIF(a.error,'') AS error
  FROM blocker b
  LEFT JOIN runtime_role_configs r ON r.id=b.runtime_id
  LEFT JOIN llm_request_attempts a ON a.id=b.audit_id AND a.task_id=b.task_id
    AND (a.request_id=b.request_id OR (a.request_id IS NULL AND b.request_id='audit:'||a.id))`, [taskID, intentID]);
  return rows[0];
}

/** A retry gets a fresh intent ID, but it must not bypass its source's usage hold. */
export async function retryUsageHold(db:Pick<Database,'query'>,expID:number,retryOf:unknown){
  if(!retryOf)return;
  const {rows}=await db.query(`SELECT t.id FROM tasks t JOIN exploration_nodes n ON n.exploration_id=t.exploration_id
    WHERE t.exploration_id=$1 AND n.id=$2 AND n.kind='intent'
      AND n.payload#>>'{execution_stop,reason}'='token_usage_unknown'`,[expID,retryOf]);
  if(rows[0]&&await readWorkerUsageBlocker(db,Number(rows[0].id),Number(retryOf)))
    return `Worker #${retryOf} 的用量仍待核对，已阻止重复派发。`;
}

/** Reserve 10%, or three full requests for writeback/compaction with large contexts.
 * Include the next execution request's ceiling so it cannot consume that reserve. */
export async function readWorkerTokenBudget(tx: Database, scope: UsageScope & {role: string}, requestCeiling = 0): Promise<WorkerTokenBudget | undefined> {
  if (scope.role !== 'worker' || !scope.intentID || !scope.taskID) return;
  const limit = await workerTokenLimit(tx);
  if (limit === 0) return;
  const cacheReadPercent=await workerCacheReadPercent(tx);
  const {rows: [row]} = await tx.query<{input_tokens: string; output_tokens: string; pending_calls: string; uncertain: string; unverified_reserve:string; verified_cache_read:string}>(`WITH ${WORKER_BUDGET_LEDGER}
  SELECT ${USAGE_SUM_SQL},${MEASURED_CACHE_READ_SQL} verified_cache_read,
    COALESCE(sum(GREATEST(0,budget_ceiling-(CASE WHEN usage->>'_input_total_known'='true' THEN (usage->>'inputTotal')::bigint ELSE i+cr+cw END)-o))
      FILTER (WHERE quality NOT IN ('complete','not_sent')),0) unverified_reserve,
    count(*) FILTER (WHERE ${UNCERTAIN_USAGE}) AS uncertain
    FROM bounded`, [scope.taskID, scope.intentID]);
  const unverifiedReserve=Number(row!.unverified_reserve??0);
  const measured=BigInt(row!.input_tokens)+BigInt(row!.output_tokens);
  // Integer floor on the discount rounds the charged budget up, never down.
  const discount=BigInt(row!.verified_cache_read??0)*BigInt(100-cacheReadPercent)/100n;
  const used = measured-discount+BigInt(row!.unverified_reserve??0);
  if (Number(row!.pending_calls) || Number(row!.uncertain)) {
    throw new Error(TOKEN_USAGE_UNCERTAIN + '：' + UNSETTLED_WORKER_USAGE);
  }
  const remaining = Math.max(0, limit - Number(used));
  const reserve = Math.min(limit, Math.max(Math.ceil(limit * 0.1), 3 * requestCeiling));
  return {limit, used: Number(used), remaining, reserve, closing: remaining <= reserve + requestCeiling,unverifiedReserve,
    measured:Number(measured),cacheReadPercent,cacheReadDiscount:Number(discount)};
}

// Called inside the same transaction that inserts the running request. A concurrent
// admission must see either that request or its final receipt, including after resume.
export async function checkWorkerTokenBudget(tx: Database, scope: UsageScope & {role: string}) {
  if (scope.role !== 'worker' || !scope.intentID || !scope.taskID) return;
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `worker-token-budget:${scope.taskID}:${scope.intentID}`,
  ]);
  const budget = await readWorkerTokenBudget(tx, scope);
  if (budget && budget.used >= budget.limit) throw new Error(`${TOKEN_LIMIT_REACHED}（预算占用 ${budget.used} / ${budget.limit}，含未知用量保守预留 ${budget.unverifiedReserve??0}）`);
  return budget;
}

/** Input is conservatively reserved at the configured model context ceiling;
 * never admit a request merely because its previous receipt was below the cap. */
export function workerRequestMaxTokens(budget: WorkerTokenBudget, model: {contextWindow: number; maxTokens: number}, requested?: number) {
  const maxTokens = Math.floor(Math.min(model.maxTokens, requested ?? model.maxTokens, budget.remaining - model.contextWindow));
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) {
    throw new Error(`${TOKEN_LIMIT_REACHED}：剩余额度不足以容纳下一次请求（预算占用 ${budget.used} / ${budget.limit}，含未知用量保守预留 ${budget.unverifiedReserve??0}）`);
  }
  return maxTokens;
}
