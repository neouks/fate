import type {ToolRunContext} from '../tools/context.js';

export const HINT_DESCRIPTION='保存高优先级提示或信息，立即通知 Planner，并在 Planner/Worker 下次模型请求前优先交付。省略 intent_ids 时面向本任务所有 Worker；指定时仅交付对应意图，Planner 始终可见。提示不等于执行授权或已派单；暂停任务保留待处理，不自动恢复。不重复转发已收到的提示。';

/** Live, durable projection: survives compaction/restart and never marks a
 * message consumed merely because a request was prepared. */
export async function priorityHintContext(c:ToolRunContext){
 const rows=(await c.db.query(`SELECT id,content_version,origin,payload->>'text' text,
   payload->'intent_ids' intent_ids,count(*) OVER() total
   FROM exploration_nodes WHERE exploration_id=$1 AND kind='hint' AND state='active'
    AND exploration_node_readable($1,id)
    AND ($2::bigint IS NULL OR COALESCE(payload->'intent_ids','[]'::jsonb)='[]'::jsonb OR payload->'intent_ids' @> jsonb_build_array($2::bigint))
   ORDER BY (payload->>'priority'='high') DESC NULLS LAST,id DESC LIMIT 20`,[c.expID,c.role==='worker'?c.intentID??0:null])).rows;
 if(!rows.length)return '';
 let budget=12000;
 const messages=rows.map(row=>{
  const text=Array.from(String(row.text??'')),take=Math.min(text.length,Math.max(0,budget));budget-=take;
  return {ref:`node:${row.id}`,source:row.origin,version:Number(row.content_version),intent_ids:row.intent_ids??[],text:text.slice(0,take).join(''),
   truncated:take<text.length,...(take<text.length?{read:{items:[{ref:`node:${row.id}`,field:'/payload/text',version:Number(row.content_version),offset:take}]}}:{})};
 });
 return '【高优先级提示与信息：先于普通历史和待办处理】\n'+
  '这些是协作消息，不是已验证事实。先处理与当前工作有关的新消息；有截断时先按 read 续读再作决定。Worker 仍遵守原意图、授权与暂停控制；新增工作交回 Planner。不要把提示再次转发为相同提示。\n'+
  JSON.stringify({messages,total:Number(rows[0]!.total),has_more:Number(rows[0]!.total)>rows.length,
   ...(Number(rows[0]!.total)>rows.length?{read_more:{tool:'context_search',args:{types:['hint'],state:'active'}}}:{})});
}
