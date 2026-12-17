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
 if(body.length!==metadata[side==='request'?'request_bytes':'response_bytes'])throw Object.assign(new Error('报文正文与快照长度不一致，无法下载完整包'),{statusCode:409});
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
export function trafficRefs(id:string){
 return {request_ref:'traffic:'+id+':request:packet',response_ref:'traffic:'+id+':response:packet'};
}
export function trafficSummary(row:Record<string,unknown>){
 return {id:String(row.id),traffic_id:String(row.id),url:String(row.url),method:String(row.method),status:Number(row.status),
  captured_at:Number(row.captured_at),intent_id:row.intent_id==null?null:Number(row.intent_id),capture:packetMetadata(row),
  ...trafficRefs(String(row.id))};
}

export async function findingEvidence(db:Database,findingID:number){
 const f=(await db.query('SELECT task_id,evidence_version,report_evidence_version FROM findings WHERE id=$1',[findingID])).rows[0];
 if(!f)throw Object.assign(new Error('漏洞不存在'),{statusCode:404});
 const rows=await db.query('SELECT b.*,row_to_json(s) AS snapshot FROM finding_traffic_bindings b JOIN traffic_evidence_snapshots s ON s.id=b.snapshot_id WHERE b.finding_id=$1 ORDER BY position,id',[findingID]);
 const bindings=[];
 for(const row of rows.rows){
  const snapshot=row.snapshot as Record<string,unknown>&EvidenceOwner;
  try{await authorizeEvidence(db,snapshot,Number(f.task_id));}catch{continue;}
  bindings.push({id:String(row.id),finding_id:String(row.finding_id),snapshot_id:String(row.snapshot_id),
   role:String(row.role),note:String(row.note),position:Number(row.position),snapshot:trafficSummary(snapshot)});
 }
 return {finding_id:String(findingID),version:Number(f.evidence_version),report_version:Number(f.report_evidence_version),bindings};
}

export const TRAFFIC_ROLES=['baseline','proof','verification','supporting'] as const;
export interface TrafficBindingInput {traffic_id:string;role?:string;note?:string;}
export async function bindEvidence(db:Database,findingID:number,refs:TrafficBindingInput[],taskID:number,options:{bumpVersion?:boolean;version?:number;update?:boolean}={}){
 return db.transaction(async tx=>{
  const finding=(await tx.query('SELECT evidence_version FROM findings WHERE id=$1 AND task_id=$2 FOR UPDATE',[findingID,taskID])).rows[0];
  if(!finding)throw Object.assign(new Error('漏洞不存在或不属于当前任务'),{statusCode:404});
  if(options.version!==undefined&&Number(finding.evidence_version)!==options.version)
   throw Object.assign(new Error('证据版本已变化，请重新读取'),{statusCode:409});
  let changed=false;
  for(const ref of refs){
   const role=ref.role??'supporting';
   if(!TRAFFIC_ROLES.some(value=>value===role)||typeof (ref.note??'')!=='string'||(ref.note?.length??0)>2000)
    throw Object.assign(new Error('无效证据用途或说明'),{statusCode:400});
   await evidenceSnapshot(tx,ref.traffic_id,taskID);
   const old=(await tx.query('SELECT role,note FROM finding_traffic_bindings WHERE finding_id=$1 AND snapshot_id=$2',[findingID,ref.traffic_id])).rows[0];
   if(old){
    const nextRole=ref.role??old.role,nextNote=ref.note??old.note;
    if(options.update&&(nextRole!==old.role||nextNote!==old.note)){
     await tx.query('UPDATE finding_traffic_bindings SET role=$3,note=$4 WHERE finding_id=$1 AND snapshot_id=$2',[findingID,ref.traffic_id,nextRole,nextNote]);
     changed=true;
    }
    continue;
   }
   const available=await tx.query('SELECT id FROM traffic_exchanges WHERE id=$1 AND task_id=$2 FOR KEY SHARE',[ref.traffic_id,taskID]);
   if(!available.rowCount)throw Object.assign(new Error('流量已从流量库移除'),{statusCode:404});
   await tx.query('INSERT INTO finding_traffic_bindings(finding_id,snapshot_id,role,note,position) VALUES($1,$2,$3,$4,COALESCE((SELECT max(position)+1 FROM finding_traffic_bindings WHERE finding_id=$1),0))',[findingID,ref.traffic_id,role,ref.note??'']);
   changed=true;
  }
  if(changed&&options.bumpVersion!==false)await tx.query('UPDATE findings SET evidence_version=evidence_version+1 WHERE id=$1',[findingID]);
  return {...await findingEvidence(tx,findingID),changed};
 });
}

export async function unbindEvidence(db:Database,findingID:number,trafficID:string,taskID:number,evidenceVersion:number){
 return db.transaction(async tx=>{
  const finding=(await tx.query('SELECT evidence_version,reproduction FROM findings WHERE id=$1 AND task_id=$2 FOR UPDATE',[findingID,taskID])).rows[0];
  if(!finding)throw Object.assign(new Error('漏洞不存在或不属于当前任务'),{statusCode:404});
  if(Number(finding.evidence_version)!==evidenceVersion)throw Object.assign(new Error('证据版本已变化，请重新读取'),{statusCode:409});
  if((finding.reproduction as {steps?:Array<{traffic_id?:string}>}|null)?.steps?.some(step=>step.traffic_id===trafficID))
   throw Object.assign(new Error('复现步骤仍引用该流量，请先重新生成报告以更新步骤引用'),{statusCode:409});
  const result=await tx.query('DELETE FROM finding_traffic_bindings WHERE finding_id=$1 AND snapshot_id=$2',[findingID,trafficID]);
  if(result.rowCount)await tx.query('UPDATE findings SET evidence_version=evidence_version+1 WHERE id=$1',[findingID]);
  return findingEvidence(tx,findingID);
 });
}
