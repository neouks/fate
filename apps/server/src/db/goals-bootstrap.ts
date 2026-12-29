import {createHash} from 'node:crypto';
import type {Database} from './index.js';
import type {ToolRunContext} from '../tools/context.js';
import {findSourceQuote} from '../agent/source-quote.js';
export const GOALS_POLICY='goal-field-isolation-v1';
export const COMBINED_GOALS_POLICY='fate-single-session-v1';
export const usesCombinedGoals=(policy:unknown)=>policy===COMBINED_GOALS_POLICY||policy==='series-single-session-v1';
export type GoalsPhase='constraints'|'objectives'|'combined';
export interface GoalsBootstrap {policy:string;pending_errors:Record<string,string>;task_id:number;goal:string;description:string;phase:GoalsPhase|'completed';goal_ids:number[];fallback:boolean}
export const goalHash=(text:string)=>createHash('sha256').update(text).digest('hex');
export async function goalsBootstrap(db:Database,taskID:number):Promise<GoalsBootstrap|undefined>{return (await db.query('SELECT * FROM goals_bootstrap WHERE task_id=$1',[taskID])).rows[0] as GoalsBootstrap|undefined;}

/** Caller holds the execution lease and transaction. Never skip unfinished initialization. */
export async function restoreConfiguredGoal(tx:Database,taskID:number,expID:number):Promise<boolean>{
 const {rows:[task]}=await tx.query<{goal:string}>(`SELECT t.goal FROM tasks t
   WHERE t.id=$1 AND t.exploration_id=$2 AND t.status='running' AND t.execution_mode='managed'
   AND NOT t.paused AND NOT t.queued AND t.deleted_at IS NULL AND t.archived_at IS NULL
   AND (t.deadline_at IS NULL OR t.deadline_at>clock_timestamp())
   AND NOT EXISTS (SELECT 1 FROM goals_bootstrap b WHERE b.task_id=t.id AND b.phase<>'completed')
   FOR UPDATE`,[taskID,expID]);
 if(!task?.goal.trim())return false;
 const graph=tx.exploration(expID);
 if((await graph.listByKind('goal',1)).length)return false;
 const fallbackGoal=await graph.addGoal({text:task.goal.trim()},'system');
 const origin=await graph.originFactID();
 if(origin)await graph.link(origin,'spawns',fallbackGoal);
 return true;
}
/** Lock lifecycle first, then bootstrap, matching task control's ownership order. */
export async function activeBootstrap(ctx:ToolRunContext,db:Database){
 ctx.signal?.throwIfAborted();await ctx.hooks.assertOwnership?.(db);
 const task=(await db.query('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[ctx.taskID])).rows[0];
 if(!task||Number(task.exploration_id)!==ctx.expID||task.deleted_at||task.paused||task.queued||['done','failed','timeout'].includes(String(task.status)))throw new Error('目标初始化已停止或任务归属失效');
 const row=(await db.query('SELECT * FROM goals_bootstrap WHERE task_id=$1 FOR UPDATE',[ctx.taskID])).rows[0] as GoalsBootstrap|undefined;
 if(!row||row.goal!==task.goal||row.description!==task.description)throw new Error('目标初始化输入快照已变化');
 return row;
}
export interface GoalSubmission {text:string;vulnclass?:string;source_quote?:string}
export async function saveBootstrapGoals(ctx:ToolRunContext,goals:GoalSubmission[],fallback=false){
 return ctx.db.transaction(async db=>{
  const row=await activeBootstrap(ctx,db);
  if(row.phase==='completed')return row.goal_ids.map(Number);
  if(!(usesCombinedGoals(row.policy)?ctx.goalsPhase==='combined'&&row.phase==='constraints':ctx.goalsPhase==='objectives'&&row.phase==='objectives'))throw new Error('当前阶段不能写入目标');
  if(usesCombinedGoals(row.policy)&&Object.keys(row.pending_errors??{}).some(k=>k!=='set_goals'))throw new Error('约束或资产保存错误尚未解决，不能提交目标并启动执行');
  if(!goals.length||goals.length>10)throw new Error('目标数量须为 1–10');
  const grounded=goals.map(g=>({submission:g,quote:findSourceQuote(row.goal,g.source_quote?.trim()||row.goal)}));
  for(const {submission,quote} of grounded){if(!submission.text?.trim()||!quote)throw new Error('目标 source_quote 必须引用本次目标栏的连续原文，不能引用描述或背景');}
  const store=db.exploration(ctx.expID),origin=await store.originFactID(),ids:number[]=[];
  // No replacement of manually added or historical goals. This receipt is committed with the nodes.
  for(const {submission:g,quote} of grounded){const id=await store.addGoal({text:g.text.trim(),...(g.vulnclass?{vulnclass:g.vulnclass}:{}),source:{version:row.policy??GOALS_POLICY,field:'goal',quote:quote!.quote,source_hash:goalHash(row.goal),fallback}},'goals');if(origin)await store.link(origin,'spawns',id);ids.push(id);}
  await db.query("UPDATE goals_bootstrap SET phase='completed',goal_ids=$2,fallback=$3,pending_errors='{}'::jsonb,updated_at=now() WHERE task_id=$1",[ctx.taskID,ids,fallback]);
  ctx.signal?.throwIfAborted();
  return ids;
 });
}

/** Durable initialization receipts survive a crash; never perform a business write during replay. */
export async function noteGoalsToolResult(ctx:ToolRunContext,tool:string,error?:string){
 if(ctx.role!=='goals'||ctx.goalsPhase!=='combined')return;
 await ctx.db.transaction(async db=>{
  await activeBootstrap(ctx,db);
  await db.query(`UPDATE goals_bootstrap SET pending_errors=CASE WHEN $3::text IS NULL THEN pending_errors-$2 ELSE pending_errors||jsonb_build_object($2::text,$3::text) END,updated_at=now() WHERE task_id=$1 AND phase<>'completed'`,[ctx.taskID,tool,error?.slice(0,2000)??null]);
 });
}
