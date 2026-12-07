import type {FastifyInstance} from 'fastify';
import type {Database} from '../../db/index.js';
import {readToolCallPage} from '../../db/tool-call-page.js';
import {conversationReadable} from '../activity-stream.js';

const invalid=()=>Object.assign(new Error('工具调用查询参数无效'),{statusCode:400});
export function toolCallQuery(q:Record<string,unknown>){
 if(['q','type','status','cursor'].some(key=>q[key]!==undefined&&typeof q[key]!=='string'))throw invalid();
 const query=typeof q.q==='string'?q.q.trim():'';
 const type=typeof q.type==='string'?q.type:'';
 const status=typeof q.status==='string'?q.status:'';
 const limit=Number(q.limit??25);
 const cursor=String(q.cursor??'');
 if(query.length>200||!['','builtin','custom','mcp','unknown'].includes(type)||
  !['','success','failed','running','missing'].includes(status)||!Number.isSafeInteger(limit)||limit<1||limit>100||
  cursor&&!/^\d+:\d+$/.test(cursor))throw invalid();
 const [snapshot=0,before=0]=cursor?cursor.split(':').map(Number):[];
 if(!Number.isSafeInteger(snapshot)||!Number.isSafeInteger(before)||snapshot<0||before<0||before>snapshot)throw invalid();
 return {query,type,status,limit,snapshot,before};
}

export async function conversationToolCalls(db:Database,id:number,query:ReturnType<typeof toolCallQuery>){
 return readToolCallPage(db,{
  table:'conversation_activities',where:'conversation_id=$1',params:[id],
  identity:"tool_call_rollup_identity('conversation',conversation_id,worker,NULL,NULL,metadata->>'turn_id',tool_use_id,metadata,id)",
  active:"EXISTS(SELECT 1 FROM conversation_runs r WHERE r.conversation_id=a.conversation_id AND r.status='running' AND COALESCE(NULLIF(r.turn_id,''),'conversation:'||r.id::text)=a.metadata->>'turn_id')",
 },query);
}

export function registerConversationToolCallRoutes(app:FastifyInstance){
 app.get('/api/conversations/:id/tool-calls',async req=>{
  const id=Number((req.params as {id:string}).id);
  if(!Number.isSafeInteger(id)||id<1)throw invalid();
  if(!await conversationReadable(app.db,id))throw Object.assign(new Error('会话不存在或不可访问'),{statusCode:404});
  return conversationToolCalls(app.db,id,toolCallQuery(req.query as Record<string,unknown>));
 });
}
