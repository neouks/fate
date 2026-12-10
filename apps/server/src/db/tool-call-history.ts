import type {Database} from './index.js';
import {prepareToolCallStats} from './tool-call-stats.js';
import {backfillCustomToolUsage} from './custom-tool-usage.js';
import {readActivityContent} from './activity-content.js';
import {withCallContextNames} from './call-context.js';

const fail=(message:string,statusCode=400)=>Object.assign(new Error(message),{statusCode});
export type HistoryTarget={kind:'builtin'|'custom'|'mcp';key:string|number};
export async function toolHistoryTarget(db:Database,key:string):Promise<HistoryTarget>{
 const row=(await db.query('SELECT key,system,kind,registration_id::text FROM tools WHERE key=$1',[key])).rows[0];
 if(!row)throw fail('工具不存在',404);
 if(row.system||row.kind==='builtin'){await prepareToolCallStats(db);return {kind:'builtin',key};}
 await backfillCustomToolUsage(db);return {kind:'custom',key:String(row.registration_id)};
}
export async function mcpHistoryTarget(db:Database,id:number):Promise<HistoryTarget>{
 if(!Number.isSafeInteger(id)||id<1)throw fail('MCP 编号无效');
 if(!(await db.query('SELECT id FROM mcp_servers WHERE id=$1',[id])).rowCount)throw fail('MCP 不存在',404);
 return {kind:'mcp',key:id};
}
function baseRows(target:HistoryTarget){
 if(target.kind==='builtin')return `SELECT id::text id,call_identity identity,tool name,'activity'::text source,
 NULL::timestamptz ts,NULL::timestamptz finished_at,NULL::text agent,NULL::bigint task_id,NULL::bigint conversation_id,NULL::bigint intent_id,
 CASE WHEN failed_members>0 THEN 'failed' WHEN finished_members>0 THEN 'succeeded' ELSE 'unknown' END outcome
 FROM tool_call_rollup_calls WHERE tool=$1 AND started_members>0`;
 if(target.kind==='custom')return `SELECT identity_hash id,call_identity identity,tool_name name,source,started_at ts,
 NULL::timestamptz finished_at,NULL::text agent,NULL::bigint task_id,NULL::bigint conversation_id,NULL::bigint intent_id,outcome
 FROM custom_tool_usage WHERE registration_id=$1`;
 return `SELECT u.runtime_id||':'||u.call_key id,jsonb_build_array('native',u.runtime_id,u.call_key) identity,operation name,'native'::text source,
 started_at ts,finished_at,agent_key agent,task_id,conversation_id,intent_id,
 CASE WHEN outcome='pending' AND NOT EXISTS(SELECT 1 FROM runtime_role_configs r WHERE r.id=u.runtime_id AND r.finished_at IS NULL AND r.expires_at>clock_timestamp()) THEN 'unknown' ELSE outcome END outcome
 FROM resource_usage u WHERE kind='mcp' AND server_id=$1
 UNION ALL SELECT 'legacy:'||id,NULL::jsonb,tool_name,'legacy',ts,NULL,agent_key,task_id,NULL,intent_id,'unknown' FROM mcp_usage WHERE server_id=$1`;
}
const identity=(scope:'task'|'conversation')=>`tool_call_rollup_identity('${scope}',a.${scope==='task'?'exploration_id':'conversation_id'},a.worker,${scope==='task'?'a.node_id,a.main_seg':'NULL,NULL'},a.metadata->>'turn_id',a.tool_use_id,a.metadata,a.id)`;
// Original content is read only after rechecking source visibility. Retained
// ledger counters do not grant access to deleted tasks or revoked findings.
const taskAccess=`EXISTS(SELECT 1 FROM tasks t WHERE t.exploration_id=a.exploration_id AND t.deleted_at IS NULL AND t.archived_at IS NULL)
 AND exploration_activity_readable(a.exploration_id,a.node_id,a.metadata)`;
const conversationAccess=`EXISTS(SELECT 1 FROM conversations c WHERE c.id=a.conversation_id
 AND (c.task_id IS NULL OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=c.task_id AND t.deleted_at IS NULL AND t.archived_at IS NULL))
 AND NOT EXISTS(SELECT 1 FROM finding_retests r WHERE r.conversation_id=c.id AND NOT finding_readable(r.finding_id)))`;
function events(){
 return `SELECT 'task' scope,a.id,a.kind,a.worker,a.created_at,a.is_error,a.metadata,
 (SELECT min(t.id) FROM tasks t WHERE t.exploration_id=a.exploration_id AND t.deleted_at IS NULL AND t.archived_at IS NULL) task_id,
 NULL::bigint conversation_id,a.node_id intent_id FROM activity a
 WHERE a.kind IN ('tool_use','tool_result') AND (b.source<>'activity' OR a.tool=b.name) AND md5((${identity('task')})::text)=md5(b.identity::text) AND ${identity('task')}=b.identity AND ${taskAccess}
 UNION ALL SELECT 'conversation',a.id,a.kind,a.worker,a.created_at,a.is_error,a.metadata,c.task_id,a.conversation_id,NULL::bigint
 FROM conversation_activities a JOIN conversations c ON c.id=a.conversation_id
 WHERE a.kind IN ('tool_use','tool_result') AND (b.source<>'activity' OR a.tool=b.name) AND md5((${identity('conversation')})::text)=md5(b.identity::text) AND ${identity('conversation')}=b.identity AND ${conversationAccess}`;
}
function historySQL(target:HistoryTarget,one=false){
 return `WITH base AS (${baseRows(target)}),selected AS (SELECT * FROM base ${one?'WHERE id=$2':''}),history AS (
 SELECT b.id,b.name,b.source,COALESCE(b.ts,e.ts) ts,COALESCE(b.agent,e.agent) agent,
 COALESCE(b.task_id,e.task_id) task_id,COALESCE(b.conversation_id,e.conversation_id) conversation_id,COALESCE(b.intent_id,e.intent_id) intent_id,
 CASE WHEN b.outcome='unknown' AND e.active THEN 'pending' ELSE b.outcome END outcome,
 CASE WHEN COALESCE(b.finished_at,e.finished_at,test.finished_at) IS NOT NULL
 THEN greatest(0,extract(epoch FROM (COALESCE(b.finished_at,e.finished_at,test.finished_at)-COALESCE(b.ts,e.ts)))*1000)::bigint END duration_ms,
 e.input_ref,e.output_ref,${target.kind==='custom'?"b.source='test' AND test.identity_hash IS NOT NULL":'false'} test_detail
 FROM selected b LEFT JOIN LATERAL (
 SELECT min(created_at) ts,max(created_at) FILTER(WHERE kind='tool_result') finished_at,
 (array_agg(worker ORDER BY created_at,id) FILTER(WHERE kind='tool_use'))[1] agent,
 min(task_id) task_id,min(conversation_id) conversation_id,min(intent_id) intent_id,
 (array_agg(scope||':'||id::text ORDER BY scope DESC,id) FILTER(WHERE kind='tool_use'))[1] input_ref,
 (array_agg(scope||':'||id::text ORDER BY scope DESC,id DESC) FILTER(WHERE kind='tool_result'))[1] output_ref,
 bool_or(EXISTS(SELECT 1 FROM runtime_role_configs r WHERE r.id=COALESCE(metadata#>>'{native_event,runtime_id}',metadata->>'runtime_id') AND r.finished_at IS NULL AND r.expires_at>clock_timestamp())) active
 FROM (${events()}) ev
 ) e ON true LEFT JOIN custom_tool_test_details test ON ${target.kind==='custom'?"b.source='test' AND test.identity_hash=b.id AND test.call_identity=b.identity":'false'}
 )`;
}
export function historyQuery(q:Record<string,unknown>){
 const page=Number(q.page??1),size=Number(q.size??20),search=q.q??'',status=q.status??'';
 if(!Number.isSafeInteger(page)||page<1||page>1000000||!Number.isSafeInteger(size)||size<1||size>100||typeof search!=='string'||search.length>200||typeof status!=='string'||!['','succeeded','failed','pending','unknown'].includes(status))throw fail('调用历史查询参数无效');
 return {page,size,search:search.trim(),status};
}
export async function readToolHistory(db:Database,target:HistoryTarget,query:ReturnType<typeof historyQuery>){
 const {page,size,search,status}=query;
 const r=await db.query(`${historySQL(target)}, filtered AS (
 SELECT * FROM history WHERE ($2='' OR strpos(lower(COALESCE(name,'')||' '||COALESCE(agent,'')||' '||COALESCE(task_id::text,'')||' '||COALESCE(conversation_id::text,'')),lower($2))>0) AND ($3='' OR outcome=$3)
 ), page AS (SELECT * FROM filtered ORDER BY ts DESC NULLS LAST,id DESC LIMIT $4 OFFSET $5)
 SELECT (SELECT count(*)::int FROM filtered) total,
 COALESCE((SELECT json_agg(page) FROM page),'[]'::json) items`,[target.key,search,status,size,(page-1)*size]);
 const result=r.rows[0]!;
 return {...result,items:await withCallContextNames(db,result.items as {task_id:number|null;conversation_id:number|null}[]),page,size};
}
export async function readToolHistoryContent(db:Database,target:HistoryTarget,call:string,part:string,q:Record<string,unknown>){
 if(!call||call.length>512||!['input','output'].includes(part))throw fail('调用明细参数无效');
 const row=(await db.query(`${historySQL(target,true)} SELECT * FROM history`,[target.key,call])).rows[0];
 if(!row)throw fail('调用记录不存在',404);
 const ref=row[part==='input'?'input_ref':'output_ref'] as string|null;
 if(ref){
  const [scope,rawID]=ref.split(':');const id=Number(rawID);
  // Rerun the source visibility predicate, including between list and detail.
  const access=scope==='task'?taskAccess:conversationAccess;
  return readActivityContent(db,scope as 'task'|'conversation',`id=$1 AND id IN (SELECT a.id FROM ${scope==='task'?'activity':'conversation_activities'} a WHERE a.id=$1 AND ${access})`,[id],{...q,page:'1',field:'detail'});
 }
 if(row.test_detail){
  const {contentQuery}=await import('./activity-content.js');const page=contentQuery({...q,page:'1',field:'detail'})!;
  const field=part==='input'?'arguments':'result';
  const result=await db.query(`SELECT substring(COALESCE(${field},'') FROM $2::int FOR $3::int) detail,
   char_length(COALESCE(${field},'')) total_chars,${field} IS NOT NULL available,xmin::text version FROM custom_tool_test_details WHERE identity_hash=$1`,[call,page.offset+1,page.limit]);
  const body=result.rows[0];if(!body?.available)throw fail('此调用尚无返回结果',404);
  if(page.version!==undefined&&page.version!==body.version)throw fail('原文已变化，请重新读取',409);
  const total=Number(body.total_chars);if(page.offset>total)throw fail('读取位置超出原文范围');
  const next=Math.min(total,page.offset+page.limit);
  return {detail:body.detail,offset:page.offset,next_offset:next,total_chars:total,has_more:next<total,version:body.version,offset_unit:'unicode_codepoints'};
 }
 throw fail('原始参数或结果未记录、已清理，或当前不可访问',404);
}
