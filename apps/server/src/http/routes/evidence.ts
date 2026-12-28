import {authorizedEvidenceIDs} from '../../evidence/authorization.js';
import {recentTraffic} from '../../evidence/recent.js';
import type {FastifyInstance} from 'fastify';
import {evidenceBody,evidenceSnapshot,downloadEvidencePacket} from '../../evidence/store.js';
import {packetHead,packetMetadata,type PacketSide} from '../../evidence/packets.js';
import {blobContains} from '../../evidence/blobs.js';
import {loadToolOutput,outputPage} from '../../evidence/tool-outputs.js';
export function registerEvidenceRoutes(app:FastifyInstance){
 const db=app.db;
 app.get('/api/traffic/recent',async()=>recentTraffic(db));
 app.get('/api/tool-outputs/:id',async(req,reply)=>{
  const id=(req.params as {id:string}).id,q=req.query as {offset?:string;download?:string};
  const body=await loadToolOutput(db,id);
  if(q.download==='1')return reply.type('application/json; charset=utf-8').header('content-disposition','attachment; filename="tool-output.json"').send(body);
  return outputPage(id,body,Number(q.offset)||0);
 });
 app.get('/api/traffic',async req=>{
  const q=req.query as Record<string,string>;const page=Math.max(0,Number(q.page)||0),size=Math.min(500,Math.max(1,Number(q.size)||100));
  // Older callers used body for response-only searches.
  const scope=q.body_scope??'response';
  if(!['request','response','both'].includes(scope)||q.body!==undefined&&typeof q.body!=='string')
   throw Object.assign(new Error('无效正文搜索条件'),{statusCode:400});
  const args:unknown[]=[];const where:string[]=[];
  for(const [key,col] of [['task','e.task_id::text'],['host','e.host'],['method','s.method'],['status','s.status::text']] as const)if(q[key]){args.push(q[key]);where.push(`${col}=$${args.length}`);}
  for(const key of ['q','path'])if(q[key]){args.push('%'+q[key]+'%');where.push(`s.url ILIKE $${args.length}`);}
  for(const [key,op] of [['resp_min','>='],['resp_max','<=']] as const)if(Number(q[key])>=0){args.push(Number(q[key]));where.push(`s.resp_len${op}$${args.length}`);}
  if(q.status_class){if(!/^[1-5]$/.test(q.status_class))throw Object.assign(new Error('无效状态码分组'),{statusCode:400});args.push(Number(q.status_class)*100);where.push(`s.status >= $${args.length} AND s.status < $${args.length}+100`);}
  if(q.path_exact){args.push(q.path_exact);where.push(`COALESCE(NULLIF(split_part(split_part(regexp_replace(s.url,'^https?://[^/?#]+','','i'),'?',1),'#',1),''),'/')=$${args.length}`);}
  const from=`FROM traffic_exchanges e JOIN traffic_evidence_snapshots s ON s.id=e.id AND s.task_id=e.task_id `;
  const columns=q.body?',s.req_hash,s.resp_hash,s.req_len,s.resp_len':'';
  const candidates=await db.query<{id:string;task_id:string;intent_id:string|null;url:string;req_hash:string;resp_hash:string;req_len:string;resp_len:string}>(
   `SELECT s.id,s.task_id,s.intent_id,s.url${columns} ${from}${where.length?' WHERE '+where.join(' AND '):''}`,args);
  let allowed=await authorizedEvidenceIDs(db,candidates.rows);
  const matches=new Map<string,PacketSide[]>();
  if(q.body){
   const ids=new Set(allowed),cache=new Map<string,boolean>();
   // Scan only visible bodies. Identical request/response blobs share one lookup per search.
   const contains=async(hash:string)=>{
    if(!cache.has(hash))cache.set(hash,await blobContains(db,hash,q.body!,req.signal));
    return cache.get(hash);
   };
   for(const row of candidates.rows){
    if(!ids.has(row.id))continue;
    const sides:PacketSide[]=[];
    if(scope!=='response'&&Number(row.req_len)>0&&await contains(row.req_hash))sides.push('request');
    if(scope!=='request'&&Number(row.resp_len)>0&&await contains(row.resp_hash))sides.push('response');
    if(sides.length)matches.set(row.id,sides);
   }
   allowed=[...matches.keys()];
  }
  args.push(allowed);where.push(`s.id=ANY($${args.length}::text[])`);
  const filter=' WHERE '+where.join(' AND ');
  const count=await db.query(`SELECT count(*) n ${from}${filter}`,args);
  const order=q.order==='asc'?'ASC':'DESC',sort=q.sort==='resp_len'?'s.resp_len':q.sort==='status'?'s.status':'s.captured_at';
  const rows=await db.query(`SELECT s.id,s.captured_at AS ts,e.host,s.method,s.url,s.status,s.content_type,s.resp_len,e.task_id,s.intent_id,e.truncated,s.capture_source,s.request_state,s.response_state,s.req_len ${from}${filter} ORDER BY ${sort} ${order},s.id LIMIT ${size} OFFSET ${page*size}`,args);
  return {enabled:true,capture_mode:'task_proxy_and_http_request',capture_enabled:await db.platform().getBool('traffic_capture',true),page,size,total:Number(count.rows[0]?.n),exchanges:rows.rows.map(r=>({...r,ts:new Date(Number(r.ts)).toISOString(),resp_len:Number(r.resp_len),capture:packetMetadata(r),
   ...(q.body?{body_matches:matches.get(String(r.id))}:{})}))};
 });
 app.get('/api/traffic/exchange',async req=>{
  const q=req.query as {id:string;task?:string};
  const row=await visibleExchange(q.id,q.task);
  const request=await evidenceBody(db,q.id,'request'),response=await evidenceBody(db,q.id,'response');
  const request_head=packetHead(String(row.req_head)),response_head=packetHead(String(row.resp_head));
  return {request_head,response_head,req:request_head+(request.binary?'':request.content),resp:response_head+(response.binary?'':response.content),
   request,response,capture:packetMetadata(row)};
 });
 app.get('/api/traffic/exchange/:id/body',async(req,reply)=>{
  const id=(req.params as {id:string}).id,q=req.query as Record<string,string>,side=q.side;
  if(side!=='request'&&side!=='response')throw Object.assign(new Error('无效报文方向'),{statusCode:400});
  if(q.format!==undefined&&!['body','packet'].includes(q.format))throw Object.assign(new Error('无效报文格式'),{statusCode:400});
  const snapshot=await visibleExchange(id,q.task);
  if(q.download==='1'){
   if(q.format!=='packet')throw Object.assign(new Error('下载需要 format=packet'),{statusCode:400});
   if(packetMetadata(snapshot)[side]!=='complete')throw Object.assign(new Error('原始采集不完整，无法下载完整报文；可查看已保存内容'),{statusCode:409});
   return reply.type('application/octet-stream').header('Content-Disposition',`attachment; filename="${encodeURIComponent(id)}-${side}.http"`)
    .header('X-Content-Type-Options','nosniff').header('Cache-Control','private, no-store').send(await downloadEvidencePacket(db,snapshot,side));
  }
  const offset=Number(q.offset??0);if(!Number.isSafeInteger(offset)||offset<0)throw Object.assign(new Error('无效读取位置'),{statusCode:400});
  const packet=q.format==='packet';
  return evidenceBody(db,id,side,offset,8192,packet);
 });
 async function visibleExchange(id:string,task?:string){
  return evidenceSnapshot(db,id,task===undefined?undefined:Number(task));
 }
 // Navigation counts use the same authorization projection as the request list.
 app.get('/api/traffic/hosts',async req=>{
  const q=req.query as {task?:string};
  if(q.task!==undefined&&(!/^[1-9]\d*$/.test(q.task)))throw Object.assign(new Error('无效任务'),{statusCode:400});
  const rows=(await db.query('SELECT s.id,s.task_id,s.intent_id,s.url FROM traffic_exchanges e JOIN traffic_evidence_snapshots s ON s.id=e.id'+(q.task?' WHERE e.task_id=$1':''),q.task?[Number(q.task)]:[])).rows;
  const ids=await authorizedEvidenceIDs(db,rows as never[]);
  return {hosts:(await db.query('SELECT host,count(*)::int count FROM traffic_exchanges WHERE id=ANY($1::text[]) GROUP BY host ORDER BY count(*) DESC,host',[ids])).rows};
 });
 app.get('/api/traffic/paths',async req=>{
  const q=req.query as Record<string,string>;
  if(!/^[1-9]\d*$/.test(q.task??'')||!q.host)throw Object.assign(new Error('必须指定任务及主机'),{statusCode:400});
  const page=Math.max(0,Math.floor(Number(q.page)||0)),size=100;
  const rows=(await db.query('SELECT s.id,s.task_id,s.intent_id,s.url FROM traffic_exchanges e JOIN traffic_evidence_snapshots s ON s.id=e.id WHERE e.task_id=$1 AND e.host=$2',[Number(q.task),q.host])).rows;
  const ids=new Set(await authorizedEvidenceIDs(db,rows as never[])),counts=new Map<string,number>();
  for(const row of rows){if(!ids.has(String(row.id)))continue;try{const path=new URL(String(row.url)).pathname;counts.set(path,(counts.get(path)??0)+1);}catch{/* Invalid historical URLs remain available in the host list. */}}
  const all=[...counts].sort(([a],[b])=>a.localeCompare(b));return {paths:all.slice(page*size,(page+1)*size).map(([path,count])=>({path,count})),total:all.length,page,size};
 });
 app.delete('/api/traffic',async req=>({deleted:(await db.query('DELETE FROM traffic_exchanges WHERE host=$1',[(req.query as {host:string}).host])).rowCount}));
 app.delete('/api/traffic/hosts',async req=>({deleted:(await db.query('DELETE FROM traffic_exchanges WHERE host=ANY($1::text[])',[(req.body as {hosts:string[]}).hosts])).rowCount}));
 app.delete('/api/traffic/all',async()=>({deleted:(await db.query('DELETE FROM traffic_exchanges')).rowCount,reclaimed:0}));
}
