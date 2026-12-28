import {responseBodyExcerpt} from './report-response.js';
import {resolveGraphNode} from '../db/graph_view.js';
import {loadToolOutput} from './tool-outputs.js';
import {randomUUID} from 'node:crypto';
import type {Database} from '../db/index.js';
import {readBlob,readBlobRange} from './blobs.js';
import {authorizeEvidence} from './authorization.js';
import {bindEvidence,evidenceSnapshot} from './store.js';
import {hasChunkedTransfer,packetHead,packetMetadata} from './packets.js';
import {DISCOVERY_LABELS,reportSectionIssues,type ReportSections} from './report-sections.js';
import {ToolResultError} from '../tools/errors.js';
import {hasHttpPacket} from './report-http.js';
export type ReportPacketState='complete'|'missing'|'truncated'|'unverified';
export interface ReproStep {id:string;action:string;request:string;response:string;expected:string;proves:string;traffic_id?:string;source?:'evidence';source_ref?:string;request_source_ref?:string;response_source_ref?:string;verified?:boolean;truncated?:boolean;packet_note?:string;packet_state?:ReportPacketState;packet_download?:boolean;response_excerpts?:string[];response_excerpted?:boolean;request_excerpted?:boolean;}
export interface Reproduction {entry_point:string;prerequisites:string[];steps:ReproStep[];provenance:string;}
const invalid=(m:string)=>Object.assign(new Error(m),{statusCode:400});
const text=(v:unknown)=>typeof v==='string'?v:'';
export function normalizeReproduction(value:unknown):Reproduction|null{
 if(value==null)return null;
 if(typeof value!=='object'||Array.isArray(value))throw invalid('reproduction 必须为对象');
 const v=value as Record<string,unknown>;
 if(!Array.isArray(v.steps)||v.steps.length>100)throw invalid('steps 必须为不超过 100 项的数组');
 const seen=new Set<string>();
 const steps=v.steps.map((raw:unknown)=>{
  if(!raw||typeof raw!=='object')throw invalid('无效复现步骤');
  const r=raw as Record<string,unknown>,id=text(r.id)||randomUUID();
  if(!/^[\w-]{1,80}$/.test(id)||seen.has(id))throw invalid('步骤 ID 无效或重复');seen.add(id);
  const step:ReproStep={id,action:text(r.action),request:text(r.request),response:text(r.response),expected:text(r.expected),proves:text(r.proves)};
  if(!step.action.trim()&&!step.request.trim())throw invalid('步骤需要操作说明或真实请求');
  if(r.traffic_id)step.traffic_id=text(r.traffic_id);
  if(r.source==='evidence')step.source='evidence';
  if(r.source_ref)step.source_ref=text(r.source_ref);
  for(const field of ['request_source_ref','response_source_ref'] as const){
   if(r[field]!==undefined && (typeof r[field]!=='string'||!r[field].trim()))throw invalid(`${field} 必须为非空证据引用`);
   if(typeof r[field]==='string')step[field]=r[field];
  }
  if(r.response_excerpts!==undefined){
   if(!Array.isArray(r.response_excerpts)||r.response_excerpts.length>12||r.response_excerpts.some(x=>typeof x!=='string'||!x.trim())||r.response_excerpts.reduce((n,x)=>n+Array.from(x).length,0)>6000)throw invalid('response_excerpts 需要最多 12 条非空原文片段，总长不超过 6000 字符');
   if(r.response_excerpts.length&&!step.traffic_id)throw invalid('响应关键片段必须引用真实 traffic_id');
   step.response_excerpts=[...r.response_excerpts];
  }
  if(r.truncated===true)step.truncated=true;
  if(Buffer.byteLength(JSON.stringify(step))>256*1024)throw invalid('步骤过大，请引用完整证据并提交关键片段');
  return step;
 });
 if(v.prerequisites!==undefined&&(!Array.isArray(v.prerequisites)||v.prerequisites.some(x=>typeof x!=='string')))throw invalid('prerequisites 必须为字符串数组');
 return {entry_point:text(v.entry_point),prerequisites:(v.prerequisites??[]) as string[],steps,provenance:text(v.provenance)};
}
export const reproductionSchema={type:'object',properties:{entry_point:{type:'string'},prerequisites:{type:'array',items:{type:'string'}},provenance:{type:'string'},steps:{type:'array',maxItems:100,items:{type:'object',properties:{id:{type:'string'},action:{type:'string',description:'自然语言说明做了什么'},request:{type:'string',description:'HTTP 请求原文：完整请求行、全部 Header、空行和完整 Body；优先填真实 traffic_id 由平台展开。非 HTTP 操作保留真实命令，不编造报文'},response:{type:'string',description:'引用 traffic_id 时留空，由平台填入真实状态行、Header 及关键正文；用 response_excerpts 选择关键证据。非 HTTP 操作保留真实输出，不编造'},response_excerpts:{type:'array',maxItems:12,items:{type:'string'},description:'报告展示的关键响应正文，逐字摘录真实 traffic_id 对应的 Body；最多 12 段、总长 6000 字符，保留能证明结论的字段、错误或结果，无需抄写无关全文。完整报文仍可下载'},expected:{type:'string'},proves:{type:'string',description:'真实结果证明了什么'},traffic_id:{type:'string',description:'当前任务真实流量 ID；平台展开已保存的 Header 和 Body，无需模型重复抄写'},source:{type:'string',enum:['evidence']},source_ref:{type:'string',description:'node:<id>、activity:<id> 或 tool-output:<uuid>，摘录必须逐字匹配来源'},request_source_ref:{type:'string',description:'请求/命令的独立来源，格式同 source_ref；请求与输出来自不同活动时使用'},response_source_ref:{type:'string',description:'响应/输出的独立来源，格式同 source_ref；不能用 tool_use 活动证明工具输出'},truncated:{type:'boolean'}},required:['action','request','response','proves']}}},required:['steps']};
function target(request:string,entry:string){
 const url=request.match(/https?:\/\/[^\s'"<>]+/)?.[0]??entry.match(/https?:\/\/[^\s'"<>]+/)?.[0];
 if(!url)return;
 try{const u=new URL(url),m=request.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)/m);if(m) return {url:new URL(m[2]!,u).href,method:m[1]!};return {url:u.href,method:request.match(/(?:-X|--request)\s+([A-Z]+)/)?.[1]??(/(?:--data|-d |--form|-F )/.test(request)?'POST':'GET')};}catch{return;}
}

/** JSON logs store escaped strings; compare the decoded string values as well
 * as the original bytes. Never unescape arbitrary text or normalize evidence. */
export function evidenceContains(original:string,excerpt:string):boolean {
 if(original.includes(excerpt))return true;
 let value:unknown;
 try{value=JSON.parse(original);}catch{return false;}
 const pending:unknown[]=[value];
 while(pending.length){
  const item=pending.pop();
  if(typeof item==='string'&&item.includes(excerpt))return true;
  if(Array.isArray(item))pending.push(...item);
  else if(item&&typeof item==='object')pending.push(...Object.values(item));
 }
 return false;
}
/** Raw excerpts are never reconstructed by the report model. Auto-match only exact, unique evidence. */
export async function prepareReproduction(db:Database,value:unknown,owner:{taskID:number;intentID?:number;evidence:string;since?:Date;findingNodeID?:number},strict=false){
 const repro=normalizeReproduction(value);if(!repro)return null;
 const intentID=owner.intentID??(owner.findingNodeID?Number((await db.query("SELECT payload->>'from_intent' AS intent FROM exploration_nodes WHERE id=$1",[owner.findingNodeID])).rows[0]?.intent)||undefined:undefined);
 const start=owner.since??(intentID?new Date(String((await db.query('SELECT created_at FROM exploration_nodes WHERE id=$1',[intentID])).rows[0]?.created_at)):undefined);
 const mismatches:Array<{step_id:string;field:string;source_ref:string}>=[];
 for(const st of repro.steps){
  if(!st.traffic_id&&(st.source==='evidence'||st.source_ref||st.request_source_ref||st.response_source_ref)){
   let verified=false;
   for(const field of ['request','response'] as const){
    if(!st[field])continue;
    const source_ref=st[`${field}_source_ref`]??st.source_ref;
    const original=await stepSource(db,owner,{...st,source_ref});
    if(!evidenceContains(original,st[field]))mismatches.push({step_id:st.id,field,source_ref:source_ref??'finding.evidence'});
    else verified=true;
   }
   st.verified=verified&&!mismatches.some(item=>item.step_id===st.id);
   continue;
  }
  let candidates:Record<string,unknown>[]=[];
  if(st.traffic_id)candidates=(await db.query('SELECT * FROM traffic_evidence_snapshots WHERE id=$1 AND task_id=$2',[st.traffic_id,owner.taskID])).rows;
  else{
   const t=target(st.request,repro.entry_point);
   if(t&&intentID&&start&&Number.isFinite(start.getTime())&&st.request&&st.response)candidates=(await db.query(`SELECT * FROM traffic_evidence_snapshots WHERE task_id=$1 AND url=$2 AND method=$3 AND ($4::bigint IS NULL OR intent_id=$4) AND captured_at >= $5 AND captured_at <= $6 ORDER BY captured_at LIMIT 201`,[owner.taskID,t.url,t.method,intentID??null,start?.getTime()??0,Date.now()])).rows;
   if(candidates.length>200)candidates=[]; // Too ambiguous; never silently pick the newest packet.
  }
  const matches:Record<string,unknown>[]=[];
  for(const snap of candidates){
   await authorizeEvidence(db,snap as never,owner.taskID);
   if(st.traffic_id&&!st.request&&!st.response){matches.push(snap);continue;}
   const request=packet(snap.req_head,await readBlob(db,String(snap.req_hash)));
   const response=packet(snap.resp_head,await readBlob(db,String(snap.resp_hash)));
   if((!st.request||request.includes(st.request))&&(!st.response||response.includes(st.response)))matches.push(snap);
  }
  if(st.traffic_id&&matches.length!==1)throw invalid('流量引用不存在、跨任务或摘录不匹配');
  if(matches.length===1){st.traffic_id=String(matches[0]!.id);st.verified=true;}
  else if(strict&&(st.request||st.response))throw invalid('新增步骤必须引用原始 evidence 或唯一真实流量；不能补造报文');
 }
 if(mismatches.length)throw Object.assign(new ToolResultError('步骤摘录与引用来源不匹配；报告未保存。请逐项核对引用，保留完整报告正文，勿用测试占位内容试写。',{
  code:'REPRODUCTION_SOURCE_MISMATCH',mismatches,
  guidance:'请求和输出来自不同活动时分别设置 request_source_ref、response_source_ref；JSON 日志使用解析后的原始文本。HTML 实体、换行和正文必须保持原样。仅修改说明时省略 reproduction。',
 }),{statusCode:400});
 return expandTrafficPackets(db,repro,owner.taskID);
}

const INLINE_PACKET_BYTES=256*1024;
const packet=(head:unknown,body:Buffer)=>packetHead(String(head??''))+body.toString('utf8');
/** Expand only verified persisted traffic; the model never reconstructs headers. */
export async function expandTrafficPackets(db:Database,repro:Reproduction|null,taskID:number){
 if(!repro)return repro;
 for(const step of repro.steps){
  delete step.packet_note;
  delete step.packet_state;
  delete step.packet_download;
  delete step.response_excerpted;
  delete step.request_excerpted;
  if(!step.traffic_id)continue;
  const snap=await evidenceSnapshot(db,step.traffic_id,taskID);
  const capture=packetMetadata(snap);
  const reqHead=String(snap.req_head),respHead=String(snap.resp_head);
  step.packet_state=capture.complete?'complete':
   capture.request==='truncated'||capture.response==='truncated'?'truncated':'unverified';
  step.truncated=step.packet_state==='truncated';
  step.verified=true;
  delete step.source;
  delete step.source_ref;
  delete step.request_source_ref;
  delete step.response_source_ref;
  if(!capture.complete)step.packet_note=step.truncated?'原始采集未保存完整报文。':'历史或部分采集无法确认报文完整性。';
  else if(hasChunkedTransfer(reqHead)||hasChunkedTransfer(respHead))
   step.packet_note='下载报文及报告附件会根据已保存的有效载荷重建 HTTP 传输分块。';
  // Request rendering is independent: a large response must not hide a small
  // reproducible request body.
  const request=await readBlobRange(db,String(snap.req_hash),0,INLINE_PACKET_BYTES+1);
  if(request.total!==capture.request_bytes)throw invalid('请求正文与快照不一致');
  step.request=packetHead(reqHead);
  step.request_excerpted=true;
  if(request.total<=INLINE_PACKET_BYTES){
   try{
    if(request.bytes.includes(0))throw new Error('binary');
    const value=packetHead(reqHead)+new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(request.bytes);
    if(Buffer.byteLength(JSON.stringify(value))<=INLINE_PACKET_BYTES){step.request=value;step.request_excerpted=false;}
   }catch{/* Keep the original bytes available for download. */}
  }
  if(step.request_excerpted||capture.response_bytes>INLINE_PACKET_BYTES)step.packet_download=true;
  if(step.request_excerpted)step.packet_note=[step.packet_note,'请求正文较大或为非文本，此处显示请求头，可下载已完整采集的报文。'].filter(Boolean).join(' ');
  // Extracts are checked against the immutable body, including matches beyond
  // the inline preview. A presentation excerpt never changes capture integrity.
  const chosen=step.response_excerpts??[];
  const raw=chosen.length?{bytes:await readBlob(db,String(snap.resp_hash)),total:capture.response_bytes}:
    await readBlobRange(db,String(snap.resp_hash),0,8192);
  if(raw.total!==capture.response_bytes||chosen.length&&raw.bytes.length!==capture.response_bytes)throw invalid('响应正文与快照不一致');
  let body:string|undefined;
  try{
   if(raw.bytes.includes(0))throw new Error('binary');
   body=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw.bytes,{stream:raw.bytes.length<raw.total});
  }catch{if(chosen.length)throw invalid('非 UTF-8 文本响应不能选择正文片段，请下载原始报文');}
  if(body!==undefined){
   let excerpt:ReturnType<typeof responseBodyExcerpt>;
   try{excerpt=responseBodyExcerpt(body,chosen);}catch{throw invalid('响应关键片段与原始流量正文不匹配');}
   step.response=packetHead(respHead)+excerpt.body;
   step.response_excerpted=excerpt.excerpted||raw.bytes.length<raw.total;
  }else{step.response=packetHead(respHead)+'[非文本正文，请下载原始报文]';step.response_excerpted=true;step.packet_download=true;}
 }
 return repro;
}

export async function projectReportReproduction(db:Database,repro:Reproduction|null,taskID:number){
 if(!repro)return repro;
 const projection=structuredClone(repro);
 for(const step of projection.steps){
  if(!step.traffic_id)continue;
  try{await expandTrafficPackets(db,{...projection,steps:[step]},taskID);}
  catch{
   step.request='';
   step.response='';
   step.packet_state='unverified';
   step.packet_note='关联报文当前无法读取。';
   step.verified=false;
   delete step.packet_download;
  }
 }
 return projection;
}

export async function stepSource(db:Database,owner:{taskID:number;intentID?:number;evidence:string},step:ReproStep):Promise<string>{
 if(!step.source_ref)return owner.evidence;
 const task=await db.tasks().getTask(owner.taskID);if(!task)throw invalid('证据任务不存在');
 const ref=step.source_ref;
 if(/^node:[1-9]\d*$/.test(ref)){
  const {node}=await resolveGraphNode(db,owner.taskID,task.exploration_id,Number(ref.slice(5)));
  if(!['fact','finding'].includes(node.kind))throw invalid('节点不是事实或漏洞证据');
  if(node.kind==='finding'){const f=(await db.query('SELECT evidence FROM findings WHERE node_id=$1 AND finding_readable(id)',[node.id])).rows[0];if(f)return String(f.evidence);}
  return ['evidence','detail'].map(k=>typeof node.payload[k]==='string'?node.payload[k]:'').join('\n');
 }
 if(/^activity:[1-9]\d*$/.test(ref)){
  const row=(await db.query('SELECT node_id,detail FROM activity WHERE id=$1 AND exploration_id=$2',[Number(ref.slice(9)),task.exploration_id])).rows[0];
  if(!row||owner.intentID&&Number(row.node_id)!==owner.intentID)throw invalid('活动证据不属于当前执行范围');
  if(row.node_id)await resolveGraphNode(db,owner.taskID,task.exploration_id,Number(row.node_id));return String(row.detail??'');
 }
 if(/^tool-output:[a-f0-9-]+$/i.test(ref))return loadToolOutput(db,ref.slice(12),{taskID:owner.taskID,agent:!!owner.intentID,intentID:owner.intentID});
 throw invalid('无效的原始证据引用');
}
export async function attachStepTraffic(db:Database,findingID:number,taskID:number,repro:Reproduction|null,options:{bumpVersion?:boolean}={}){
 const ids=[...new Set(repro?.steps.flatMap(s=>s.traffic_id?[s.traffic_id]:[])??[])];
 if(ids.length)await bindEvidence(db,findingID,ids.map(traffic_id=>({traffic_id,role:'proof'})),taskID,options);
}
/** Source verification and the presence of both protocol messages are separate. */
export function reportEvidenceIssues(repro:Reproduction|null|undefined,proofIDs:readonly string[]=[]){
 if(!repro?.steps.length)return [{step_id:null,reason:'缺少有原始证据的操作步骤'}];
 const issues:Array<{step_id:string|null;reason:string}>=[];
 const covered=new Set<string>();
 for(const step of repro.steps){
  if(step.traffic_id){
   covered.add(step.traffic_id);
   if(step.packet_state!=='complete')issues.push({step_id:step.id,reason:step.packet_note||'关联流量的报文完整性未确认'});
   continue;
  }
  const operation=[step.request,step.response,step.action,step.expected,step.proves].join('\n');
  const http=/https?:\/\/|\b(?:curl|wget|HTTP\/[0-9]|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*)\b|(?:\bHTTP\b|接口请求|请求包|响应包)/iu.test(operation);
  if(http)issues.push({step_id:step.id,reason:'HTTP 步骤缺少完整的请求和响应快照'});
  else if(!step.verified||!step.request.trim()||!step.response.trim()||step.truncated)
   issues.push({step_id:step.id,reason:'缺少已核对的完整操作记录与输出'});
 }
 if(proofIDs.some(id=>!covered.has(id)))issues.push({step_id:null,reason:'有已绑定的主要证据尚未关联到复现步骤'});
 return issues;
}

export function isCompleteReport(f:Record<string,unknown>,issues:ReturnType<typeof reportEvidenceIssues>){
 const sections=f.report_sections as ReportSections|null;
 return Number(f.report_revision)>0 && f.report_evidence_version!=null &&
  Number(f.report_evidence_version)===Number(f.evidence_version) && issues.length===0 &&
  Boolean(sections?.remediation?.length) && reportSectionIssues(sections).length===0;
}

function fence(value:string,http=false){
 let length=3;
 for(const match of value.matchAll(/`+/g))length=Math.max(length,match[0].length+1);
 const marks='`'.repeat(length);
 return marks+(http?'http':'')+'\n'+value+'\n'+marks;
}
function reportImageMarkdown(caption: string, url: string) {
 const alt = caption.replace(/\\/g, '\\\\').replace(/[\[\]\r\n]/g, ' ');
 return `![${alt}](${url})`;
}
/** One deterministic assembler for the UI's report text and every export. */
export function assembleReport(f:Record<string,unknown>,images:Array<{id:string;step_id?:string|null;caption:string;mime:string}>=[],imageURL=(id:string)=>`/api/exploration/findings/${f.id}/images/${id}`,packetURL?:(id:string,side:'request'|'response')=>string|undefined){
 const r=f.reproduction as Reproduction|null,sections=f.report_sections as ReportSections|null;
 const evidenceIssues=Array.isArray(f.report_evidence_issues)?f.report_evidence_issues as ReturnType<typeof reportEvidenceIssues>:reportEvidenceIssues(r);
 const out=[`# ${f.name||f.vulnclass||'漏洞报告'}`,'',`## 漏洞说明`,sections?.description||String(f.summary??''),''];
 if(evidenceIssues.length)out.push('> 证据不完整。以下为当前保存的材料。','');
 if(Number(f.report_evidence_version)!==Number(f.evidence_version))out.push('> 报告依据已变化，请核对当前证据。','');
 for(const key of ['vulnerability','asset'] as const){
  const value=sections?.discovery?.[key];
  if(value?.trim())out.push(`## ${DISCOVERY_LABELS[key]}`,value,'');
 }
 if(r){out.push('## 复现步骤','',`**入口**　${r.entry_point||'未记录'}`,'');
 if(r.prerequisites.length)out.push('**前置条件**','',...r.prerequisites.map(p=>`- ${p}`),'');
 for(const [i,s]of r.steps.entries()){
  if(i>0)out.push('---','');
  out.push(`### 步骤 ${i+1}`,'',s.action||'验证','');
  if(s.expected)out.push('**预期结果**','',s.expected,'');
  if(s.proves)out.push('> **结论**','> ',...s.proves.split(/\r?\n/).map(line=>'> '+line),'');
  if(!s.verified)out.push('> Worker 提交的过程；尚未关联可核对的原始证据。','');
  const issue=evidenceIssues.find(item=>item.step_id===s.id);
  if(issue)out.push('> '+issue.reason,'');
  else if(s.packet_note)out.push('> '+s.packet_note,'');
  const partial=s.truncated||Boolean(issue)||s.packet_download;
  const http=Boolean(s.traffic_id)||hasHttpPacket(s.request,s.response);
  if(s.request)out.push((s.truncated||Boolean(issue)||(s.request_excerpted??s.packet_download))?'**请求 / 命令（已保存部分）**':'**请求 / 命令**','',fence(s.request,http),'');else out.push('缺少原始请求 / 命令。','');
  if(s.response)out.push(s.response_excerpted?'**响应 / 输出（正文节选）**':partial?'**响应 / 输出（已保存部分）**':'**响应 / 输出**','',fence(s.response,http),'');else out.push('缺少原始响应 / 输出。','');
  if(s.traffic_id&&s.verified&&packetURL){
   const requestURL=packetURL(s.traffic_id,'request'),responseURL=packetURL(s.traffic_id,'response');
   if(requestURL&&responseURL)out.push('[请求报文]('+requestURL+') · [响应报文]('+responseURL+')','');
  }
  for(const img of images.filter(im=>im.step_id===s.id))out.push(reportImageMarkdown(img.caption,imageURL(img.id)),'');
 }
 if(!sections?.discovery&&r.provenance)out.push('## 发现来源',r.provenance,'');
 }
 const extra=images.filter(im=>!im.step_id||!r?.steps.some(s=>s.id===im.step_id));
 if(extra.length)out.push('## 补充证据',...extra.flatMap(img=>[reportImageMarkdown(img.caption,imageURL(img.id)),'']));
 if(sections?.impact.length)out.push('## 具体影响',...sections.impact.map(s=>`- ${s}`),'');
 if(sections?.remediation.length)out.push('## 修复建议',...sections.remediation.map(s=>`- ${s}`),'');
 if(!sections&&f.report)out.push('## 详细报告',String(f.report),'');
 return out.join('\n');
}
