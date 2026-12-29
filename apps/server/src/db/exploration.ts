import {workIdentity,directionIdentity} from '../agent/work-identity.js';
import {retryUsageHold} from './worker-token-budget.js';
import {GraphWriteDenied,readableTaskSQL} from './graph_view.js';
import {ensureIntentWorkIndex,workIndexKeys,workAssets,workResourceAsset} from './intent-work-index.js';
import {hasDeferredOperationReview} from './operation-journal.js';
// 探索图 store：节点/边/锚点、意图指纹去重、advisory-lock 队列领取、状态机、activity 写入。
// 忠实平移自 Go 版 db/exploration.go + db/worker_queue.go 的核心路径；
// 列表/统计类只读方法按需在后续模块补充。

import { createHash } from "node:crypto";
import {normalizeContract,workFingerprint} from '../agent/intent-contract.js';
import {ToolResultError} from '../tools/errors.js';
import type { PoolClient } from "pg";
import type { Database } from "./index.js";

// ─── 常量（db/constants.go / db/execution_mode.go）─────────────────────────

export const KindBegin = "begin";
export const KindGoal = "goal";
export const KindIntent = "intent";
export const KindFact = "fact";
export const KindFinding = "finding";
export const KindHint = "hint";
export const KindDigest = "digest";

export const StateOrigin = "origin";
export const StateDigestActive = "active";
export const StateDigestSuperseded = "superseded";

export const RelSpawns = "spawns";
export const RelDerivedFrom = "derived_from";
export const RelYields = "yields";
export const RelProves = "proves";
export const RelCovers = "covers";

export const EXECUTION_MANAGED = "managed";
export const EXECUTION_MANUAL = "manual";

/** CAS 状态迁移失败（HTTP 409 语义）。 */
export class IntentStateConflictError extends Error {
  constructor(message = "intent state changed concurrently") {
    super(message);
    this.name = "IntentStateConflictError";
  }
}
export class PlannerManualModeError extends Error {
  constructor() {
    super("手工模式下 Planner 已停止规划");
    this.name = "PlannerManualModeError";
  }
}

// ─── 文本/JSONB 清洗（exploration.go utf8Clean/jsonbClean）──────────────────

/** PG text 列安全：去 NUL。JS 字符串本身不会携带非法 UTF-8（驱动层已替换）。 */
export function utf8Clean(s: string): string {
  return s.replace(/\x00/g, "");
}

/** PG jsonb 列安全：剥掉真实的 \u0000 转义（偶数前置反斜杠才算真转义）。 */
export function jsonbClean(b: string): string {
  if (!b.includes("\\u0000")) return b;
  let out = "";
  let bs = 0;
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!;
    if (c === "\\" && bs % 2 === 0 && b.slice(i + 1, i + 6) === "u0000") {
      i += 5;
      bs = 0;
      continue;
    }
    if (c === "\\") bs++;
    else bs = 0;
    out += c;
  }
  return out;
}

// ─── 类型 ────────────────────────────────────────────────────────────────────

export interface Node {
  content_version?: number;
  report_revision?: number;
  id: number;
  kind: string;
  payload: Record<string, unknown>;
  priority: number;
  state: string;
  origin?: string;
  owner?: string;
  blocked_reason?: string;
  created_at: string;
  // 视图扩展字段（finding 关联读取时填充）
  finding_id?: number;
  source_task_id?: number;
  inherited?: boolean;
}

export function nodeDispatchRequested(n: Node): boolean {
  return n.payload["dispatch_requested"] === true;
}
export function nodeCancelledByUser(n: Node): boolean {
  return n.payload["cancelled_by_user"] === true;
}

export interface Activity {
  id?: number;
  node_id?: number | null;
  worker?: string;
  kind?: string;
  tool?: string;
  tool_use_id?: string;
  is_error?: boolean;
  summary?: string;
  detail?: string;
  metadata?: Record<string, unknown> | null;
  created_at?: string;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  main_seg?: number | null;
}

// ─── SQL 片段（db/main_execution.go / db/execution_mode.go）─────────────────

// Structured work can reference an asset even without a corresponding anchor.
// Use the same restriction for existing rows, including after source removal.
export const INTENT_ASSETS_ALLOWED = `EXISTS (
  SELECT 1 FROM tasks scope_task
  WHERE scope_task.exploration_id=exploration_nodes.exploration_id AND scope_task.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM exploration_anchors ea WHERE ea.node_id=exploration_nodes.id
      AND NOT task_asset_linked(scope_task.id,ea.asset_id))
    AND CASE WHEN btrim(exploration_nodes.payload #>> '{contract,work,resource}') ~ '^asset:[1-9][0-9]*$'
      THEN task_asset_linked(scope_task.id,CASE WHEN length(btrim(exploration_nodes.payload #>> '{contract,work,resource}'))<=22
        THEN substring(btrim(exploration_nodes.payload #>> '{contract,work,resource}') FROM 7)::bigint END)
      ELSE true END
)`;

async function checkGraphAssets(tx:QueueTx,expID:number,ids:number[]){
  if(!ids.length)return;
  if(ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw new Error('资产编号无效');
  const denied=await tx.query(`SELECT 1 FROM unnest($2::bigint[]) AS a(id) WHERE NOT EXISTS(
    SELECT 1 FROM tasks t WHERE t.exploration_id=$1 AND task_asset_linked(t.id,a.id)
  ) LIMIT 1`,[expID,ids]);
  if(denied.rowCount)throw new Error('资产不存在或不属于当前任务及直接来源任务');
}

const INTENT_DISPATCH_PREDICATE =
  ` AND NOT EXISTS (SELECT 1 FROM tasks ended_task WHERE ended_task.exploration_id=exploration_nodes.exploration_id ` +
  `AND (ended_task.deleted_at IS NOT NULL OR ended_task.status IN ('done','failed','timeout'))) ` +
  `AND (payload->>'dispatch_requested'='true' OR NOT EXISTS ` +
  `(SELECT 1 FROM tasks dispatch_task WHERE dispatch_task.exploration_id=exploration_nodes.exploration_id ` +
  `AND dispatch_task.deleted_at IS NULL AND dispatch_task.execution_mode='manual'))`;

const NODE_COLS = `id, kind, payload, priority, CASE WHEN kind='goal' THEN goal_display_state(id) ELSE state END AS state, COALESCE(origin,'') AS origin, COALESCE(owner,'') AS owner, COALESCE(blocked_reason,'') AS blocked_reason, created_at, content_version, report_revision`;

// ─── 队列事务（worker_queue.go beginQueue：探索级 advisory xact lock）────────

export class QueueTx {
  constructor(private client: PoolClient, private ownsTransaction = true) {}
  query<T extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]) {
    return this.client.query<T>(text, values);
  }
  async commit(): Promise<void> {
    if (this.ownsTransaction) await this.client.query("COMMIT");
  }
  async rollback(): Promise<void> {
    try {
      if (this.ownsTransaction) await this.client.query("ROLLBACK");
    } catch {
      /* already aborted */
    }
  }
}

// ─── Store ───────────────────────────────────────────────────────────────────

export class ExplorationStore {
  readonly expID: number;
  workerRead = false;

  constructor(private db: Database, expID: number) {
    this.expID = expID;
  }

  withWorkerRead(): ExplorationStore {
    const copy = new ExplorationStore(this.db, this.expID);
    copy.workerRead = true;
    return copy;
  }

  private async beginQueue(): Promise<{ tx: QueueTx; release: () => void }> {
    if (this.db.transactionClient) {
      await this.db.query("SELECT pg_advisory_xact_lock($1)", [-this.expID]);
      return { tx: new QueueTx(this.db.transactionClient, false), release: () => {} };
    }
    const client = await this.db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [-this.expID]);
      const tx = new QueueTx(client);
      return { tx, release: () => client.release() };
    } catch (err) {
      // BEGIN succeeded even when acquiring the queue lock timed out.
      // Never lend an aborted transaction to the next pool caller.
      try { await client.query('ROLLBACK');client.release(); }
      catch { client.release(true); }
      throw err;
    }
  }

  /** 以队列锁执行单条写语句（Go queueExec）。 */
  private async queueExec(text: string, ...values: unknown[]): Promise<number> {
    const { tx, release } = await this.beginQueue();
    try {
      const res = await tx.query(text, values);
      await tx.commit();
      return res.rowCount ?? 0;
    } catch (err) {
      await tx.rollback();
      throw err;
    } finally {
      release();
    }
  }

  private mapNode(row: Record<string, unknown>): Node {
    return {
      id: Number(row["id"]),
      content_version: Number(row['content_version']??0),
      ...(Number(row.report_revision)>0?{report_revision:Number(row.report_revision)}:{}),
      kind: String(row["kind"]),
      payload: (row["payload"] as Record<string, unknown>) ?? {},
      priority: Number(row["priority"] ?? 0),
      state: String(row["state"]),
      origin: (row["origin"] as string) || undefined,
      owner: (row["owner"] as string) || undefined,
      blocked_reason: (row["blocked_reason"] as string) || undefined,
      created_at: row["created_at"] instanceof Date ? row["created_at"].toISOString() : String(row["created_at"]),
    };
  }

  // ─── 根与建图 ─────────────────────────────────────────────────────────────

  async root(): Promise<{ description: string; goal: string }> {
    const res = await this.db.query<{ description: string | null; goal: string | null }>(
      `SELECT description, goal FROM explorations WHERE id=$1`,
      [this.expID],
    );
    const row = res.rows[0];
    return { description: row?.description ?? "", goal: row?.goal ?? "" };
  }

  async addNode(
    kind: string,
    payload: Record<string, unknown>,
    priority: number,
    state: string,
    origin: string,
    anchors: number[],
  ): Promise<number> {
    const raw = jsonbClean(JSON.stringify(payload));
    const { tx, release } = await this.beginQueue();
    try {
      await checkGraphAssets(tx,this.expID,kind===KindIntent?[...anchors,...workResourceAsset(payload.contract)]:anchors);
      const res = await tx.query<{ id: string }>(
        `INSERT INTO exploration_nodes(exploration_id, kind, payload, priority, state, origin)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6) RETURNING id`,
        [this.expID, kind, raw, priority, state, origin],
      );
      const id = Number(res.rows[0]!.id);
      for (const a of anchors) {
        await tx.query(`INSERT INTO exploration_anchors(node_id, asset_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, a]);
      }
      await tx.commit();
      return id;
    } catch (err) {
      await tx.rollback();
      throw err;
    } finally {
      release();
    }
  }

  async addIntent(payload: Record<string, unknown>, priority: number, anchors: number[], origin: string): Promise<number> {
    const { id } = await this.addIntentDeduplicated(payload, priority, anchors, origin);
    return id;
  }

  async addGoal(payload: Record<string, unknown>, origin: string): Promise<number> {
    return this.db.transaction(async db => {
      await db.query('SELECT id FROM tasks WHERE exploration_id=$1 ORDER BY id FOR NO KEY UPDATE', [this.expID]);
      return db.exploration(this.expID).addNode(KindGoal, payload, 0, "open", origin, []);
    });
  }

  async originFactID(): Promise<number> {
    const res = await this.db.query<{ id: string }>(
      `SELECT id FROM exploration_nodes WHERE exploration_id=$1 AND kind='fact' AND state='origin' ORDER BY id LIMIT 1`,
      [this.expID],
    );
    return res.rows[0] ? Number(res.rows[0].id) : 0;
  }

  // ─── 意图去重（addIntentDeduplicated）─────────────────────────────────────

  async addIntentDeduplicated(
    payload: Record<string, unknown>,
    priority: number,
    anchors: number[],
    origin: string,
  ): Promise<{ id: number; created: boolean; dedup?:{version:3;strength:string;match?:string;related_intent_ids?:number[]} }> {
    return this.addIntentDeduplicatedInner(payload, priority, anchors, origin, false);
  }

  async addPlannerIntentDeduplicated(
    payload: Record<string, unknown>,
    priority: number,
    anchors: number[],
    origin: string,
  ): Promise<{ id: number; created: boolean; dedup?:{version:3;strength:string;match?:string;related_intent_ids?:number[]} }> {
    return this.addIntentDeduplicatedInner(payload, priority, anchors, origin, true);
  }

  private async addIntentDeduplicatedInner(
    payload: Record<string, unknown>,
    priority: number,
    anchors: number[],
    origin: string,
    requireManaged: boolean,
  ): Promise<{ id: number; created: boolean; dedup?:{version:3;strength:string;match?:string;related_intent_ids?:number[]} }> {
    if (origin === "") origin = "planner";
    const summary = typeof payload["summary"] === "string" ? payload["summary"] : "";
    const contract = normalizeContract(payload.contract,summary);
    const fingerprint = workFingerprint(contract,anchors) ?? intentFingerprint(summary, anchors);
    payload = {...payload,contract};
    if (fingerprint === "" && !requireManaged) {
      const id = await this.addNode(KindIntent, payload, priority, "open", origin, anchors);
      return { id, created: true };
    }

    const { tx, release } = await this.beginQueue();
    try {
      if (requireManaged) {
        const modeRes = await tx.query<{ mode: string; satisfied: boolean; paused: boolean }>(
          `SELECT execution_mode AS mode, paused, CASE WHEN auto_scenario IS NULL THEN task_goals_satisfied(exploration_id)
             ELSE auto_finish_requested_at IS NOT NULL END AS satisfied
           FROM tasks WHERE exploration_id=$1 AND deleted_at IS NULL FOR SHARE SKIP LOCKED`,
          [this.expID],
        );
        if (!modeRes.rows.length) throw new ToolResultError('任务不可用或状态正在变更，未派发意图',{error_code:'TASK_UNAVAILABLE'});
        if (modeRes.rows[0]?.paused) throw new ToolResultError('任务已暂停，不能继续派发意图',{error_code:'TASK_PAUSED'});
        if (modeRes.rows[0]?.mode === EXECUTION_MANUAL) throw new PlannerManualModeError();
        if (modeRes.rows[0]?.satisfied) throw new ToolResultError(
          '任务目标完成条件已满足，不能再下发意图',
          { error_code: 'TASK_GOALS_SATISFIED' },
        );
      }
      for(const ref of contract.basis){
        const basis=await tx.query<{kind:string;state:string;content_version:number;report_revision:number}>(`SELECT n.kind,n.state,n.content_version,n.report_revision FROM exploration_nodes n WHERE n.id=$2
          AND (n.exploration_id=$1 OR n.exploration_id IN (SELECT src.exploration_id FROM tasks current JOIN task_relations r ON r.task_id=current.id JOIN tasks src ON src.id=r.source_task_id WHERE current.exploration_id=$1 AND src.deleted_at IS NULL))
          AND exploration_node_readable(n.exploration_id,n.id)`,[this.expID,ref.node_id]);
        const source=basis.rows[0];
        if(source&&!['fact','finding'].includes(source.kind))throw new Error(`依据 #${ref.node_id} 是 ${source.kind}，不能作为派单证据；basis 仅接受 fact/finding，目标用于 prove_goal。初始派单可省略 basis，由宿主连接任务根事实。`);
        if(!source)throw new Error(`依据 #${ref.node_id} 不存在或不再授权；通过 context_search 查询当前可读的 fact/finding，不猜测节点或版本。`);
        if(!['confirmed','origin'].includes(source.state))throw new Error(`依据 #${ref.node_id} 尚未提交，不能作为派单证据。`);
        if(Number(source.content_version)!==ref.version)throw new ToolResultError(
          `依据 #${ref.node_id} 内容版本不匹配：提交 ${ref.version}，当前 ${source.content_version}。读取最新内容后重新评估；不要只替换版本号。read_receipt.version 是格式版本，不是节点内容版本。`,
          {error_code:'INTENT_BASIS_VERSION_MISMATCH',node_id:ref.node_id,requested_version:ref.version,current_version:Number(source.content_version),
            read_options:[{ref:`node:${ref.node_id}`,view:'detail',field:'',version:Number(source.content_version),offset:0}]});
        // Host-issued snapshot only. Caller-supplied counters cannot waive a stale read.
        if(Number(source.report_revision)>0)ref.report_revision=Number(source.report_revision);
        else delete ref.report_revision;
      }
      const referencedAssets=[...anchors,...workResourceAsset(contract)];
      await checkGraphAssets(tx,this.expID,referencedAssets);
      await ensureIntentWorkIndex(tx,this.expID);
      const assetMap=await workAssets(tx,referencedAssets,true);
      const identity=workIdentity(contract,summary,anchors,assetMap),keys=workIndexKeys(identity,summary);
      type IndexedIntent={id:string;state:string;payload:Record<string,unknown>;identity_key:string;prose_key:string;has_work:boolean};
      // Only dispatch/cancellation/retry fields are needed. A historical result
      // or long report must never be materialized by the queue's identity check.
      const projection=`n.id,n.state,jsonb_build_object('cancelled_by_user',n.payload->'cancelled_by_user',
        'contract',jsonb_build_object('basis',n.payload->'contract'->'basis')) payload,
        w.identity_key,w.prose_key,w.has_work`;
      const sameWork=(row:IndexedIntent)=>row.identity_key===keys.identity_key||
        ((!contract.work||!row.has_work)&&row.prose_key===keys.prose_key);
      let replacedID: number | undefined;
      if (payload.replaces_intent_id !== undefined) {
        replacedID = Number(payload.replaces_intent_id);
        if (!Number.isSafeInteger(replacedID) || replacedID <= 0 || payload.retry_of !== undefined)
          throw new Error('replaces_intent_id 无效或与 retry_of 冲突');
        const old = (await tx.query<IndexedIntent>(`SELECT ${projection} FROM intent_work_index w JOIN exploration_nodes n ON n.id=w.intent_id
          WHERE w.exploration_id=$1 AND w.intent_id=$2`, [this.expID,replacedID])).rows[0];
        if (!old || !['stopped','done','blocked','exhausted'].includes(old.state) || old.payload.cancelled_by_user === true)
          throw new Error('被替换意图必须属于本任务且已经结束；先 kill_work 确认结束，不能绕过用户暂停或取消');
        const executing = await tx.query(`SELECT 1 FROM engine_worker_slots s JOIN engine_task_leases l ON l.task_id=s.task_id AND l.token=s.token
          WHERE s.intent_id=$1 AND l.expires_at>clock_timestamp() LIMIT 1`, [replacedID]);
        if (executing.rowCount) throw new Error('旧 Worker 尚未退出，等待释放后再下发替代意图');
        if (sameWork(old)) throw new Error('替代目标与原意图相同；已有工作不重复派发，可恢复故障使用 retry_of');
        const replacement = (await tx.query<IndexedIntent>(`SELECT ${projection} FROM intent_work_index w JOIN exploration_nodes n ON n.id=w.intent_id
          WHERE w.exploration_id=$1 AND n.payload->>'replaces_intent_id'=$2 ORDER BY n.id LIMIT 1`, [this.expID,String(replacedID)])).rows[0];
        if (replacement) {
          if (!sameWork(replacement)) throw new Error(`旧意图已由 #${replacement.id} 替代，请读取当前工作，不能再次替换旧意图`);
          await tx.commit();
          return {id:Number(replacement.id),created:false,dedup:{version:3,strength:identity.strength,match:'equivalent_work'}};
        }
      }
      if(payload.retry_of){
        const previous=(await tx.query<IndexedIntent>(`SELECT ${projection} FROM intent_work_index w JOIN exploration_nodes n ON n.id=w.intent_id
          WHERE w.exploration_id=$1 AND w.intent_id=$2`,[this.expID,Number(payload.retry_of)])).rows[0];
        if(!previous)throw new Error('INTENT_RETRY_NOT_FOUND: retry_of 未引用本任务中的意图；先用 context_search 查找并用 context_get 读取原意图。');
        if(!sameWork(previous))throw new Error('INTENT_RETRY_WORK_MISMATCH: retry_of 引用存在，但工作身份或派单资产范围不一致。'+
          (contract.work&&previous.has_work?'双方都有 contract.work，需保持 resource/question_key/method_class/identity 及原派单资产范围一致。':'任一方没有 contract.work 时，可按规范化 summary 与相同派单资产范围匹配；改写 summary 或补造 work 不能建立同一工作关系。')+
          '请用 context_get 读取 node:'+previous.id+' 核对原工作身份与范围，不要删除 retry_of 绕过去重。');
      }
      const existingRow=(await tx.query<IndexedIntent>(`SELECT ${projection}
        FROM intent_work_index w JOIN exploration_nodes n ON n.id=w.intent_id
        WHERE w.exploration_id=$1 AND (w.identity_key=$2 OR (($4::boolean OR NOT w.has_work) AND w.prose_key=$3))
        ORDER BY CASE WHEN n.state IN ('open','running','paused') THEN 0 ELSE 1 END,n.id DESC LIMIT 1`,
        [this.expID,keys.identity_key,keys.prose_key,!contract.work])).rows[0];
      if(existingRow){
        const row=existingRow,existing=row.payload;
        if(payload.retry_of&&existing.cancelled_by_user===true)throw new Error('用户已取消此意图，不能借重试绕过');
        if(payload.retry_of&&Number(payload.retry_of)===Number(row.id)&&!['open','running','paused'].includes(row.state)){
          const reason=payload.retry_reason;
          if(typeof reason!=='string'||!reason.trim())throw new Error('INTENT_RETRY_REASON_REQUIRED: retry_reason 必须提供非空重试原因');
          const hold=await retryUsageHold(tx,this.expID,row.id);
          if(hold)throw new ToolResultError(hold,{error_code:'WORKER_USAGE_REVIEW_REQUIRED'});
          const oldBasis=(existing.contract as {basis?:{node_id:number;version:number;report_revision?:number}[]}|undefined)?.basis??[];
          const transient=payload.retry_kind==='transient_failure'&&['blocked','exhausted','stopped'].includes(row.state);
          const changed=payload.retry_kind==='new_evidence'&&contract.basis.some(ref=>!oldBasis.some(old=>old.node_id===ref.node_id&&old.version-(old.report_revision??0)===ref.version-(ref.report_revision??0)));
          if(!transient&&!changed)throw new Error(payload.retry_kind==='transient_failure'
            ? 'INTENT_RETRY_STATE: retry_kind=transient_failure 仅适用于 blocked/exhausted/stopped，原意图当前 state='+row.state+'；请核对原意图状态。'
            : payload.retry_kind==='new_evidence'
              ? 'INTENT_RETRY_BASIS_UNCHANGED: retry_kind=new_evidence 要求 contract.basis 包含新增或有效版本变化的事实依据；重复原依据或仅修改报告文字不满足条件。'
              : 'INTENT_RETRY_KIND: retry_kind 必须为 transient_failure 或 new_evidence；同时提供非空 retry_reason。');
        }else{
          await tx.commit();return {id:Number(row.id),created:false,dedup:{version:3,strength:identity.strength,match:'equivalent_work'}};
        }
      }
      const related=identity.strength!=='structured'||!keys.target_hashes.length?[]:(await tx.query<{id:string;state:string;cancelled:boolean}>(
        `SELECT n.id,n.state,n.payload->'cancelled_by_user'='true'::jsonb cancelled FROM intent_work_index w JOIN exploration_nodes n ON n.id=w.intent_id
         WHERE w.exploration_id=$1 AND w.strength='structured' AND w.family=$2 AND w.resource_hash=$3 AND w.identity_key<>$4
           AND w.target_hashes && $5::text[] AND (n.state IN ('open','running','paused') OR n.payload->'cancelled_by_user'='true'::jsonb)
         ORDER BY CASE WHEN n.state IN ('open','running','paused') THEN 0 ELSE 1 END,n.id DESC`,
        [this.expID,keys.family,keys.resource_hash,keys.identity_key,keys.target_hashes])).rows;
      const stopped=related.find(row=>row.state==='paused'||row.cancelled);
      if(stopped)throw new Error(`方向与用户暂停或取消的意图 #${stopped.id} 重叠，不能借新意图绕过；先读取原意图及用户限制。`);
      const stored: Record<string, unknown> = { ...payload, fingerprint,work_identity:identity,dispatch_asset_ids:[...new Set(anchors)].sort((a,b)=>a-b) };
      const cleanAnchors = [...new Set(anchors.filter((a) => a > 0))].sort((a, b) => a - b);
      if (cleanAnchors.length > 0) stored["asset_ids"] = cleanAnchors;
      const raw = jsonbClean(JSON.stringify(stored));
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO exploration_nodes(exploration_id, kind, payload, priority, state, origin)
         VALUES ($1, 'intent', $2::jsonb, $3, 'open', $4) RETURNING id`,
        [this.expID, raw, priority, origin],
      );
      const id = Number(ins.rows[0]!.id);
      for (const assetID of cleanAnchors) {
        await tx.query(`INSERT INTO exploration_anchors(node_id, asset_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, assetID]);
      }
      // Publish the node, anchors and host identity projection atomically.
      await ensureIntentWorkIndex(tx,this.expID);
      await tx.commit();
      return { id, created: true, dedup:{version:3,strength:identity.strength,...(related.length?{related_intent_ids:related.map(row=>Number(row.id))}:{})} };
    } catch (err) {
      await tx.rollback();
      throw err;
    } finally {
      release();
    }
  }

  // ─── 锚点与边 ─────────────────────────────────────────────────────────────

  async anchor(nodeID: number, assetID: number): Promise<void> {
    if (nodeID <= 0 || assetID <= 0) return;
    const valid=await this.queueExec(`WITH permitted AS (
      SELECT n.id FROM exploration_nodes n JOIN tasks t ON t.exploration_id=n.exploration_id
      WHERE n.exploration_id=$1 AND n.id=$2 AND task_asset_linked(t.id,$3)
    ), saved AS (
      INSERT INTO exploration_anchors(node_id, asset_id) SELECT id,$3 FROM permitted ON CONFLICT DO NOTHING
    ) SELECT id FROM permitted`,this.expID,nodeID,assetID);
    if(!valid)throw new Error('节点或资产不属于当前任务的可写范围');
  }

  async anchorAssetIDs(nodeID: number): Promise<number[]> {
    if (nodeID <= 0) return [];
    const res = await this.db.query<{ asset_id: string }>(
      `SELECT anchor.asset_id FROM exploration_anchors anchor
       JOIN exploration_nodes node ON node.id=anchor.node_id AND node.exploration_id=$2
       WHERE anchor.node_id=$1 ORDER BY anchor.asset_id`,
      [nodeID, this.expID],
    );
    return res.rows.map((r) => Number(r.asset_id));
  }

  async lineageAnchorAssetIDsForNodes(nodeIDs: number[]): Promise<Map<number, number[]>> {
    const byNode = new Map<number, number[]>();
    if (nodeIDs.length === 0) return byNode;
    const res = await this.db.query<{ root_id: string; asset_id: string }>(
      `WITH RECURSIVE lineage(root_id,id) AS (
         SELECT id,id FROM exploration_nodes WHERE id=ANY($1::bigint[]) AND exploration_id=$2
         UNION
         SELECT child.root_id,edge.src_id
         FROM exploration_edges edge
         JOIN lineage child ON child.id=edge.dst_id
         WHERE edge.exploration_id=$2
       )
       SELECT DISTINCT lineage.root_id,anchor.asset_id
       FROM lineage
       JOIN exploration_anchors anchor ON anchor.node_id=lineage.id
       ORDER BY lineage.root_id,anchor.asset_id`,
      [nodeIDs, this.expID],
    );
    for (const row of res.rows) {
      const root = Number(row.root_id);
      const list = byNode.get(root) ?? [];
      list.push(Number(row.asset_id));
      byNode.set(root, list);
    }
    return byNode;
  }

  async lineageAnchorAssetIDs(nodeID: number): Promise<number[]> {
    return (await this.lineageAnchorAssetIDsForNodes([nodeID])).get(nodeID) ?? [];
  }

  async link(from: number, rel: string, to: number): Promise<void> {
    // Only a goal proof may reference a direct source. Its destination
    // always belongs to this graph. A duplicate valid edge remains a no-op.
    const valid=await this.queueExec(`WITH permitted AS (
      SELECT dst.exploration_id,src.id src_id,dst.id dst_id
      FROM exploration_nodes dst JOIN exploration_nodes src ON src.id=$2
      WHERE dst.id=$4 AND dst.exploration_id=$1 AND (
        src.exploration_id=$1 OR ($3='proves' AND dst.kind='goal' AND src.kind IN ('fact','finding')
          AND EXISTS(SELECT 1 FROM tasks t JOIN task_relations r ON r.task_id=t.id
            JOIN tasks parent ON parent.id=r.source_task_id
            WHERE t.exploration_id=$1 AND t.deleted_at IS NULL AND parent.deleted_at IS NULL
              AND parent.exploration_id=src.exploration_id)))
    ), saved AS (
      INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id)
      SELECT exploration_id,src_id,$3,dst_id FROM permitted ON CONFLICT DO NOTHING
    ) SELECT src_id FROM permitted`,this.expID,from,rel,to);
    if(!valid)throw new Error('探索图关系的来源或目标不在当前任务授权范围内');
  }

  // ─── 状态机 ───────────────────────────────────────────────────────────────

  async setNodeState(id: number, state: string): Promise<void> {
    await this.queueExec(
      `UPDATE exploration_nodes SET state=$1, blocked_reason=NULL, content_version=content_version+1
       WHERE id=$2 AND exploration_id=$3 AND (kind<>'intent' OR payload->>'cancelled_by_user' IS DISTINCT FROM 'true')`,
      state, id, this.expID,
    );
  }

  async updateGoalPayload(id: number, text: string, vulnclass: string): Promise<void> {
    const payload: Record<string, unknown> = { text };
    if (vulnclass !== "") payload["vulnclass"] = vulnclass;
    const n = await this.db.transaction(async db => {
      await db.query('SELECT id FROM tasks WHERE exploration_id=$1 ORDER BY id FOR NO KEY UPDATE', [this.expID]);
      return db.exploration(this.expID).queueExec(
      `WITH edited AS (
        UPDATE exploration_nodes n SET payload=(n.payload-'text'-'vulnclass')||$1::jsonb,
          state=CASE WHEN n.payload->>'text' IS DISTINCT FROM $1::jsonb->>'text' THEN 'open' ELSE n.state END
        FROM exploration_nodes previous
        WHERE n.id=$2 AND n.exploration_id=$3 AND n.kind='goal' AND previous.id=n.id
        RETURNING n.id,previous.payload->>'text' IS DISTINCT FROM $1::jsonb->>'text' AS changed
       ), cleared AS (
         DELETE FROM exploration_edges e USING edited
         WHERE edited.changed AND e.exploration_id=$3 AND e.dst_id=edited.id AND e.rel=$4
       )
       SELECT id FROM edited`,
      jsonbClean(JSON.stringify(payload)), id, this.expID, RelProves,
    );
    });
    if (n === 0) throw new Error("目标不存在");
  }

  async deleteGoal(id: number): Promise<void> {
    const n = await this.db.transaction(async db => {
      await db.query('SELECT id FROM tasks WHERE exploration_id=$1 ORDER BY id FOR NO KEY UPDATE', [this.expID]);
      return db.exploration(this.expID).queueExec(`DELETE FROM exploration_nodes WHERE id=$1 AND exploration_id=$2 AND kind='goal'`, id, this.expID);
    });
    if (n === 0) throw new Error("目标不存在");
  }

  async resetRunningIntents(): Promise<number> {
    return this.queueExec(
      `UPDATE exploration_nodes SET state='open', owner='', completed_at=NULL, blocked_reason=NULL,
       payload=payload||jsonb_build_object('resume_requested',true,'execution_stop',jsonb_build_object(
         'version',1,'reason','executor_recovered','summary','原执行器不可用，由新租约恢复',
         'recorded_at',now(),'accepted_result',false,
         'recovery','先核对已保存事实、工具结果和检查点，仅继续未完成的验收；不得重复已成功的操作。已提交结果由宿主重新验收。'
           ||CASE WHEN payload->'progress'->>'next_step' IS NOT NULL THEN ' 上次检查点记录（可能早于事实写回）：'||(payload->'progress'->>'next_step') ELSE '' END))
       WHERE exploration_id=$1 AND kind='intent' AND state='running' AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'`,
      this.expID,
    );
  }

  async reopenIntent(id: number): Promise<boolean> {
    const n = await this.queueExec(
      `UPDATE exploration_nodes SET state='open', completed_at=NULL, blocked_reason=NULL,
         payload=CASE WHEN payload ? 'execution_result' THEN (payload-'execution_result'-'execution_result_basis')||jsonb_build_object('previous_result',payload->'execution_result') ELSE payload END
       WHERE id=$1 AND exploration_id=$2 AND kind='intent'
         AND state IN ('paused','blocked','exhausted','stopped') AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'`,
      id, this.expID,
    );
    return n > 0;
  }

  async reopenBlockedIntents(): Promise<number> {
    return this.queueExec(
      `UPDATE exploration_nodes SET state='open', completed_at=NULL, blocked_reason=NULL,
         payload=CASE WHEN payload ? 'execution_result' THEN (payload-'execution_result'-'execution_result_basis')||jsonb_build_object('previous_result',payload->'execution_result') ELSE payload END
       WHERE exploration_id=$1 AND kind='intent' AND state='blocked' AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'`,
      this.expID,
    );
  }

  private isTerminalIntentState(state: string): boolean {
    return state === "done" || state === "blocked" || state === "exhausted" || state === "stopped";
  }

  async setIntentState(id: number, state: string): Promise<void> {
    const terminal = this.isTerminalIntentState(state);
    await this.queueExec(
      `UPDATE exploration_nodes
       SET state=$1, blocked_reason=NULL, content_version=content_version+1, completed_at = CASE WHEN $4 THEN now() ELSE NULL END
       WHERE id=$2 AND exploration_id=$3 AND kind='intent' AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'`,
      state, id, this.expID, terminal,
    );
  }

  async compareAndSetIntentState(id: number, expected: string, state: string): Promise<boolean> {
    const terminal = this.isTerminalIntentState(state);
    const n = await this.queueExec(
      `UPDATE exploration_nodes
       SET state=$1, blocked_reason=NULL, content_version=content_version+1, completed_at = CASE WHEN $5 THEN now() ELSE NULL END
       WHERE id=$2 AND exploration_id=$3 AND kind='intent' AND state=$4 AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'`,
      state, id, this.expID, expected, terminal,
    );
    return n === 1;
  }

  // ─── 读取 ─────────────────────────────────────────────────────────────────

  // Resolve ownership and read the payload in the same statement. A revoked
  // source relationship cannot authorize a later fetch by global node ID.
  async readVisibleNode(taskID:number,id:number) {
    const row=(await this.db.query(`SELECT ${NODE_COLS},n.exploration_id,owner_task.task_id
      FROM exploration_nodes n JOIN (
        SELECT t.id task_id,t.exploration_id graph_id FROM tasks t WHERE ${readableTaskSQL('t','$1','$2')}
      ) owner_task ON owner_task.graph_id=n.exploration_id
      WHERE n.id=$3 AND exploration_node_readable(n.exploration_id,n.id)`,
      [taskID,this.expID,id])).rows[0];
    return row ? {node:this.mapNode(row),taskID:Number(row.task_id),expID:Number(row.exploration_id)} : null;
  }

  /** The transaction must hold the task lock. Fence late writes against
   * cancellation, result submission and reassignment before any side effect. */
  async lockWorkerIntent(id:number,worker:string|undefined):Promise<Node> {
    if(!this.db.transactionClient||!worker)throw new Error('缺少 Worker 写回身份或事务');
    await this.db.query('SELECT pg_advisory_xact_lock($1)',[-this.expID]);
    const row=(await this.db.query(`SELECT ${NODE_COLS} FROM exploration_nodes
      WHERE exploration_id=$1 AND id=$2 AND kind='intent' FOR UPDATE`,[this.expID,id])).rows[0];
    if(!row||row.state!=='running'||row.owner!==worker)throw new GraphWriteDenied('意图未在当前 Worker 运行或归属已改变');
    const intent=this.mapNode(row);
    if(intent.payload.cancelled_by_user===true)throw new GraphWriteDenied('执行意图已取消');
    if(intent.payload.execution_result)throw new GraphWriteDenied('意图结果已提交，不能追加写回');
    return intent;
  }

  async getNode(id: number): Promise<Node | null> {
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT ${NODE_COLS} FROM exploration_nodes WHERE exploration_id=$1 AND id=$2`,
      [this.expID, id],
    );
    return res.rows[0] ? this.mapNode(res.rows[0]) : null;
  }

  async nodesByIDs(ids: number[]): Promise<Node[]> {
    if (ids.length === 0) return [];
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT ${NODE_COLS} FROM exploration_nodes WHERE exploration_id=$1 AND id=ANY($2::bigint[]) ORDER BY id`,
      [this.expID, ids],
    );
    return res.rows.map((r) => this.mapNode(r));
  }

  async listByKind(kind: string, limit = 500): Promise<Node[]> {
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT ${NODE_COLS} FROM exploration_nodes WHERE exploration_id=$1 AND kind=$2 ORDER BY id DESC LIMIT $3`,
      [this.expID, kind, limit],
    );
    return res.rows.map((r) => this.mapNode(r));
  }

  async frontier(limit = 50): Promise<Node[]> {
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT ${NODE_COLS} FROM exploration_nodes
       WHERE exploration_id=$1 AND kind='intent' AND state='open' AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'
       ORDER BY CASE WHEN (SELECT worker_queue_manual FROM explorations WHERE id=$1) THEN queue_position ELSE 0 END,
                CASE WHEN (SELECT worker_queue_manual FROM explorations WHERE id=$1) THEN 0 ELSE priority END DESC, id ASC LIMIT $2`,
      [this.expID, limit],
    );
    return res.rows.map((r) => this.mapNode(r));
  }

  async hasActiveIntent(): Promise<boolean> {
    const res = await this.db.query<{ ok: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent' AND state IN ('open','running')) AS ok`,
      [this.expID],
    );
    return res.rows[0]?.ok === true;
  }

  async hasRunningIntent(): Promise<boolean> {
    const res = await this.db.query<{ ok: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent' AND state='running') AS ok`,
      [this.expID],
    );
    return res.rows[0]?.ok === true;
  }

  async hasOpenIntent(): Promise<boolean> {
    const res = await this.db.query<{ ok: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM exploration_nodes
       WHERE exploration_id=$1 AND kind='intent' AND state='open' AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'
       AND ${INTENT_ASSETS_ALLOWED}) AS ok`,
      [this.expID],
    );
    return res.rows[0]?.ok === true;
  }

  async executionCounts(): Promise<{ running: number; goals: number; met: number; goalsReady: boolean; goalsSatisfied: boolean; goalOperator: "AND" | "OR" }> {
    const res = await this.db.query<{ running: string; goals: string; met: string; ready: boolean; satisfied: boolean; goal_operator: "AND" | "OR" }>(
      `SELECT (SELECT count(*) FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent' AND state='running') running,
              total AS goals,met,ready,goal_rule_satisfied(total,met,ready,t.goal_operator) satisfied,t.goal_operator
              FROM task_goal_progress($1) LEFT JOIN tasks t ON t.exploration_id=$1 AND t.deleted_at IS NULL`,
      [this.expID],
    );
    const row = res.rows[0];
    return { running: Number(row?.running ?? 0), goals: Number(row?.goals ?? 0), met: Number(row?.met ?? 0),
      goalsReady:row?.ready===true, goalsSatisfied:row?.satisfied===true, goalOperator:row?.goal_operator??"AND" };
  }

  // ─── Worker 队列（worker_queue.go）────────────────────────────────────────

  private async queueSnapshot(tx: QueueTx): Promise<{ executionMode: string; version: number; manual: boolean; items: Node[] }> {
    const meta = await tx.query<{ worker_queue_manual: boolean; worker_queue_version: number }>(
      `SELECT worker_queue_manual, worker_queue_version FROM explorations WHERE id=$1`,
      [this.expID],
    );
    const m = meta.rows[0]!;
    const modeRes = await tx.query<{ mode: string }>(
      `SELECT COALESCE((SELECT execution_mode FROM tasks WHERE exploration_id=$1 AND deleted_at IS NULL),'managed') AS mode`,
      [this.expID],
    );
    const res = await tx.query<Record<string, unknown>>(
      `SELECT ${NODE_COLS} FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent' AND state='open'
       AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'
       ORDER BY CASE WHEN $2 THEN queue_position ELSE 0 END, CASE WHEN $2 THEN 0 ELSE priority END DESC,id`,
      [this.expID, m.worker_queue_manual],
    );
    return {
      executionMode: modeRes.rows[0]?.mode ?? EXECUTION_MANAGED,
      version: Number(m.worker_queue_version),
      manual: m.worker_queue_manual,
      items: res.rows.map((r) => this.mapNode(r)),
    };
  }

  async workerQueue(): Promise<{ executionMode: string; version: number; manual: boolean; items: Node[] }> {
    const { tx, release } = await this.beginQueue();
    try {
      const q = await this.queueSnapshot(tx);
      await tx.commit();
      return q;
    } catch (err) {
      await tx.rollback();
      throw err;
    } finally {
      release();
    }
  }

  async moveWorker(id: number, before: number | null, version: number): Promise<{ executionMode: string; version: number; manual: boolean; items: Node[] }> {
    const { tx, release } = await this.beginQueue();
    try {
      const q = await this.queueSnapshot(tx);
      if (q.version !== version) throw new IntentStateConflictError();
      const moving = q.items.find((n) => n.id === id);
      const remaining = q.items.filter((n) => n.id !== id);
      const validTarget = before === null || q.items.some((n) => n.id === before);
      if (!moving || !validTarget || before === id) throw new IntentStateConflictError();
      const ordered: Node[] = [];
      for (const n of remaining) {
        if (before !== null && n.id === before) ordered.push(moving!);
        ordered.push(n);
      }
      if (before === null) ordered.push(moving!);
      await tx.query(`UPDATE explorations SET worker_queue_manual=true,worker_queue_version=worker_queue_version+1 WHERE id=$1`, [this.expID]);
      for (let i = 0; i < ordered.length; i++) {
        await tx.query(`UPDATE exploration_nodes SET queue_position=$1 WHERE id=$2 AND exploration_id=$3`, [i + 1, ordered[i]!.id, this.expID]);
      }
      const q2 = await this.queueSnapshot(tx);
      await tx.commit();
      return q2;
    } catch (err) {
      await tx.rollback();
      throw err;
    } finally {
      release();
    }
  }

  /** 快照与认领同事务：重排无法使 frontier 快照失效；CAS open→running 原子领取。 */
  async claimNextWorker(owner: string, eligible?: (n: Node) => boolean): Promise<Node | null> {
    const { tx, release } = await this.beginQueue();
    try {
      const meta=(await tx.query<{task_id:string;manual:boolean;mode:string;met:boolean;goal_operator:string|null;auto_scenario:string|null}>(`SELECT t.id task_id,e.worker_queue_manual manual,
        CASE WHEN t.auto_scenario IS NULL THEN task_goals_satisfied(e.id) ELSE false END met,
        COALESCE(t.execution_mode,'managed') mode,t.goal_operator,t.auto_scenario
        FROM explorations e JOIN tasks t ON t.exploration_id=e.id AND t.deleted_at IS NULL
        WHERE e.id=$1 AND t.archived_at IS NULL AND t.status='running' AND NOT t.paused AND NOT t.queued
        FOR SHARE OF t SKIP LOCKED`,[this.expID])).rows[0];
      if(!meta){await tx.commit();return null;}
      if(meta.mode!==EXECUTION_MANUAL&&meta.goal_operator==='OR'&&meta.met){await tx.commit();return null;}
      // Saving managed mode during review must not dispatch work that still lacks a grant.
      const requiresDispatch=meta.mode===EXECUTION_MANUAL||await hasDeferredOperationReview(tx,Number(meta.task_id),this.expID);
      // Keep UI reordering's complete snapshot separate from execution. Keyset
      // pages cap decoded payloads; all eligibility/fencing predicates still run
      // in the original queue transaction. Production stops after a stale page
      // so another task can use the dispatcher before the next pass.
      let cursor:{rank:number;id:number}|undefined;
      for(;;){
      const rank=meta.manual?'queue_position':'-priority';
      const page=await tx.query<Record<string,unknown>>(`SELECT ${NODE_COLS},${rank} AS claim_rank
        FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent' AND state='open'
        AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'
        AND payload->>'needs_replanning' IS DISTINCT FROM 'true'
        AND (NOT $4::boolean OR origin IS DISTINCT FROM 'planner' OR payload->>'resume_requested'='true' OR payload->>'dispatch_source'='mainagent')
        AND ($2::bigint IS NULL OR (${rank},id)>($2::bigint,$3::bigint))
        AND ${INTENT_ASSETS_ALLOWED}
        ${INTENT_DISPATCH_PREDICATE}
        AND (NOT $5::boolean OR payload->>'dispatch_requested'='true')
        ORDER BY ${rank},id LIMIT 64`,[this.expID,cursor?.rank??null,cursor?.id??null,meta.mode!==EXECUTION_MANUAL&&meta.met,requiresDispatch]);
      if(!page.rows.length)break;
      for (const row of page.rows) {
        const n=this.mapNode(row);cursor={rank:Number(row.claim_rank),id:n.id};
        if (eligible && !eligible(n)) continue;
        if(n.payload.needs_replanning===true)continue;
        // Older releases could already have queued a retry before the restart.
        const hold=await retryUsageHold(tx,this.expID,n.payload.retry_of);
        if(hold){
          await tx.query(`UPDATE exploration_nodes SET state='paused',owner='',blocked_reason=$2,
            payload=(payload-'resume_requested')||jsonb_build_object('execution_stop',jsonb_build_object(
              'version',1,'reason','token_usage_unknown','summary',$2::text,'recorded_at',now(),'accepted_result',false))
            WHERE id=$1 AND state='open'`,[n.id,hold]);
          continue;
        }
        const contract=normalizeContract(n.payload.contract,String(n.payload.summary??''));
        let stale='';
        for(const ref of contract.basis){
          // A resumed attempt continues its original session against current
          // evidence. Version changes do not strand it, but deleted/revoked or
          // no-longer-confirmed evidence still requires fresh planning.
          const basis=(await tx.query("SELECT n.content_version,n.report_revision FROM exploration_nodes n WHERE n.id=$1 AND n.kind IN ('fact','finding') AND n.state IN ('confirmed','origin') AND exploration_node_readable(n.exploration_id,n.id) AND (n.exploration_id=$2 OR n.exploration_id IN (SELECT src.exploration_id FROM tasks current JOIN task_relations r ON r.task_id=current.id JOIN tasks src ON src.id=r.source_task_id WHERE current.exploration_id=$2 AND src.deleted_at IS NULL))",[ref.node_id,this.expID])).rows[0];
          if(!basis){stale=`依据 node:${ref.node_id} 已撤销或不可读`;break;}
          if(n.payload.resume_requested!==true&&Number(basis.content_version)-Number(basis.report_revision)!==ref.version-(ref.report_revision??0)){
            stale=`依据 node:${ref.node_id} 内容版本已变化（v${ref.version} → v${basis.content_version}）`;break;
          }
        }
        if(stale){
          await tx.query("UPDATE exploration_nodes SET payload=payload||'{\"needs_replanning\":true}'::jsonb,blocked_reason=$2 WHERE id=$1",[n.id,`${stale}，尚未启动 Worker，等待重新规划。`]);
          await tx.query("INSERT INTO blackboard_wakeups(exploration_id,event_key,kind,node_id) VALUES($1,'basis-stale:'||$2::bigint::text||':'||txid_current()::text,'control_changed',$2::bigint) ON CONFLICT DO NOTHING",[this.expID,n.id]);
          continue;
        }
        if(!meta.auto_scenario&&meta.mode!==EXECUTION_MANUAL&&n.origin==='planner'&&n.payload.resume_requested!==true&&n.payload.dispatch_source!=='mainagent'){
          // Serialize the final goal proof with the actual claim, not only the
          // earlier reservation. No new automatic work after goal completion.
          const met=await tx.query("SELECT 1 WHERE task_goals_satisfied($1)",[this.expID]);
          if(met.rowCount)continue;
        }
        const res = await tx.query(
          `UPDATE exploration_nodes SET state='running',owner=$1,blocked_reason=NULL,payload=payload || jsonb_build_object('dispatch_requested',true)
           WHERE id=$2 AND exploration_id=$3 AND state='open' AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'
           AND ${INTENT_ASSETS_ALLOWED}${INTENT_DISPATCH_PREDICATE}`,
          [owner, n.id, this.expID],
        );
        if ((res.rowCount ?? 0) === 1) {
          await tx.commit();
          return n;
        }
      }
      if(!eligible||page.rows.length<64)break;
      }
      await tx.commit();
      return null;
    } catch (err) {
      await tx.rollback();
      throw err;
    } finally {
      release();
    }
  }

  // ─── Activity（appendActivity 平移）───────────────────────────────────────

  async appendActivity(a: Activity): Promise<number> {
    if(!this.db.transactionClient)return this.db.transaction(db=>db.exploration(this.expID).appendActivity(a));
    await this.db.query("SELECT pg_advisory_xact_lock($1)",[-this.expID]);
    const tokens = a.kind === "result";
    const res = await this.db.query<{ id: string }>(
      `INSERT INTO activity(exploration_id, node_id, worker, kind, tool, tool_use_id, is_error, summary, detail, metadata,
                            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, main_seg, created_at)
       VALUES ($1,$2,NULLIF($3,''),$4,NULLIF($5,''),NULLIF($6,''),$7,NULLIF($8,''),$9,$10::jsonb,$11,$12,$13,$14,$15,COALESCE($16::timestamptz,now()))
       RETURNING id`,
      [
        this.expID,
        a.node_id ?? null,
        utf8Clean(a.worker ?? ""),
        a.kind ?? null,
        utf8Clean(a.tool ?? ""),
        a.tool_use_id ?? null,
        a.is_error ?? false,
        utf8Clean(a.summary ?? "").slice(0, 20000),
        utf8Clean(a.detail ?? ""),
        a.metadata ? jsonbClean(JSON.stringify(a.metadata)) : "{}",
        tokens ? (a.input_tokens ?? null) : null,
        tokens ? (a.output_tokens ?? null) : null,
        tokens ? (a.cache_read_tokens ?? null) : null,
        tokens ? (a.cache_write_tokens ?? null) : null,
        a.main_seg ?? null,
        a.created_at ?? null,
      ],
    );
    return Number(res.rows[0]!.id);
  }
}

// ─── 意图指纹（IntentFingerprint 平移）──────────────────────────────────────

export function intentFingerprint(summary: string, anchors: number[]): string {
  const normalized = directionIdentity(summary);
  if (normalized === "") return "";
  const ids = [...new Set(anchors.filter((a) => a > 0))].sort((a, b) => a - b);
  const key = normalized + "\x00" + JSON.stringify(ids);
  return createHash("sha256").update(key, "utf8").digest("hex");
}
