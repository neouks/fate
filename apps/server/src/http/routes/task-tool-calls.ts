import type {FastifyInstance} from 'fastify';
import type {Database} from '../../db/index.js';
import {readToolCallPage,type ToolCallScope} from '../../db/tool-call-page.js';
import {readActivityContent} from '../../db/activity-content.js';
import {toolCallQuery} from './conversation-tool-calls.js';

const fail=(message:string,statusCode=400)=>Object.assign(new Error(message),{statusCode});
export async function taskToolCallScope(db:Database,taskID:number,session:unknown):Promise<ToolCallScope>{
 if(!Number.isSafeInteger(taskID)||taskID<1||typeof session!=='string'||!/^(plan|main:(0|[1-9]\d*)|intent:[1-9]\d*)$/.test(session))throw fail('任务或会话编号无效');
 const part=session==='plan'?0:Number(session.split(':')[1]);
 if(!Number.isSafeInteger(part))throw fail('会话编号无效');
 const task=(await db.query('SELECT id,exploration_id FROM tasks WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL',[taskID])).rows[0];
 if(!task)throw fail('任务不存在',404);
 let expID=Number(task.exploration_id),sourceTaskID=taskID;
 const params:unknown[]=[expID];
 let where='exploration_id=$1 AND exploration_activity_readable($1,node_id,metadata)';
 if(session.startsWith('intent:')){
  const owner=(await db.query(`SELECT t.id,t.exploration_id FROM exploration_nodes n JOIN tasks t ON t.exploration_id=n.exploration_id
   WHERE n.id=$2 AND n.kind='intent' AND t.deleted_at IS NULL AND
    (t.id=$1 OR t.id IN (SELECT source_task_id FROM task_relations WHERE task_id=$1))
    AND exploration_node_readable(n.exploration_id,n.id)`,[taskID,part])).rows[0];
  if(!owner)throw fail('Worker 不存在或不可访问',404);
  expID=Number(owner.exploration_id);sourceTaskID=Number(owner.id);params[0]=expID;
  params.push(part);where+=' AND node_id=$2';
 }else if(session.startsWith('main:')){
  if(part!==0&&!(await db.query('SELECT 1 FROM main_sessions WHERE exploration_id=$1 AND seq=$2',[expID,part])).rowCount)throw fail('Main Agent 会话不存在',404);
  params.push(part);where+=" AND worker IN ('mainagent','main') AND COALESCE(main_seg,0)=$2";
 }else where+=" AND worker IN ('planner','goals')";
 return {table:'activity',where,params,sourceTaskID,inherited:sourceTaskID!==taskID,
  identity:"tool_call_rollup_identity('task',exploration_id,worker,node_id,main_seg,metadata->>'turn_id',tool_use_id,metadata,id)",
  active:`EXISTS(SELECT 1 FROM runtime_role_configs r JOIN tasks t ON t.id=r.task_id
    WHERE t.exploration_id=a.exploration_id AND r.conversation_id IS NULL AND r.finished_at IS NULL AND r.expires_at>now()
    AND r.id::text=COALESCE(a.metadata#>>'{native_event,runtime_id}',a.metadata->>'runtime_id'))`,
 };
}
export function registerTaskToolCallRoutes(app:FastifyInstance){
 app.get('/api/tasks/:id/tool-calls',async req=>{
  const q=req.query as Record<string,unknown>,id=Number((req.params as {id:string}).id);
  const filters=toolCallQuery(q),scope=await taskToolCallScope(app.db,id,q.session);
  return readToolCallPage(app.db,scope,filters);
 });
 app.get('/api/tasks/:id/tool-calls/:activity',async req=>{
  const p=req.params as {id:string;activity:string},q=req.query as Record<string,unknown>;
  const id=Number(p.activity);if(!Number.isSafeInteger(id)||id<1)throw fail('调用记录编号无效');
  const scope=await taskToolCallScope(app.db,Number(p.id),q.session);
  const params=[...scope.params,id];
  // Detail reads repeat the session and source authorization; a guessed row ID
  // cannot escape the selected Worker/main segment or a revoked source relation.
  return readActivityContent(app.db,'task',`${scope.where} AND id=$${params.length} AND kind IN ('tool_use','tool_result')`,params,{...q,page:'1'});
 });
}
