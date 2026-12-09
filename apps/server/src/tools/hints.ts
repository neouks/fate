import {PRIORITY_HINT_CHANNEL} from '../engine/priority-hint-listener.js';
import {createHash} from 'node:crypto';
import type {ToolRunContext} from './context.js';
import {domainTool} from './define.js';

import {PRIORITY_HINT_KIND} from '../engine/planner-wakeup.js';
import {HINT_DESCRIPTION} from '../agent/priority-hints.js';
interface HintArgs {message:string;intent_ids?:number[];task_id?:number;}

export function hintTool(ctx:ToolRunContext){
 const platform=ctx.role==='auto';
 return domainTool<HintArgs>({name:'add_hint',description:HINT_DESCRIPTION,transactional:false,parameters:{type:'object',additionalProperties:false,
  properties:{message:{type:'string',pattern:'\\S',maxLength:4000},
   intent_ids:{type:'array',minItems:1,maxItems:50,uniqueItems:true,items:{type:'integer',minimum:1}},
   ...(platform?{task_id:{type:'integer',minimum:1}}:{})},required:platform?['task_id','message']:['message']},
  async run(args,c){
   if(!args.message?.trim()||Array.from(args.message).length>4000)throw new Error('提示需要 1–4000 字符');
   const taskID=platform?args.task_id!:c.taskID;
   // Task-bound agents cannot use a supplied task ID to write another task.
   if(c.role!=='auto'&&taskID!==c.taskID)throw new Error('只能给当前绑定任务发送提示');
   const targets=[...new Set(args.intent_ids??[])].sort((a,b)=>a-b);
   const saved=await c.db.transaction(async db=>{
    await c.hooks.assertOwnership?.(db);
    const task=(await db.query('SELECT exploration_id,execution_mode,status,paused,queued FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR SHARE',[taskID])).rows[0];
    if(!task)throw new Error('任务不存在');
    const expID=Number(task.exploration_id);
    // Serialize idempotent retries and node/event creation on the same graph lock.
    await db.query('SELECT pg_advisory_xact_lock($1)',[-expID]);
    const key=c.toolCallID?createHash('sha256').update(JSON.stringify([c.role,c.conversationID??null,c.mainSegment??null,c.intentID??null,c.toolCallID])).digest('hex'):undefined;
    const prior=key?(await db.query("SELECT id,payload FROM exploration_nodes WHERE exploration_id=$1 AND kind='hint' AND payload->>'hint_call_key'=$2",[expID,key])).rows[0]:undefined;
    if(prior){
     const payload=prior.payload as Record<string,unknown>;
     if(payload.text!==args.message||JSON.stringify(payload.intent_ids)!==JSON.stringify(targets))throw new Error('同一工具调用不能改写已保存提示');
     return {nodeID:Number(prior.id),replayed:true,task};
    }
    if(targets.length){
     const rows=(await db.query("SELECT id FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent' AND id=ANY($2::bigint[])",[expID,targets])).rows;
     if(rows.length!==targets.length)throw new Error('intent_ids 必须全部属于当前任务');
    }
    const nodeID=await db.exploration(expID).addNode('hint',{text:args.message,source:c.role,priority:'high',intent_ids:targets,
     ...(key?{hint_call_key:key}:{}),...(c.conversationID?{conversation_id:c.conversationID}:{})},0,'active',c.role,[]);
    await db.query(`WITH saved AS (INSERT INTO blackboard_wakeups(exploration_id,event_key,kind,node_id)
     VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id)
     UPDATE explorations SET published_revision=published_revision+1 WHERE id=$1 AND EXISTS(SELECT 1 FROM saved)`,[expID,`hint:${nodeID}`,PRIORITY_HINT_KIND,nodeID]);
    await db.query('SELECT pg_notify($1,$2)',[PRIORITY_HINT_CHANNEL,String(taskID)]);
    return {nodeID,replayed:false,task};
   });
   // Local acceleration only: committed inbox is authoritative across executors.
   c.hooks.platform?.notify(taskID,undefined,{priority:true});
   const manual=saved.task.execution_mode==='manual';
   const inactive=saved.task.status!=='running'||saved.task.paused||saved.task.queued;
   return {saved:true,node_id:saved.nodeID,replayed:saved.replayed,priority:'high',
    execution_mode:saved.task.execution_mode,planner:manual?'waiting_for_managed':inactive?'waiting_for_task_resume':'notified',workers:targets.length?targets:'task',delivery:'next_model_boundary',
    note:manual?'已保存提示，但当前为手工模式，Planner 不会自动处理；请用户在任务顶部切回托管，或由主 Agent 按用户要求直接下发意图。':inactive?'已保存待交付；任务暂停、排队或已结束，Planner 当前不会处理，切换模式或保存提示不会自动恢复任务。':'已保存待交付；不表示已处理或已下发 Worker。'};
  }},ctx);
}
