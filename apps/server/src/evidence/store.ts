import {authorizeEvidence,type EvidenceOwner} from './authorization.js';
import {putBlob,readBlob,readBlobRange} from './blobs.js';
import {createHash,randomUUID} from 'node:crypto';
import type {Database} from '../db/index.js';
import {hasChunkedTransfer,packetHead,packetMetadata,validPacketHead,type CaptureSource,type PacketSide,type PacketState} from './packets.js';
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export interface ExchangeInput {taskID:number;intentID?:number;url:string;method:string;status:number;reqHead:string;respHead:string;request:Buffer;response:Buffer;contentType?:string;source:CaptureSource;requestState:PacketState;responseState:PacketState;}
export async function recordExchange(db:Database,input:ExchangeInput){
 const id=randomUUID(),reqHash=hash(input.request),respHash=hash(input.response),url=new URL(input.url);
 const requestState=input.requestState==='complete'&&!validPacketHead(input.reqHead,'request')?'unverified':input.requestState;
 const responseState=input.responseState==='complete'&&!validPacketHead(input.respHead,'response')?'unverified':input.responseState;
 await db.transaction(async tx=>{
  for(const [,bytes] of ([[reqHash,input.request],[respHash,input.response]] as const).slice().sort((a,b)=>a[0].localeCompare(b[0])))await putBlob(tx,bytes);
  await tx.query(`INSERT INTO traffic_evidence_snapshots(id,source_traffic_id,captured_at,url,method,status,content_type,req_head,resp_head,req_hash,resp_hash,req_len,resp_len,task_id,intent_id,capture_source,request_state,response_state) VALUES($1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,[id,Date.now(),input.url,input.method,input.status,input.contentType??'',input.reqHead,input.respHead,reqHash,respHash,input.request.length,input.response.length,input.taskID,input.intentID??null,input.source,requestState,responseState]);
  await tx.query(`INSERT INTO traffic_exchanges(id,task_id,intent_id,host,truncated) VALUES($1,$2,$3,$4,$5)`,[id,input.taskID,input.intentID??null,url.hostname,[requestState,responseState].includes('truncated')]);
 });return id;
}
export async function evidenceSnapshot(db:Database,id:string,taskID?:number){
 const row=(await db.query(
  'SELECT s.* FROM traffic_evidence_snapshots s WHERE s.id=$1 AND ($2::bigint IS NULL OR s.task_id=$2) AND '+
  '(EXISTS(SELECT 1 FROM traffic_exchanges e WHERE e.id=s.id AND e.task_id=s.task_id) OR '+
  'EXISTS(SELECT 1 FROM finding_traffic_bindings b JOIN findings f ON f.id=b.finding_id AND f.task_id=s.task_id '+
  'WHERE b.snapshot_id=s.id AND finding_readable(f.id)))',[id,taskID??null])).rows[0];
 if(!row)throw Object.assign(new Error('流量不存在或不属于当前任务'),{statusCode:404});
 await authorizeEvidence(db,row as EvidenceOwner,taskID);
 return row;
}

export function evidencePacketBytes(head:string,body:Buffer,complete=false,bodyAllowed=true):Buffer{
 const header=Buffer.from(packetHead(head),'latin1');
 if(!complete||!bodyAllowed||!hasChunkedTransfer(head))return Buffer.concat([header,body]);
 // HTTP parsers deliver the original body bytes without transport framing.
 const chunk=body.length?[Buffer.from(body.length.toString(16)+'\r\n'),body,Buffer.from('\r\n')]:[];
 return Buffer.concat([header,...chunk,Buffer.from('0\r\n\r\n')]);
}

export async function downloadEvidencePacket(db:Database,row:Record<string,unknown>,side:PacketSide){
 const body=await readBlob(db,String(row[side==='request'?'req_hash':'resp_hash']));
 const head=String(row[side==='request'?'req_head':'resp_head']);
 const metadata=packetMetadata(row);
 const bodyAllowed=side==='request'||(row.method!=='HEAD'&&![204,304].includes(Number(row.status)));
 return evidencePacketBytes(head,body,metadata[side]==='complete',bodyAllowed);
}

export async function evidenceBody(db:Database,snapshotID:string,side:PacketSide,offset=0,limit=8192,packet=false){
 const column=side==='request'?'req_hash':'resp_hash';
 const headColumn=side==='request'?'req_head':'resp_head';
 const r=await db.query(`SELECT ${column} AS hash,${headColumn} AS head,request_state,response_state,capture_source,req_len,resp_len FROM traffic_evidence_snapshots WHERE id=$1`,[snapshotID]);
 if(!r.rows[0])throw Object.assign(new Error('证据正文不存在'),{statusCode:404});
 const head=packet?Buffer.from(packetHead(String(r.rows[0].head)),'latin1'):Buffer.alloc(0);
 const length=Number(r.rows[0][side==='request'?'req_len':'resp_len'])+head.length;
 const startOffset=Math.max(0,Math.min(length,Math.floor(Number.isFinite(offset)?offset:0)));
 const prefix=head.subarray(startOffset,startOffset+limit);
 const page=await readBlobRange(db,String(r.rows[0].hash),Math.max(0,startOffset-head.length),Math.max(1,limit-prefix.length));
 const bytes=Buffer.concat([prefix,page.bytes.subarray(0,limit-prefix.length)]);
 const total=head.length+page.total,start=Math.min(startOffset,total);
 // Base64 pages preserve every byte, including invalid UTF-8 and split multibyte characters.
 let end=bytes.length;
 let binary=false,content='';
 const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
 const decode=(part:Buffer)=>{if(part.includes(0))throw new Error('binary');return decoder.decode(part);};
 try { content=decode(bytes.subarray(0,end)); }
 catch { binary=true;content=bytes.subarray(0,end).toString('base64'); }
 while(Buffer.byteLength(JSON.stringify(content),'utf8')>16000&&end>0){
   end=Math.floor(end/2);
   try{content=decode(bytes.subarray(0,end));binary=false;}
   catch{binary=true;content=bytes.subarray(0,end).toString('base64');}
 }
 const next=start+end<total?start+end:null;
 return {content,offset:start,total,next_offset:next,truncated:next!==null,binary,encoding:binary?'base64':'utf8',
  capture:packetMetadata(r.rows[0]),...(hasChunkedTransfer(String(r.rows[0].head))?{body_format:'dechunked'}:{})};
}
export function trafficSummary(row:Record<string,unknown>){
 return {id:String(row.id),traffic_id:String(row.id),url:String(row.url),method:String(row.method),status:Number(row.status),
  captured_at:Number(row.captured_at),intent_id:row.intent_id==null?null:Number(row.intent_id),capture:packetMetadata(row),
  request_ref:'traffic:'+row.id+':request:packet',response_ref:'traffic:'+row.id+':response:packet'};
}

export async function findingEvidence(db:Database,findingID:number){
 const f=(await db.query('SELECT evidence_version,report_evidence_version FROM findings WHERE id=$1',[findingID])).rows[0];
 if(!f)throw Object.assign(new Error('finding not found'),{statusCode:404});
 const rows=await db.query('SELECT b.*,row_to_json(s) AS snapshot FROM finding_traffic_bindings b JOIN traffic_evidence_snapshots s ON s.id=b.snapshot_id WHERE b.finding_id=$1 ORDER BY position,id',[findingID]);
 return {finding_id:String(findingID),version:Number(f.evidence_version),report_version:Number(f.report_evidence_version),bindings:await (async()=>{const visible=[];for(const row of rows.rows){try{await authorizeEvidence(db,row.snapshot as EvidenceOwner);visible.push(row);}catch{/* revoked evidence is absent from every report projection */}}return visible;})()};
}
export async function bindEvidence(db:Database,findingID:number,refs:Array<{traffic_id:string;role?:string;note?:string}>,taskID:number,options:{bumpVersion?:boolean}={}){
 await db.query('SELECT id FROM findings WHERE id=$1 FOR UPDATE',[findingID]);
 for(const ref of refs){
  if(!['baseline','proof','verification','supporting'].includes(ref.role??'supporting'))throw Object.assign(new Error('无效证据角色'),{statusCode:400});
  const permitted=await db.query(`SELECT s.* FROM traffic_exchanges e JOIN traffic_evidence_snapshots s ON s.id=e.id WHERE e.id=$1 AND e.task_id=$2`,[ref.traffic_id,taskID]);
  if(!permitted.rowCount)throw Object.assign(new Error('流量不存在或不属于漏洞任务'),{statusCode:404});
  await authorizeEvidence(db,permitted.rows[0] as EvidenceOwner,taskID);
  await db.query(`INSERT INTO finding_traffic_bindings(finding_id,snapshot_id,role,note,position) VALUES($1,$2,$3,$4,COALESCE((SELECT max(position)+1 FROM finding_traffic_bindings WHERE finding_id=$1),0)) ON CONFLICT(finding_id,snapshot_id) DO NOTHING`,[findingID,ref.traffic_id,ref.role??'supporting',ref.note??'']);
 }
 if(options.bumpVersion!==false)await db.query('UPDATE findings SET evidence_version=evidence_version+1 WHERE id=$1',[findingID]);
 return findingEvidence(db,findingID);
}
