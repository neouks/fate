import type {ContextEvent} from '@earendil-works/pi-coding-agent';
import {EVIDENCE_INTERPRETATION,EVIDENCE_SUMMARY_RULE} from '../evidence/fact-integrity.js';

type Row=Record<string,unknown>;
type Condition={ref:string;version?:number;observation_type:string;scope?:Row;scope_status:'reported'|'incomplete'|'omitted';semantic_verified:false};
export interface EvidenceCheckpoint {version:1;requires_evidence_read:true;omitted:number;conditions:Condition[];}
export const EVIDENCE_CHECKPOINT_BYTES=8192;
const record=(x:unknown):Row|undefined=>x&&typeof x==='object'&&!Array.isArray(x)?x as Row:undefined;
const readTools=new Set(['context_get','context_search','node_detail','graph_overview','list_findings','get_finding']);

/** Copy conditional metadata from structured receipts, never from generated prose.
 * This bounded ledger survives a subsequent compaction via entry.details. It is
 * a navigation aid, not proof; missing/oversized conditions require an original read. */
export function evidenceCheckpoint(messages:ContextEvent['messages'],previous?:EvidenceCheckpoint):EvidenceCheckpoint {
  const conditions=new Map<string,Condition>();
  let omitted=previous?.omitted??0;
  const add=(row:Row,reported?:Row)=>{
    const id=row.ref??(row.fact_id?`node:${row.fact_id}`:row.node_id?`node:${row.node_id}`:row.id?`node:${row.id}`:undefined);
    if(typeof id!=='string'||!/^node:[1-9]\d*$/.test(id))return;
    const value=reported??record(row.payload)??row;
    const scope=record(value.scope);
    const version=Number(row.version??row.content_version);
    const observation=value.observation_type;
    const condition:Condition={ref:id,...(Number.isSafeInteger(version)&&version>=0?{version}:{}),
      observation_type:['observed','negative','inferred','unknown'].includes(String(observation))?String(observation):'unknown',
      ...(scope?{scope:Object.fromEntries(['tested','not_tested','limitations'].filter(k=>typeof scope[k]==='string').map(k=>[k,scope[k]]))}:{}),
      scope_status:scope&&['tested','not_tested','limitations'].every(k=>typeof scope[k]==='string'&&String(scope[k]).trim())?'reported':row.scope_status==='omitted'?'omitted':'incomplete',semantic_verified:false};
    // Never cut a condition halfway and leave a seemingly unconditional claim.
    if(Buffer.byteLength(JSON.stringify(condition))>2048){delete condition.scope;condition.scope_status='omitted';}
    const key=`${id}@${condition.version??'unknown'}`,old=conditions.get(key);
    if(old?.scope_status==='reported'&&condition.scope_status!=='reported')return;
    conditions.delete(key);conditions.set(key,condition);
  };
  for(const row of previous?.conditions??[])add(row);
  const calls=new Map<string,unknown>();
  const visit=(value:unknown,depth=0)=>{
    if(depth>6)return;
    if(Array.isArray(value)){for(const item of value)visit(item,depth+1);return;}
    const row=record(value);if(!row)return;
    if(row.kind==='fact'||row.kind==='finding'||row.scope||row.scope_preview||row.observation_type)add(row);
    // context_get serializes a selected original view into content. Partial
    // pages and plain text are never interpreted as complete scope metadata.
    if(row.view&&typeof row.content==='string'&&row.next_offset===null&&record(row.read_receipt)?.start===0){
      try{
        const body=record(JSON.parse(row.content));
        if(body&&['','/payload','/payload/scope'].includes(String(row.field??'')))
          add(row,row.field==='/payload/scope'?{scope:body,observation_type:record(row.evidence_scope)?.observation_type}:record(body.payload)??body);
      }catch{/* Read the source later. */}
    }
    for(const key of ['items','node','recent_facts','findings','observations'])if(row[key])visit(row[key],depth+1);
  };
  for(const message of messages){
    if(message.role==='assistant')for(const block of message.content){
      if(block.type==='toolCall'&&block.name==='record_fact')calls.set(block.id,block.arguments);
    }
    if(message.role!=='toolResult'||!['record_fact',...readTools].includes(message.toolName))continue;
    for(const block of message.content){
      if(block.type!=='text')continue;
      let result:Row|undefined;try{result=record(JSON.parse(block.text));}catch{continue;}
      if(!result)continue;
      if(message.toolName==='record_fact'){
        const args=record(calls.get(message.toolCallId));if(!args)continue;
        if(Array.isArray(result.results)&&Array.isArray(args.facts))result.results.forEach((r,i)=>{
          const row=record(r),fact=record((args.facts as unknown[])[i]);if(row?.fact_id&&!row.error&&fact)add(row,fact);
        });
        else if(result.fact_id&&!result.error&&!message.isError)add(result,args);
      }else if(!message.isError&&!result.error)visit(result);
    }
  }
  const out:EvidenceCheckpoint={version:1,requires_evidence_read:true,omitted,conditions:[...conditions.values()]};
  while(out.conditions.length>16||Buffer.byteLength(JSON.stringify(out))>EVIDENCE_CHECKPOINT_BYTES){out.conditions.shift();out.omitted++;}
  return out;
}

export function attachEvidenceCheckpoint(summary:string,checkpoint:EvidenceCheckpoint):string {
  return `${summary}\n\n[证据适用条件：宿主保留的结构化报告，非语义认证]\n${EVIDENCE_INTERPRETATION}\n${EVIDENCE_SUMMARY_RULE}\n以下记录不完整覆盖历史；缺失条件必须按原始引用重读，不能以未列出证明不存在。\n${JSON.stringify(checkpoint)}`;
}
