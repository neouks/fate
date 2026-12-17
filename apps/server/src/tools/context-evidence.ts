import {assertNodeAsset} from '../db/asset-context.js';
import {trafficAssetPredicate,trafficAssetTargets} from '../evidence/asset-filter.js';
import {createHash} from 'node:crypto';
import {assertToolBinding} from '../agent/tool-registry.js';
import {loadToolOutput} from '../evidence/tool-outputs.js';
import {readBlob} from '../evidence/blobs.js';
import {evidenceBody,evidenceSnapshot,trafficRefs} from '../evidence/store.js';
import type {ToolRunContext} from './context.js';
import {ReadSelectionRequired} from './read-coordinate.js';
import {utf16Page,unicodeSlice} from '../unicode.js';

/** Evidence references reuse the original access checks and offset units. Never arbitrary filesystem reads. */
export async function contextEvidence(c:ToolRunContext,item:{asset_id?:number;ref:string;offset?:number;field?:string;view?:string;cursor?:string;version?:number;max_chars?:number},budget=24000) {
 const match=/^(output|attachment|traffic):(.+)$/.exec(item.ref);if(!match)return;
 if(item.field||item.cursor||item.version!==undefined||item.view&&item.view!=='detail')throw new Error('证据引用仅支持 detail 与 offset');
 const offset=item.offset??0;if(!Number.isSafeInteger(offset)||offset<0)throw new Error('无效证据偏移');
 const limit=Math.max(1,Math.min(item.max_chars??(match[1]==='traffic'?1200:400),budget));
 const continuation={ref:item.ref,...(item.asset_id!==undefined?{asset_id:item.asset_id}:{}),...(item.max_chars!==undefined?{max_chars:item.max_chars}:{})};
 let body:string,hash:string;
 if(match[1]==='traffic'){
  await assertToolBinding(c.db,c.role,'traffic_body');
  const parts=/^([a-zA-Z0-9_-]{1,100})(?::(request|response)(?::(packet))?)?$/.exec(match[2]!);
  if(!parts)throw new Error('请使用 traffic_search 返回的 request_ref 或 response_ref');
  if(!c.taskID)throw new Error('必须绑定任务才能读取流量');
  await evidenceSnapshot(c.db,parts[1]!,c.taskID);
  if(item.asset_id!==undefined){
   const targets=await trafficAssetTargets(c.db,c.taskID,[item.asset_id]);
   if(!(await c.db.query(`SELECT 1 FROM traffic_evidence_snapshots s WHERE s.id=$1 AND s.task_id=$2 AND ${trafficAssetPredicate('s','$3')}`,[parts[1],c.taskID,JSON.stringify(targets)])).rowCount)throw new Error('流量不匹配指定资产；移除 asset_id 可按已知引用读取');
  }
  const side=parts[2];
  if(side!=='request'&&side!=='response'){
   // A snapshot identifies a pair, not a byte stream. Resolve it only after
   // the same authorization and asset checks as either packet.
   const refs=trafficRefs(parts[1]!);
   const read_options=Object.values(refs).map(ref=>({...continuation,ref,view:'detail',offset:0}));
   if(offset!==0)throw new ReadSelectionRequired('流量索引没有字节偏移，请选择具体报文从头读取。',read_options);
   return {ref:item.ref,view:'detail',status:'traffic_index',...refs,read_options,
    note:'仅列出可读的请求和响应，未读取报文。按需将 read_options 中的项放入 items。'};
  }
  // Older references read just the body. New references address both the head
  // and the body with one monotonically increasing byte offset.
  const page=await evidenceBody(c.db,parts[1]!,side,offset,Math.min(16000,limit*4),parts[3]==='packet');
  // Page size is a content budget; byte coordinates always describe the original
  // packet, including binary data. Never treat a character count as its offset.
  const content=page.binary?page.content.slice(0,Math.max(4,Math.floor(limit/4)*4)):unicodeSlice(page.content,0,limit);
  const readBytes=page.binary?Buffer.from(content,'base64').length:Buffer.byteLength(content,'utf8');
  const next=page.offset+readBytes<page.total?page.offset+readBytes:null;
  Object.assign(page,{content,next_offset:next,truncated:next!==null});
  return {...page,ref:item.ref,view:'detail',offset_unit:'byte',
   ...(next!==null?{next_item:{...continuation,offset:next}}:{})};
 }
 if(match[1]==='output'){
  await assertToolBinding(c.db,c.role,'read_tool_output');
  if(!/^[0-9a-f-]{36}$/.test(match[2]!))throw new Error('无效工具原文引用');
  if(item.asset_id!==undefined){const node=(await c.db.query('SELECT node_id FROM tool_output_artifacts WHERE id=$1',[match[2]])).rows[0];await assertNodeAsset(c,Number(node?.node_id),item.asset_id);}
  body=await loadToolOutput(c.db,match[2]!,{taskID:c.taskID,conversationID:c.conversationID,agent:true,intentID:c.intentID});
  hash=createHash('sha256').update(body).digest('hex');
 }else{
  await assertToolBinding(c.db,c.role,'read_attachment');
  if(item.asset_id!==undefined)throw new Error('附件未登记资产归属，请移除 asset_id 按引用读取');
  let path:string;try{path=decodeURIComponent(match[2]!);}catch{throw new Error('无效附件引用');}
  const r=(await c.db.query(`SELECT sha256 FROM chat_artifacts WHERE path=$1 AND ${c.conversationID?'conversation_id':'task_id'}=$2`,[path,c.conversationID??c.taskID])).rows[0];
  if(!r)throw new Error('附件不存在或不属于本任务');hash=String(r.sha256);
  const bytes=await readBlob(c.db,hash);if(bytes.includes(0))throw new Error('二进制附件需要由相应解析器处理');body=bytes.toString('utf8');
 }
 const page=utf16Page(body,offset,limit);
 return {ref:item.ref,view:'detail',offset_unit:'utf16',source_hash:hash,...page,
  ...(page.next_offset!==null?{next_item:{...continuation,offset:page.next_offset}}:{})};
}
