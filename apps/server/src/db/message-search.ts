import {independentConversationSQL} from './independent-conversations.js';
import {createHash} from 'node:crypto';
import type {Database} from './index.js';
import {conversationReadable} from '../http/activity-stream.js';

const fail=(message:string,statusCode=400)=>Object.assign(new Error(message),{statusCode});
export type MessageSearchScope={scope?:'independent';conversation?:number;task?:number;session?:string};
type CursorRow={id:number;source:'task'|'conversation';cursor_time:string};
type SearchRow=CursorRow&{created_at:string;task_id:number|null;conversation_id:number|null;title:string;session:string|null;kind:string;worker:string;field:'summary'|'detail';snippet:string;match_offset:number};
const positive=(v:unknown)=>typeof v==='string'&&/^[1-9]\d*$/.test(v)&&Number.isSafeInteger(Number(v));
export function messageSearchScope(q:Record<string,unknown>):MessageSearchScope{
 if(q.scope!==undefined){
  if(q.scope!=='independent'||q.conversation!==undefined||q.task!==undefined||q.session!==undefined)throw fail('无效独立会话范围');
  return {scope:'independent'};
 }
 if(q.conversation!==undefined){
  if(!positive(q.conversation)||q.task!==undefined||q.session!==undefined)throw fail('无效会话范围');
  return {conversation:Number(q.conversation)};
 }
 if(q.task!==undefined){
  if(!positive(q.task)||typeof q.session!=='string'||!/^(main:(0|[1-9]\d*)|plan|intent:[1-9]\d*)$/.test(q.session)||!Number.isSafeInteger(Number(q.session.split(':')[1]??0)))throw fail('无效任务会话范围');
  return {task:Number(q.task),session:q.session};
 }
 if(q.session!==undefined)throw fail('会话范围缺少任务编号');
 return {};
}
export async function assertSearchScope(db:Database,scope:MessageSearchScope){
 if(scope.conversation&&!await conversationReadable(db,scope.conversation))throw fail('会话不存在或不可读取',404);
 if(scope.task){
  const t=(await db.query("SELECT exploration_id FROM tasks WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL",[scope.task])).rows[0];if(!t)throw fail('任务不存在或不可读取',404);
  if(scope.session?.startsWith('intent:')&&!(await db.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND exploration_id=$2 AND kind='intent' AND exploration_node_readable(exploration_id,id)",[Number(scope.session.slice(7)),t.exploration_id])).rowCount)throw fail('Worker 不存在或不可读取',404);
 }
}
export async function searchMessages(db:Database,query:Record<string,unknown>){
 const scope=messageSearchScope(query);
 const independent=scope.scope==='independent';
 if(typeof query.q!=='string'||!query.q.trim()||Array.from(query.q.trim()).length>200||query.q.includes('\0'))throw fail('请输入 1–200 字的搜索关键词');
 const needle=query.q.trim(),limit=query.limit===undefined?20:Number(query.limit);
 if(!Number.isSafeInteger(limit)||limit<1||limit>50)throw fail('limit 必须为 1–50');
 const fingerprint=createHash('sha256').update(JSON.stringify([scope,needle])).digest('hex');
 type Cursor={f:string;taskMax:string;conversationMax:string;time:string;source:string;id:string};
 let cursor:Cursor|undefined;
 if(query.cursor!==undefined){
  try{
   if(typeof query.cursor!=='string'||query.cursor.length>1500)throw Error();
   cursor=JSON.parse(Buffer.from(query.cursor,'base64url').toString());
   if(!cursor||cursor.f!==fingerprint||!/^(0|[1-9]\d{0,15})$/.test(cursor.taskMax)||!Number.isSafeInteger(Number(cursor.taskMax))||!/^(0|[1-9]\d{0,15})$/.test(cursor.conversationMax)||!Number.isSafeInteger(Number(cursor.conversationMax))||!positive(cursor.id)||!['task','conversation'].includes(cursor.source)||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.time)||!Number.isFinite(Date.parse(cursor.time))||new Date(cursor.time).toISOString().slice(0,19)!==cursor.time.slice(0,19))throw Error();
  }catch{throw fail('搜索游标无效，请重新搜索');}
 }
 await assertSearchScope(db,scope);
 return db.transaction(async tx=>{
  await tx.query("SET LOCAL statement_timeout='5s'");
  const max=cursor??(await tx.query(`SELECT ${independent?"'0'":"COALESCE((SELECT max(id)::text FROM activity),'0')"} AS "taskMax",COALESCE((SELECT max(id)::text FROM conversation_activities),'0') AS "conversationMax"`)).rows[0]!;
  const args:unknown[]=[`%${needle.replace(/[\\%_]/g,'\\$&')}%`,needle,max.taskMax,max.conversationMax];
  const bind=(v:unknown)=>{args.push(v);return '$'+args.length;};
  // Bound each request's expensive body reads. A cursor can continue even when
  // this scan window contains no matches; no historical range is silently skipped.
  const scanLimit=512,branches:string[]=[];
  for(const source of ['task','conversation'] as const){
   if(source==='task'&&(scope.conversation||independent)||source==='conversation'&&scope.task)continue;
   const task=source==='task';
   let where=task?`t.deleted_at IS NULL AND t.archived_at IS NULL AND a.id<=$3::bigint
      AND (a.worker IN ('main','mainagent','planner','goals') OR EXISTS(SELECT 1 FROM exploration_nodes n WHERE n.exploration_id=a.exploration_id AND n.id=a.node_id AND n.kind='intent'))
      AND (a.kind<>'round' OR a.worker='planner')`
    :`a.id<=$4::bigint AND (c.task_id IS NULL OR (t.id IS NOT NULL AND t.deleted_at IS NULL AND t.archived_at IS NULL))
      AND NOT EXISTS(SELECT 1 FROM finding_retests r WHERE r.conversation_id=c.id AND NOT finding_readable(r.finding_id))`;
   if(independent)where='a.id<=$4::bigint AND '+independentConversationSQL;
   if(scope.conversation)where+=` AND c.id=${bind(scope.conversation)}`;
   if(scope.task){
    where+=` AND t.id=${bind(scope.task)}`;
    if(scope.session!.startsWith('main:'))where+=` AND a.worker IN ('main','mainagent') AND COALESCE(a.main_seg,0)=${bind(Number(scope.session!.slice(5)))}`;
    else if(scope.session==='plan')where+=` AND a.worker IN ('planner','goals')`;
    else where+=` AND a.node_id=${bind(Number(scope.session!.slice(7)))}`;
   }
   where+=` AND a.kind<>'usage' AND COALESCE(a.metadata->>'raw_source_only','false')<>'true'`;
   if(cursor)where+=` AND (a.created_at,'${source}'::text,a.id)<(${bind(cursor.time)}::timestamptz,${bind(cursor.source)}::text,${bind(cursor.id)}::bigint)`;
   branches.push(`(SELECT '${source}'::text source,a.id,a.created_at,
    to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') cursor_time,
    ${task?'t.id':'c.task_id'} task_id,${task?'NULL::bigint':'c.id'} conversation_id,
    ${task?'a.exploration_id':'NULL::bigint'} exploration_id,${task?'a.node_id':'NULL::bigint'} node_id,a.metadata,
    left(${task?"COALESCE(NULLIF(t.name,''),t.description)":"c.title"},240) title,
    ${task?"CASE WHEN a.worker IN ('main','mainagent') THEN 'main:'||COALESCE(a.main_seg,0)::text WHEN a.worker IN ('planner','goals') THEN 'plan' ELSE 'intent:'||a.node_id::text END":"NULL::text"} session,
    a.kind,left(a.worker,128) worker,a.summary,a.detail
    FROM ${task?'activity a JOIN tasks t ON t.exploration_id=a.exploration_id':'conversation_activities a JOIN conversations c ON c.id=a.conversation_id'+(independent?'':' LEFT JOIN tasks t ON t.id=c.task_id')}
    WHERE ${where} ORDER BY a.created_at DESC,a.id DESC LIMIT ${scanLimit+1})`);
  }
  const field="CASE WHEN detail ILIKE $1 THEN 'detail' ELSE 'summary' END";
  const body="CASE WHEN detail ILIKE $1 THEN detail ELSE summary END";
  const result=(await tx.query<{hits:SearchRow[];boundary:CursorRow|null;more:boolean}>(`WITH bounds AS (SELECT $3::bigint task_max,$4::bigint conversation_max),
   candidates AS MATERIALIZED (SELECT * FROM (${branches.join(' UNION ALL ')}) sources ORDER BY created_at DESC,source DESC,id DESC LIMIT ${scanLimit+1}),
   scanned AS MATERIALIZED (SELECT * FROM candidates ORDER BY created_at DESC,source DESC,id DESC LIMIT ${scanLimit}),
   hits AS (SELECT source,id,created_at,cursor_time,task_id,conversation_id,title,session,kind,worker,${field} field,
      greatest(0,strpos(lower(${body}),lower($2))-81) match_offset,
      substring(${body} FROM greatest(1,strpos(lower(${body}),lower($2))-80) FOR 320) snippet
    FROM scanned WHERE (summary ILIKE $1 OR detail ILIKE $1)
      ${independent?'':"AND (source='conversation' OR exploration_activity_readable(exploration_id,node_id,metadata))"}
    ORDER BY created_at DESC,source DESC,id DESC LIMIT ${limit+1})
   SELECT COALESCE((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.created_at DESC,h.source DESC,h.id DESC) FROM hits h),'[]'::jsonb) hits,
    (SELECT to_jsonb(b) FROM (SELECT id,source,cursor_time FROM scanned ORDER BY created_at,source,id LIMIT 1) b) boundary,
    (SELECT count(*)>${scanLimit} FROM candidates) more`,args)).rows[0]!;
  const rows=result.hits;
  const items=rows.slice(0,limit).map(r=>({key:`${r.source}:${r.id}`,source:r.source,id:Number(r.id),task_id:r.task_id==null?null:Number(r.task_id),conversation_id:r.conversation_id==null?null:Number(r.conversation_id),title:r.title,session:r.session,kind:r.kind,worker:r.worker,created_at:r.created_at,snippet:r.snippet,field:r.field,match_offset:Number(r.match_offset)}));
  const last=rows.length>limit?rows[limit-1]:result.more?result.boundary as {cursor_time:string;source:string;id:string}|null:undefined;
  return {items,next_cursor:last?Buffer.from(JSON.stringify({f:fingerprint,taskMax:max.taskMax,conversationMax:max.conversationMax,time:last.cursor_time,source:last.source,id:String(last.id)})).toString('base64url'):''};
 });
}
