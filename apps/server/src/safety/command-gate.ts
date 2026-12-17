import {taskGateMode,type TaskGateMode} from './task-gate-policy.js';
import {GateBlockedError} from '../tools/errors.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {Database} from '../db/index.js';
import type {ToolGuardContext} from '../pi/runner.js';
import {evaluateGate,isGateTool,validateGateConfig,effectiveGateRules,type GateConfig,type GateInput,type GateMatch} from './command-gate-policy.js';
import {modelReviewer,DEFAULT_REVIEW_CONFIG,effectiveReviewPrompt,type Reviewer,type ReviewResult} from './command-review.js';

export interface GateAttribution {taskID?:number;conversationID?:number;intentID?:number;role:string;runtimeID?:string;onReview?:()=>void;onPending?:(id:string)=>Promise<void>;onAwaitingResult?:(callID:string)=>void;}
const activeGateScope=new AsyncLocalStorage<GateAttribution>();
export function withGateScope<T>(scope:GateAttribution,execute:()=>T):T{return activeGateScope.run(scope,execute);}
export {GateBlockedError};
export async function readGateConfig(db:Database):Promise<{revision:number;config:GateConfig}> {
 const row=(await db.query<{revision:number;config:unknown}>('SELECT revision,config FROM command_gate_config WHERE singleton=true')).rows[0];
 if(!row)throw new Error('门禁配置不存在');
 return {revision:row.revision,config:validateGateConfig(row.config)};
}
const blocked=(reason:string)=>({block:true as const,outcome:'gate_blocked' as const,reason:`【Fate 平台管控·非目标防御】${reason}。本次调用未执行；不得改换通道或编码绕过。其他合规操作可继续。`});
async function saveEvent(db:Database,scope:GateAttribution,input:ToolGuardContext,revision:number,match:GateMatch|undefined,result:ReviewResult|undefined,config:GateConfig,mode:TaskGateMode|null){
 const verdict=result?.verdict;
 const decision=mode==='block'&&verdict?.decision==='ask'?'deny':mode==='ask'&&!match?.technical&&(!!match||verdict?.decision==='deny')?'ask':verdict?.decision??'deny',status=decision==='ask'?'pending':decision==='allow'?'allowed':'denied';
 const reason=match?.reason??[verdict?.operation,verdict?.consequence,verdict?.basis].filter(Boolean).join('；');
 const audit=result?{...result,policy:effectiveReviewPrompt(config.review??DEFAULT_REVIEW_CONFIG),policy_sha256:createHash('sha256').update(effectiveReviewPrompt(config.review??DEFAULT_REVIEW_CONFIG)).digest('hex')}:{rule:effectiveGateRules(config).find(r=>r.id===match?.id)??match};
 const row=await db.query(`INSERT INTO command_gate_events(task_id,conversation_id,intent_id,role,tool_name,tool_call_id,
  rule_id,rule_name,reason,scope,revision,input_sha256,source,decision,status,runtime_id,input,review,profile_id,model,expires_at,execution_status,task_mode)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19,$20,
  CASE WHEN $14='ask' THEN clock_timestamp()+$21*interval '1 second' ELSE NULL END,$22,$23) RETURNING id`,
  [scope.taskID||null,scope.conversationID??null,scope.intentID??null,scope.role,input.toolName,input.toolCallId,
   match?.id??'model-review',match?.name??'模型审查',reason,match?.scope??'arguments',revision,createHash('sha256').update(JSON.stringify(input.args)).digest('hex'),
   result?'model':'rule',decision,status,scope.runtimeID??null,match?.id==='inspection-limit'?null:JSON.stringify(input.args),JSON.stringify(audit),result?.profileID??null,result?.model??null,
   config.review?.askTimeoutSeconds??300,decision==='allow'?(scope.runtimeID?'awaiting_result':'unknown'):'not_executed',mode]);
 return {id:String(row.rows[0]!.id),reason,decision};
}
export async function expireGateApprovals(db:Database){
 await db.query(`UPDATE command_gate_events e SET status=CASE WHEN expires_at<=clock_timestamp() THEN 'timeout' ELSE 'cancelled' END,decided_at=now()
  WHERE status='pending' AND (expires_at<=clock_timestamp() OR (runtime_id IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM runtime_role_configs r WHERE r.id::text=e.runtime_id AND r.finished_at IS NULL AND r.expires_at>clock_timestamp())))`);
}
export async function decideGateApproval(db:Database,id:string,allow:boolean){
 await expireGateApprovals(db);
 const result=await db.query(`UPDATE command_gate_events SET status=$2,decided_at=clock_timestamp(),execution_status=$3
  WHERE id=$1 AND status='pending' AND expires_at>clock_timestamp() RETURNING id`,[id,allow?'allowed':'denied',allow?'awaiting_result':'not_executed']);
 return !!result.rowCount;
}
async function awaitApproval(db:Database,id:string,signal?:AbortSignal){
 try{
  for(;;){
   signal?.throwIfAborted();await expireGateApprovals(db);
   const row=(await db.query('SELECT status FROM command_gate_events WHERE id=$1',[id])).rows[0];
   if(!row||row.status!=='pending')return row?.status==='allowed';
   await delay(500,undefined,{signal});
  }
 }catch{
  await db.query("UPDATE command_gate_events SET status='cancelled',decided_at=now() WHERE id=$1 AND status='pending'",[id]).catch(()=>{});
  return false;
 }
}
/** Read fresh policy on every call. Review is isolated from the agent transcript. */
export async function checkCommandGate(db:Database,scope:GateAttribution,input:ToolGuardContext & GateInput,reviewer?:Reviewer) {
 if(!isGateTool(input))return;
 let mode:TaskGateMode|null;
 try{mode=await taskGateMode(db,scope.taskID);}catch{return blocked('任务审计策略读取失败');}
 if(mode==='off')return;
 let state:{revision:number;config:GateConfig};
 try{state=await readGateConfig(db);}catch{return blocked('门禁配置读取或校验失败，请检查门禁服务');}
 const {revision}=state;
 const config=mode?{...state.config,enabled:true}:state.config;
 if(!config.enabled)return;
 const originalArgs=input.args;
 const originalDigest=createHash('sha256').update(JSON.stringify(originalArgs)).digest('hex');
 input={...input,args:structuredClone(originalArgs)};
 let match:GateMatch|undefined,result:ReviewResult|undefined;
 try{
  input.signal?.throwIfAborted();
  match=evaluateGate(config,input);
  const review=config.review??DEFAULT_REVIEW_CONFIG;
  if(!match&&review.enabled){
   scope.onReview?.();
   // The deadline includes model initialization, storage metering and response parsing.
   const signal=input.signal?AbortSignal.any([input.signal,AbortSignal.timeout(review.timeoutSeconds*1000)]):AbortSignal.timeout(review.timeoutSeconds*1000);
   try{
    result=await new Promise<ReviewResult>((resolve,reject)=>{
     const abort=()=>reject(new Error('审查取消或超时'));
     signal.addEventListener('abort',abort,{once:true});
     void (reviewer??modelReviewer(db,scope))(review,input,signal).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
    });
   }catch(error){
    const failure=error as {reviewProfileID?:number;reviewModel?:string};
    result={fallback:true,profileID:failure?.reviewProfileID??(review.profileID||undefined),model:failure?.reviewModel,failure:signal.aborted?'审查取消或超时':'模型请求或裁决解析失败',verdict:{decision:review.failAction,operation:'当前工具调用',consequence:'模型审查未能完成，未确认操作安全',basis:'模型出错、超时或裁决格式无效，按失败策略处理'}};
   }
  }
  if(!match&&!result)return;
  input.signal?.throwIfAborted();
  const event=await saveEvent(db,scope,input,revision,match,result,config,mode);
  if(event.decision==='deny')return blocked(`门禁已拦截：${event.reason}`);
  if(event.decision==='ask'){
   scope.onReview?.();
   await scope.onPending?.(event.id);
   if(!await awaitApproval(db,event.id,input.signal))return blocked(`审批 #${event.id} 未通过、超时或已取消`);
  }
  scope.onAwaitingResult?.(input.toolCallId);
  // Approval covers only these immutable arguments and this policy revision.
  const latest=await readGateConfig(db);
  if(await taskGateMode(db,scope.taskID)!==mode)return blocked('任务审计策略已变化，请重新提交');
  if(latest.revision!==revision)return blocked('审查期间配置已变更，请重新提交');
  input.signal?.throwIfAborted();
  if(createHash('sha256').update(JSON.stringify(originalArgs)).digest('hex')!==originalDigest)return blocked('审查期间工具参数发生变化，请重新提交');
 }catch{return blocked('门禁审查或审计保存失败，请检查服务');}
}
export async function completeGateCalls(db:Database,scope:GateAttribution,toolCallId:string,isError:boolean){
 if(!scope.runtimeID)return;
 await db.query(`UPDATE command_gate_events SET execution_status=$3,completed_at=now()
  WHERE runtime_id=$1 AND tool_call_id=$2 AND execution_status='awaiting_result'`,[scope.runtimeID,toolCallId,isError?'failed':'succeeded']);
}
export async function finishGateRuntime(db:Database,runtimeID:string){
 await db.query(`UPDATE command_gate_events SET status=CASE WHEN status='pending' THEN 'cancelled' ELSE status END,
  execution_status=CASE WHEN execution_status='awaiting_result' THEN 'unknown' ELSE execution_status END,
  completed_at=now() WHERE runtime_id=$1 AND (status='pending' OR execution_status='awaiting_result')`,[runtimeID]);
}
export async function assertCommandGate(db:Database,scope:GateAttribution,input:ToolGuardContext){
 const decision=await checkCommandGate(db,{...scope,...activeGateScope.getStore()},{...input,executionTool:true});
 if(decision?.block)throw new GateBlockedError(decision.reason);
}
