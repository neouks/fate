import {validateRetryRule,rejectRetiredRetry} from '../../pi/profile-policy.js';
import {aggregateRecordedRequestUsage} from '../../db/usage-ledger.js';
import type {FastifyInstance} from 'fastify';

type RetryRule={attempts:number;interval_ms:number};
type RetryPolicy={connect:RetryRule;empty:RetryRule;stream:RetryRule;breaker:RetryRule;intent:RetryRule};
const rule=():RetryRule=>({attempts:0,interval_ms:0});
const emptyPolicy=():RetryPolicy=>({connect:rule(),empty:rule(),stream:rule(),breaker:rule(),intent:rule()});
function normalizeRule(value:unknown){
 const raw=(value&&typeof value==='object'?value:{}) as Record<string,unknown>;
 const attempts=Number(raw.attempts),interval=Number(raw.interval_ms);
 return {attempts:Number.isFinite(attempts)?Math.max(-1,Math.min(20,Math.trunc(attempts))):0,
   interval_ms:Number.isFinite(interval)?Math.max(0,Math.min(3_600_000,Math.trunc(interval))):0};
}
function normalizePolicy(value:unknown):RetryPolicy{
 const raw=(value&&typeof value==='object'?value:{}) as Record<string,unknown>;
 return {connect:normalizeRule(raw.connect),empty:normalizeRule(raw.empty),stream:normalizeRule(raw.stream),breaker:normalizeRule(raw.breaker),intent:normalizeRule(raw.intent)};
}
function record(row:Record<string,unknown>){
 const usage=(row.usage&&typeof row.usage==='object'?row.usage:{}) as Record<string,unknown>;
 return {id:Number(row.id),request_id:String(row.request_id??''),ts:row.created_at,model:String(row.model??''),profile_name:String(row.profile_name??''),
  purpose:String(row.purpose??'conversation'),session_id:String(row.conversation_id??row.runtime_id??''),task_id:row.task_id==null?'':String(row.task_id),worker:String(row.role??''),
  intent_id:row.intent_id==null?null:Number(row.intent_id),recorded:row.recorded===true,
  reasoning_output_tokens:typeof usage.reasoningOutput==='number'?usage.reasoningOutput:null,
  cost_estimate:usage._cost_estimate??null,
  latency_ms:Math.max(0,Number(row.latency_ms)||0),version:'usage-v2',input_semantics:'inclusive_cache',usage_complete:['complete','not_sent'].includes(String(row.quality)),quality:row.quality,
  cache_read_known:usage._cache_read_known===true||(!Object.hasOwn(usage,'_cache_read_known')&&typeof usage.cacheRead==='number'&&row.quality==='complete'),
  uncached_input_tokens:Number(usage.input??usage.inputTokens??0),input_tokens:Number(usage.inputTotal??(Number(usage.input??0)+Number(usage.cacheRead??0)+Number(usage.cacheWrite??0))),
  output_tokens:Number(usage.output??usage.outputTokens??0),cache_read:Number(usage.cacheRead??usage.cache_read??0),
  cache_write:Number(usage.cacheWrite??usage.cache_write??0),status:String(row.status??''),error:String(row.error??'')};
}
const RECORD_FIELDS=`a.id,a.request_id,a.purpose,a.created_at,a.task_id,a.conversation_id,a.runtime_id,a.role,a.model,a.status,a.error,a.usage,
  l.profile_name,l.quality,l.intent_id,r.audit_id IS NOT NULL AS recorded,
  EXTRACT(EPOCH FROM (COALESCE(a.finished_at,now())-a.created_at))*1000 AS latency_ms`;
const RECORD_FROM=`FROM llm_request_attempts a LEFT JOIN llm_recordings r ON r.audit_id=a.id`;
const RECORD_USAGE=`LEFT JOIN llm_usage_ledger l ON l.audit_id=a.id`;

export function registerLLMManagementRoutes(app:FastifyInstance){
 const db=app.db;
 const poolStatus=async()=>{
  const enabled=await db.platform().getBool('llm_pool_enabled',false),bindFallback=await db.platform().getBool('llm_pool_bind_fallback',false);
  const rows=await db.query(`SELECT p.id,p.name,p.model,p.format,p.priority,p.is_default,p.pool_exclude,
    h.fails,h.trips,h.open_until,h.last_error,h.last_at
   FROM llm_profiles p LEFT JOIN llm_profile_health h ON h.profile_id=p.id ORDER BY p.is_default DESC,p.priority DESC,p.id`);
  const now=Date.now();
  return {enabled,bind_fallback:bindFallback,chain:rows.rows.map(r=>{
   const remaining=r.open_until?Math.max(0,Math.ceil((new Date(String(r.open_until)).getTime()-now)/1000)):0;
   const fails=Number(r.fails??0);
   return {profile_id:String(r.id),name:r.name,model:r.model,format:r.format,priority:Number(r.priority),active:r.is_default===true,
    excluded:r.pool_exclude===true,state:remaining?'tripped':fails?'degraded':'ok',fails,trips:Number(r.trips??0),cooldown_secs:remaining,
    ...(r.last_error?{last_error:r.last_error}:{}),...(r.last_at?{last_at:r.last_at}:{})};
  })};
 };
 app.get('/api/llm/records',async (req,reply)=>{
  reply.header('Cache-Control','no-store');
  const q=req.query as Record<string,string|undefined>,page=Math.min(1_000_000,Math.max(0,Math.trunc(Number(q.page)||0))),size=Math.min(200,Math.max(1,Math.trunc(Number(q.size)||50)));
  const where:string[]=[],args:unknown[]=[];
  if(q.task){args.push(q.task);where.push(/^[1-9]\d*$/.test(q.task)&&Number.isSafeInteger(Number(q.task))
    ?`a.task_id=$${args.length}::bigint`:`a.task_id::text=$${args.length}`);}
  for(const [key,sql] of [['model','a.model'],['session','COALESCE(a.conversation_id::text,a.runtime_id)'],['role','a.role'],['status','a.status']] as const){
   if(q[key]){args.push(q[key]);where.push(`${sql}=$${args.length}`);}
  }
  const usageFilter=where.length?` WHERE ${where.join(' AND ')}`:'';
  if(q.recorded==='true')where.push('r.audit_id IS NOT NULL');
  const filter=where.length?` WHERE ${where.join(' AND ')}`:'';
  const [count,rows,usage]=await Promise.all([
   db.query(`SELECT count(*)::bigint AS total ${RECORD_FROM}${filter}`,args),
   db.query(`SELECT ${RECORD_FIELDS} ${RECORD_FROM} ${RECORD_USAGE}${filter} ORDER BY a.id DESC LIMIT $${args.length+1} OFFSET $${args.length+2}`,[...args,size,page*size]),
   q.include_usage==='true'?aggregateRecordedRequestUsage(db,usageFilter,args):undefined,
  ]);
  return {records:rows.rows.map(record),total:Number(count.rows[0]?.total??0),...(usage?{usage}: {})};
 });
 app.get('/api/llm/records/tasks',async(req,reply)=>{
  reply.header('Cache-Control','no-store');
  const recorded=(req.query as {recorded?:string}).recorded==='true';
  return {tasks:(await db.query(`SELECT a.task_id::text AS task_id,count(*)::int AS count
   FROM llm_request_attempts a ${recorded?'JOIN llm_recordings r ON r.audit_id=a.id':''}
   WHERE a.task_id IS NOT NULL GROUP BY a.task_id ORDER BY max(a.id) DESC`)).rows};
 });
 app.delete('/api/llm/records',async(req,reply)=>{
  const task=String((req.query as {task?:string}).task??'').trim();
  if(!/^[1-9]\d*$/.test(task)||!Number.isSafeInteger(Number(task)))return reply.code(400).send({error:'task must be a positive numeric task id'});
  return {deleted:(await db.query('DELETE FROM llm_recordings r USING llm_request_attempts a WHERE a.id=r.audit_id AND a.task_id=$1',[task])).rowCount??0,metering_retained:true};
 });
 app.delete('/api/llm/records/:id',async(req,reply)=>{
  const id=Number((req.params as {id:string}).id);
  if(!Number.isSafeInteger(id)||id<1)return reply.code(400).send({error:'invalid id'});
  return {deleted:(await db.query('DELETE FROM llm_recordings WHERE audit_id=$1',[id])).rowCount??0,metering_retained:true};
 });
 app.get('/api/llm/records/:id',async(req,reply)=>{
  const id=Number((req.params as {id:string}).id);
  if(!Number.isSafeInteger(id)||id<1)return reply.code(400).send({error:'invalid id'});
  reply.header('Cache-Control','no-store');
  const row=(await db.query(`SELECT ${RECORD_FIELDS},r.request_body,r.response_body,r.raw_request,r.raw_response,
    r.http_status,r.response_content_type,r.truncated ${RECORD_FROM} ${RECORD_USAGE} WHERE a.id=$1`,[id])).rows[0];
  if(!row)return reply.code(404).send({error:'not found'});
  const item=record(row);
  return {...item,request_body:row.request_body??'',
    response_body:row.response_body??JSON.stringify({status:item.status,error:item.error,usage:row.usage??{}}),
    raw_request:row.raw_request??'',raw_response:row.raw_response??'',http_status:row.http_status??null,
    response_content_type:row.response_content_type??'',truncated:row.truncated??[],
    wire_diagnostics:(row.usage as {_wire?:unknown}|undefined)?._wire??null,
    response_shape:(row.usage as {_response_shape?:unknown}|undefined)?._response_shape??null};
 });
 app.get('/api/llm/pool',async()=>poolStatus());
 app.post('/api/llm/pool/reset',async req=>{
  const id=Number((req.body as {id?:unknown}|null)?.id??0);
  if(!Number.isSafeInteger(id)||id<0)throw Object.assign(new Error('id must be a non-negative integer'),{statusCode:400});
  if(id)await db.query('DELETE FROM llm_profile_health WHERE profile_id=$1',[id]);
  else await db.query('DELETE FROM llm_profile_health');
  return poolStatus();
 });
 app.get('/api/llm/retry-policy',async()=>{
  const raw=await db.platform().getSetting('llm_retry_policy');
  try{return {...normalizePolicy(raw?JSON.parse(raw):{}),active_layers:['connect','breaker'],inactive_layers:['empty','stream','intent'],application:'next_session'};}catch{return emptyPolicy();}
 });
 app.post('/api/llm/retry-policy',async req=>{
  const raw=await db.platform().getSetting('llm_retry_policy');
  let old:Record<string,unknown>={};try{old=raw?JSON.parse(raw):{}}catch{}
  const body=(req.body??{}) as Record<string,unknown>;
  for(const key of ['empty','stream','intent'])rejectRetiredRetry(body[key],old[key],key);
  validateRetryRule(body.connect);validateRetryRule(body.breaker);
  const policy=normalizePolicy({...old,...(body.connect!==undefined?{connect:body.connect}:{}),...(body.breaker!==undefined?{breaker:body.breaker}:{})});
  await db.platform().setSetting('llm_retry_policy',JSON.stringify(policy));
  return policy;
 });
}
