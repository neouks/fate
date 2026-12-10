import type {FastifyInstance} from 'fastify';
import {searchMessages} from '../../db/message-search.js';
import {conversationReadable} from '../activity-stream.js';
import {readActivityPage} from '../../db/activity-content.js';
import {activityDTO} from '../../engine/live-stream.js';

export function registerMessageSearchRoutes(app:FastifyInstance){
 app.get('/api/messages/search',async req=>{
  try{return await searchMessages(app.db,req.query as Record<string,unknown>);}
  catch(e){if((e as {code?:string}).code==='57014')throw Object.assign(new Error('搜索范围过大，请缩小关键词或切换到当前会话'),{statusCode:503});throw e;}
 });
 // An isolated history window locates old messages without replacing the live tail.
 app.get('/api/conversations/:id/messages/window',async req=>{
  const id=Number((req.params as {id:string}).id),q=req.query as Record<string,string>;
  if(!Number.isSafeInteger(id)||id<1)throw Object.assign(new Error('会话编号无效'),{statusCode:400});
  if(!await conversationReadable(app.db,id))throw Object.assign(new Error('会话不存在或不可读取'),{statusCode:404});
  const n=(k:string,d=0)=>{const v=q[k]===undefined?d:Number(q[k]);if(!Number.isSafeInteger(v)||v<0)throw Object.assign(new Error('分页位置无效'),{statusCode:400});return v;};
  const around=n('around'),before=n('before'),after=n('after'),limit=n('limit',100);
  if(limit<1||limit>200||[around,before,after].filter(Boolean).length>1)throw Object.assign(new Error('分页参数无效'),{statusCode:400});
  if(around&&!(await app.db.query('SELECT 1 FROM conversation_activities WHERE conversation_id=$1 AND id=$2',[id,around])).rowCount)throw Object.assign(new Error('消息不存在或不属于当前会话'),{statusCode:404});
  const params:unknown[]=[id];let where='conversation_id=$1';
  const position=before||around||after;
  if(position){params.push(position);where+=` AND id ${before?'<':around?'<=':'>'} $2`;}
  const forward=!before&&!around&&after>0;
  const result=await readActivityPage(app.db,'conversation',where,params,forward?'ASC':'DESC',limit);
  const rows=forward?result.rows:result.rows.reverse();
  const first=Number(rows[0]?.id??0),last=Number(rows.at(-1)?.id??0);
  const bounds=(await app.db.query('SELECT EXISTS(SELECT 1 FROM conversation_activities WHERE conversation_id=$1 AND id<$2) older,EXISTS(SELECT 1 FROM conversation_activities WHERE conversation_id=$1 AND id>$3) newer',[id,first,last])).rows[0]!;
  return {items:rows.map(activityDTO),earliest_cursor:first,latest_cursor:last,snapshot_cursor:last,has_more:bounds.older,has_newer:bounds.newer};
 });
}
