import type {FastifyInstance} from 'fastify';
import type {Database} from '../../db/index.js';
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
 const {type,status,limit,before}=query;
 const snapshot=query.snapshot||Number((await db.query('SELECT COALESCE(max(id),0) id FROM conversation_activities WHERE conversation_id=$1',[id])).rows[0]!.id);
 // The same identity as the usage projection keeps native replay duplicates together,
 // but separates reused provider call IDs across turns and runtimes.
 const result=await db.query(`WITH events AS (
  SELECT a.*,tool_call_rollup_identity('conversation',conversation_id,worker,NULL,NULL,metadata->>'turn_id',tool_use_id,metadata,id) identity
  FROM conversation_activities a WHERE conversation_id=$1 AND id<=$2 AND kind IN ('tool_use','tool_result')
 ), calls AS (
  SELECT min(id) id,COALESCE(tool,'') name,min(id) FILTER(WHERE kind='tool_use') use_id,
   max(id) FILTER(WHERE kind='tool_result') result_id,min(created_at) created_at,
   bool_or(is_error AND kind='tool_result') failed,
   bool_or($3='' OR strpos(lower(COALESCE(tool,'')||E'\\n'||COALESCE(detail,'')||E'\\n'||COALESCE(summary,'')),lower($3))>0) matches,
   bool_or(EXISTS(SELECT 1 FROM conversation_runs r WHERE r.conversation_id=$1 AND r.status='running'
    AND COALESCE(NULLIF(r.turn_id,''),'conversation:'||r.id::text)=events.metadata->>'turn_id')) active
  FROM events GROUP BY tool,identity
 ), classified AS (
  SELECT c.*,CASE WHEN c.failed THEN 'failed' WHEN result_id IS NOT NULL AND use_id IS NOT NULL THEN 'success'
    WHEN use_id IS NOT NULL AND active THEN 'running' ELSE 'missing' END status,
   CASE WHEN t.system OR c.name IN ('bash','read','write','edit','grep','find','ls') THEN 'builtin'
    WHEN t.kind='mcp' OR starts_with(c.name,'mcp__') THEN 'mcp' WHEN t.system=false THEN 'custom' ELSE 'unknown' END type
  FROM calls c LEFT JOIN tools t ON t.key=c.name
 ) SELECT c.id,c.name,c.use_id,c.result_id,c.created_at,c.status,c.type,
   left(COALESCE(u.tool_use_id,r.tool_use_id,''),256) tool_use_id,
   left(COALESCE(u.detail,u.summary,r.detail,r.summary,''),300) preview
 FROM classified c LEFT JOIN conversation_activities u ON u.id=c.use_id
 LEFT JOIN conversation_activities r ON r.id=c.result_id
 WHERE c.matches AND ($4='' OR c.type=$4) AND ($5='' OR c.status=$5) AND ($6::bigint=0 OR c.id<$6)
 ORDER BY c.id DESC LIMIT $7`,[id,snapshot,query.query,type,status,before,limit+1]);
 const items=result.rows.slice(0,limit).map(row=>({...row,id:Number(row.id),use_id:row.use_id==null?null:Number(row.use_id),result_id:row.result_id==null?null:Number(row.result_id)}));
 const has_more=result.rows.length>limit;
 return {items,has_more,next_cursor:has_more?`${snapshot}:${items.at(-1)!.id}`:'',snapshot_cursor:snapshot,read_only:true};
}

export function registerConversationToolCallRoutes(app:FastifyInstance){
 app.get('/api/conversations/:id/tool-calls',async req=>{
  const id=Number((req.params as {id:string}).id);
  if(!Number.isSafeInteger(id)||id<1)throw invalid();
  if(!await conversationReadable(app.db,id))throw Object.assign(new Error('会话不存在或不可访问'),{statusCode:404});
  return conversationToolCalls(app.db,id,toolCallQuery(req.query as Record<string,unknown>));
 });
}
