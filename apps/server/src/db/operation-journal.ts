import {resolveAssetFilter} from './asset-context.js';
import {createHash,randomUUID} from 'node:crypto';
import type {Database} from './index.js';
import type {ToolRunContext} from '../tools/context.js';
import {contextNode} from '../tools/context-pages.js';
import {interruptionText,type OperationInterruption} from './operation-interruption.js';

export function stableJSON(value:unknown):string {
  if(Array.isArray(value))return '['+value.map(stableJSON).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.entries(value).filter(([,v])=>v!==undefined)
    .sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>JSON.stringify(k)+':'+stableJSON(v)).join(',')+'}';
  return JSON.stringify(value)??'null';
}
export const operationFingerprint=(tool:string,args:unknown)=>createHash('sha256').update(stableJSON([tool,args])).digest('hex');
function terminalResult(result:unknown):{session_id?:string;running?:boolean;closed?:boolean}{
  try{const content=(result as {content?:{type:string;text?:string}[]})?.content;
    return JSON.parse(content?.filter(c=>c.type==='text').map(c=>c.text??'').join('\n')??'{}');
  }catch{return {};}
}

export async function migrateOperationJournal(db:Database){
  await db.query(`CREATE TABLE IF NOT EXISTS worker_operation_epochs (
    intent_id BIGINT PRIMARY KEY REFERENCES exploration_nodes(id) ON DELETE CASCADE,
    task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    execution_id UUID NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS worker_operations (
    id BIGSERIAL PRIMARY KEY, task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    intent_id BIGINT NOT NULL REFERENCES exploration_nodes(id) ON DELETE CASCADE,
    execution_id UUID NOT NULL, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL,
    fingerprint TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('running','returned','uncertain','confirmed','retry_allowed','superseded')),
    result JSONB, is_error BOOLEAN, replayed BOOLEAN NOT NULL DEFAULT false, started_at TIMESTAMPTZ NOT NULL DEFAULT now(), finished_at TIMESTAMPTZ,
    previous_id BIGINT REFERENCES worker_operations(id), UNIQUE(execution_id,tool_call_id)
  );
  ALTER TABLE worker_operations ADD COLUMN IF NOT EXISTS replayed BOOLEAN NOT NULL DEFAULT false;
  ALTER TABLE worker_operations ADD COLUMN IF NOT EXISTS volatile BOOLEAN NOT NULL DEFAULT false;
  ALTER TABLE worker_operations ADD COLUMN IF NOT EXISTS terminal_id TEXT;
  CREATE INDEX IF NOT EXISTS worker_operations_lookup ON worker_operations(intent_id,fingerprint,id DESC);
  CREATE INDEX IF NOT EXISTS worker_operations_task ON worker_operations(task_id,id);`);
}
type Row={id:string;execution_id:string;tool_name:string;fingerprint:string;status:string;result:unknown;is_error:boolean|null;intent_id:string;[key:string]:unknown};
const RESULT_ENCODING='fate.operation-result.json-string.v1';
function encodedResult(value:unknown):value is {encoding:typeof RESULT_ENCODING;json:string}{
  return !!value&&typeof value==='object'&&Object.keys(value).length===2
    &&(value as Record<string,unknown>).encoding===RESULT_ENCODING&&typeof (value as Record<string,unknown>).json==='string';
}
/** PostgreSQL JSONB rejects NUL and lone surrogates, even though native tool results may contain them.
 * Preserve the complete serialized value as a JSON string when needed: never strip bytes or rerun a tool.
 * Legacy plain JSONB receipts remain readable. Escape-looking literal text can safely use the same envelope. */
function serializeResult(value:unknown):string {
  const raw=JSON.stringify(value)??'null';
  return /\\u(?:0000|d[89a-f][0-9a-f]{2})/i.test(raw)||encodedResult(value)
    ?JSON.stringify({encoding:RESULT_ENCODING,json:raw}):raw;
}
const deserializeResult=(value:unknown):unknown=>encodedResult(value)?JSON.parse(value.json):value;
export class OperationUncertainError extends Error {
  constructor(public operationID:number,detail?:string){super(detail??`operation:${operationID} 的实际执行结果未知，本次调用未执行。请核对已有记录，不自动重放。`);}
}

const TASK_OPERATION_REVIEW_SQL = `
    SELECT o.intent_id,o.id,n.state='paused' AND COALESCE(n.payload->>'operation_review_deferred'='true',false) deferred
    FROM worker_operations o JOIN exploration_nodes n ON n.id=o.intent_id
    WHERE o.task_id=$1 AND n.exploration_id=$2 AND n.kind='intent'
      AND (n.state IN ('running','open') OR (n.state='paused' AND
        (n.payload->>'operation_review_deferred'='true' OR
         n.payload#>>'{execution_stop,reason}' IN ('operation_uncertain','task_paused','lease_lost','service_shutdown'))))
      AND n.payload->>'cancelled_by_user' IS DISTINCT FROM 'true'
      AND n.payload#>>'{execution_stop,accepted_result}' IS DISTINCT FROM 'true'
      AND (o.status IN ('running','uncertain') OR (o.status='returned' AND o.volatile))`;

export async function pendingTaskOperations(db:Database,taskID:number,expID:number){
  const {rows}=await db.query<{intent_id:string;id:string;deferred:boolean}>(
    `${TASK_OPERATION_REVIEW_SQL} ORDER BY o.intent_id,o.id`,[taskID,expID]);
  return rows;
}

export async function hasDeferredOperationReview(db:Pick<Database,'query'>,taskID:number,expID:number){
  const result=await db.query(`SELECT 1 FROM (${TASK_OPERATION_REVIEW_SQL}) pending WHERE deferred LIMIT 1`,[taskID,expID]);
  return (result.rowCount??0)>0;
}

// A live terminal is still usable by its owner, but cannot survive a new execution epoch.
export async function pendingWorkerOperations(db:Database,intentID:number,recovering:boolean){
  const {rows}=await db.query<{id:string;tool_name:string;status:string}>(`SELECT id,tool_name,status FROM worker_operations
    WHERE intent_id=$1 AND (status IN ('running','uncertain') OR ($2 AND status='returned' AND volatile))
    ORDER BY id LIMIT 20`,[intentID,recovering]);
  return rows;
}

export function interruptedOperationMessage(operations:{id:string}[]){
  return `上次执行中断，操作 ${operations.map(o=>'operation:'+o.id).join(', ')} 的结果未知，该 Worker 保持停止。`;
}

async function operationInterruption(db:Database,row:Row):Promise<OperationInterruption>{
  const stored=(deserializeResult(row.result) as {interruption?:OperationInterruption}|null)?.interruption;
  if(stored?.source==='executor')return stored;
  // Link by the operation reference, not proximity in time or the Worker's current state.
  const activity=(await db.query(`SELECT a.id,a.metadata->'execution_stop' stop FROM activity a
    JOIN tasks t ON t.exploration_id=a.exploration_id
    WHERE t.id=$1 AND a.node_id=$2 AND a.metadata->'execution_stop'->'operations' @> $3::jsonb
    ORDER BY a.id LIMIT 1`,[row.task_id,row.intent_id,JSON.stringify([{ref:`operation:${row.id}`}])])).rows[0];
  const stop=activity?.stop as {reason?:string;summary?:string;recorded_at?:string}|undefined;
  return stop&&activity?{reason:stop.reason??'unknown',phase:'unknown',message:String(stop.summary??'').slice(0,4000),
    recorded_at:stop.recorded_at,source:'activity',activity_ref:`activity:${activity.id}`}:
    {reason:'unknown',phase:'unknown',message:'未保存完整工具返回，不能确认已完成的步骤。',source:'unknown'};
}

/** Domain ownership is checked inside the same transaction as every durable transition. */
export class WorkerOperationJournal {
  readonly executionID=randomUUID();
  recoveryBlocked=false;
  constructor(private ctx:ToolRunContext){}
  private async blocked(db:Database,row:Row):Promise<never>{
    this.recoveryBlocked=true;
    throw new OperationUncertainError(Number(row.id),interruptionText(Number(row.id),await operationInterruption(db,row),true,row.started_at,row.finished_at));
  }
  private async owned(db:Database){
    await this.ctx.hooks.assertOwnership?.(db);
    const node=(await db.query(`SELECT n.state,n.owner,t.paused,t.deleted_at,t.status task_status
      FROM exploration_nodes n JOIN tasks t ON t.exploration_id=n.exploration_id
      WHERE n.id=$1 AND t.id=$2 FOR UPDATE OF n`,[this.ctx.intentID,this.ctx.taskID])).rows[0];
    if(!node||node.state!=='running'||node.owner!==this.ctx.workerName||node.paused||node.deleted_at||['done','failed','timeout','stopped'].includes(String(node.task_status)))
      throw new Error('操作记录的意图归属或执行状态已变化');
  }
  private async epoch(db:Database){
    const r=await db.query('SELECT 1 FROM worker_operation_epochs WHERE intent_id=$1 AND execution_id=$2 FOR UPDATE',[this.ctx.intentID,this.executionID]);
    if(!r.rowCount)throw new Error('操作记录的执行代次已失效');
  }
  async start(){
    const intentID=this.ctx.intentID;
    if(!intentID)throw new Error('Worker 操作记录缺少意图 ID');
    const pending=await this.ctx.db.transaction(async db=>{
      await this.owned(db);
      await db.query(`INSERT INTO worker_operation_epochs(intent_id,task_id,execution_id) VALUES($1,$2,$3)
        ON CONFLICT(intent_id) DO UPDATE SET execution_id=excluded.execution_id,updated_at=now()`,[this.ctx.intentID,this.ctx.taskID,this.executionID]);
      await db.query(`UPDATE worker_operations SET status='uncertain' WHERE intent_id=$1 AND
        (status='running' OR status='returned' AND volatile)`,[this.ctx.intentID]);
      return pendingWorkerOperations(db,intentID,true);
    });
    // Commit the new epoch and the uncertain status before stopping admission.
    if(pending.length){
      this.recoveryBlocked=true;
      throw new OperationUncertainError(Number(pending[0]!.id),interruptedOperationMessage(pending));
    }
  }
  async begin(tool:string,callID:string,args:unknown):Promise<{id:number;replay?:unknown}>{
    const fingerprint=operationFingerprint(tool,args);
    return this.ctx.db.transaction(async db=>{
      await this.owned(db);await this.epoch(db);
      const own=(await db.query<Row>('SELECT * FROM worker_operations WHERE execution_id=$1 AND tool_call_id=$2',[this.executionID,callID])).rows[0];
      if(own){
        if(own.fingerprint!==fingerprint)throw new Error('同一工具调用 ID 的参数已变化');
        if(own.status==='returned')return {id:Number(own.id),replay:deserializeResult(own.result)};
        return this.blocked(db,own);
      }
      // Repeated live reads/polls remain possible. A settled steering cancellation
      // is reused even within this execution, so continuation cannot replay it.
      const old=(await db.query<Row>(`SELECT * FROM worker_operations WHERE intent_id=$1 AND fingerprint=$2 ORDER BY id DESC LIMIT 1`,[this.ctx.intentID,fingerprint])).rows[0];
      const cancelled=(deserializeResult(old?.result) as {details?:{outcome?:string}}|null)?.details?.outcome==='steering_cancelled';
      if(old&&(old.execution_id!==this.executionID||cancelled)&&(old.status==='returned'||old.status==='confirmed')){
        const replay=old.status==='returned'?deserializeResult(old.result):{content:[{type:'text',text:JSON.stringify({operation_ref:`operation:${old.id}`,status:'operator_confirmed',note:'操作已由人工核对完成；原工具返回未记录，不补造输出。'})}]};
        const alias=await db.query(`INSERT INTO worker_operations(task_id,intent_id,execution_id,tool_call_id,tool_name,fingerprint,status,result,is_error,previous_id,replayed,finished_at)
          VALUES($1,$2,$3,$4,$5,$6,'returned',$7::jsonb,$8,$9,true,now()) RETURNING id`,
          [this.ctx.taskID,this.ctx.intentID,this.executionID,callID,tool,fingerprint,serializeResult(replay),old.is_error??false,old.id]);
        return {id:Number(alias.rows[0]!.id),replay};
      }
      // Any unresolved external effect in this intent must be reconciled before more effectful operations.
      const unknown=(await db.query<Row>(`SELECT * FROM worker_operations WHERE intent_id=$1 AND status='uncertain' ORDER BY id LIMIT 1`,[this.ctx.intentID])).rows[0];
      if(unknown)return this.blocked(db,unknown);
      if(old?.status==='retry_allowed')await db.query("UPDATE worker_operations SET status='superseded' WHERE id=$1",[old.id]);
      const r=await db.query(`INSERT INTO worker_operations(task_id,intent_id,execution_id,tool_call_id,tool_name,fingerprint,status,previous_id)
        VALUES($1,$2,$3,$4,$5,$6,'running',$7) RETURNING id`,[this.ctx.taskID,this.ctx.intentID,this.executionID,callID,tool,fingerprint,old?.status==='retry_allowed'?old.id:null]);
      return {id:Number(r.rows[0]!.id)};
    });
  }
  async finish(id:number,result:unknown,isError:boolean){
    await this.ctx.db.transaction(async db=>{
      await this.owned(db);await this.epoch(db);
      const terminal=terminalResult(result);
      const r=await db.query(`UPDATE worker_operations SET status='returned',result=$3::jsonb,is_error=$4,finished_at=now(),
        volatile=(tool_name IN ('shell_open','shell_send') AND $5),terminal_id=$6
        WHERE id=$1 AND execution_id=$2 AND status='running' RETURNING id`,[id,this.executionID,serializeResult(result),isError,terminal.running!==false&&terminal.closed!==true,terminal.session_id??null]);
      if(!r.rowCount)throw new Error('操作记录已失效，不能确认结果');
      if(terminal.session_id&&(terminal.running===false||terminal.closed===true))
        await db.query('UPDATE worker_operations SET volatile=false WHERE intent_id=$1 AND terminal_id=$2 AND status=$3',[this.ctx.intentID,terminal.session_id,'returned']);
    });
  }
  async observeTerminal(result:unknown){
    const terminal=terminalResult(result);
    if(!terminal.session_id||terminal.running!==false&&terminal.closed!==true)return;
    await this.ctx.db.transaction(async db=>{
      await this.owned(db);await this.epoch(db);
      await db.query("UPDATE worker_operations SET volatile=false WHERE intent_id=$1 AND terminal_id=$2 AND status='returned'",[this.ctx.intentID,terminal.session_id]);
    });
  }
  async uncertain(id:number,detail?:OperationInterruption){
    this.recoveryBlocked=true;
    // No successor's receipt may be changed by a late executor. This transition only removes certainty.
    await this.ctx.db.query(`UPDATE worker_operations SET status='uncertain',finished_at=now(),result=COALESCE($3::jsonb,result)
      WHERE id=$1 AND execution_id=$2 AND status='running'`,[id,this.executionID,detail?serializeResult({interruption:detail}):null]);
  }
}

export async function readOperations(ctx:ToolRunContext,args:{asset_id?:number;scope?:'current_assets'|'task';intent_id?:number;after?:number;limit?:number;id?:number}={}){
  if(!['worker','planner','mainagent'].includes(ctx.role))throw new Error('当前角色不能读取 Worker 操作记录');
  const intentID=ctx.role==='worker'?ctx.intentID:args.intent_id;
  if(ctx.role==='worker'&&!intentID)throw new Error('Worker 缺少当前意图');
  for(const n of [args.intent_id,args.limit,args.id])if(n!==undefined&&(!Number.isSafeInteger(n)||n<=0))throw new Error('无效操作查询参数');
  if(ctx.role==='worker'&&args.intent_id!==undefined&&args.intent_id!==ctx.intentID)throw new Error('Worker 只能读取自己的操作记录');
  if(intentID){const n=await contextNode(ctx,intentID);if(n.kind!=='intent'||n.taskID!==ctx.taskID)throw new Error('操作记录只属于当前任务的意图');}
  const limit=Math.min(50,Math.max(1,args.limit??10)),after=args.after??0;
  const assetIDs=await resolveAssetFilter(ctx,args,intentID!==undefined||args.id!==undefined);
  if(!Number.isSafeInteger(after)||after<0)throw new Error('无效操作游标');
  const rows=(await ctx.db.query<Row>(`SELECT id,task_id,intent_id,tool_name,status,is_error,replayed,started_at,finished_at,previous_id,
      CASE WHEN status='uncertain' OR $3::bigint IS NOT NULL THEN result END result
    FROM worker_operations WHERE task_id=$1 AND ($2::bigint IS NULL OR intent_id=$2)
      AND ($6::bigint[] IS NULL OR EXISTS(SELECT 1 FROM exploration_context_assets a WHERE a.node_id=worker_operations.intent_id AND a.asset_id=ANY($6)))
      AND ($3::bigint IS NULL OR id=$3) AND id>$4
      AND EXISTS(SELECT 1 FROM exploration_nodes n JOIN tasks t ON t.exploration_id=n.exploration_id
        WHERE n.id=worker_operations.intent_id AND t.id=$1 AND t.deleted_at IS NULL AND exploration_node_readable(n.exploration_id,n.id))
      ORDER BY id LIMIT $5`,
    [ctx.taskID,intentID??null,args.id??null,after,limit+1,assetIDs??null])).rows;
  const items=await Promise.all(rows.slice(0,limit).map(async r=>{
    const {result,task_id,...rest}=r;
    const diagnostic=r.status==='uncertain'?await operationInterruption(ctx.db,r):undefined;
    return {...rest,...(args.id?{result:deserializeResult(result)}:{}),
      ...(diagnostic?{interruption:{...diagnostic,description:interruptionText(Number(r.id),diagnostic,undefined,r.started_at,r.finished_at)}}:{}),
      ref:`operation:${r.id}`,id:Number(r.id),intent_id:Number(r.intent_id)};
  }));
  return {items,next_cursor:rows.length>limit?items.at(-1)!.id:null,
    note:'工具返回与事实发布是不同状态。uncertain 不会结束当前会话，可继续读取已有记录。外部结果核对前不得重放或推断成功。'};
}
