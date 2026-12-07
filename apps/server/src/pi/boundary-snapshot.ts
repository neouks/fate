import type {ContextEvent, CustomMessageEntryDraft} from '@earendil-works/pi-coding-agent';
import {createHash} from 'node:crypto';

export const HOST_BOUNDARY_SNAPSHOT = 'host_boundary_snapshot_v1';
type Messages = ContextEvent['messages'];
type JSONValue=null|boolean|number|string|JSONValue[]|{[key:string]:JSONValue};
type Patch={op:'add'|'replace';path:string;value:JSONValue}|{op:'remove';path:string};
type BoundaryDetails={state:string;format?:'json-patch-v1';kind?:'snapshot'|'delta';version?:string;base?:string};
const canonical=(value:JSONValue):JSONValue=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key]!)])):value;
const version=(state:string)=>createHash('sha256').update(state).digest('hex').slice(0,16);
const pointer=(key:string)=>key.replaceAll('~','~0').replaceAll('/','~1');
const isBoundary=(message:Messages[number])=>message.role==='custom'&&message.customType===HOST_BOUNDARY_SNAPSHOT;
function structured(state:string):JSONValue|undefined {
  try{const value=JSON.parse(state);if(value&&typeof value==='object'&&!Array.isArray(value))return canonical(value);}catch{/* Legacy text snapshots remain supported. */}
}
/** RFC 6902 operations, in application order; array removals never shift later paths. */
function changes(before:JSONValue,after:JSONValue,path='',out:Patch[]=[]):Patch[] {
  if(JSON.stringify(before)===JSON.stringify(after))return out;
  if(Array.isArray(before)&&Array.isArray(after)){
    for(let i=0;i<Math.min(before.length,after.length);i++)changes(before[i]!,after[i]!,`${path}/${i}`,out);
    for(let i=before.length-1;i>=after.length;i--)out.push({op:'remove',path:`${path}/${i}`});
    for(let i=before.length;i<after.length;i++)out.push({op:'add',path:`${path}/-`,value:after[i]!});
  }else if(before&&after&&typeof before==='object'&&typeof after==='object'&&!Array.isArray(before)&&!Array.isArray(after)){
    for(const key of Object.keys(before))if(!Object.hasOwn(after,key))out.push({op:'remove',path:`${path}/${pointer(key)}`});
    for(const key of Object.keys(after)){
      const next=`${path}/${pointer(key)}`;
      if(!Object.hasOwn(before,key))out.push({op:'add',path:next,value:after[key]!});
      else changes(before[key]!,after[key]!,next,out);
    }
  }else out.push({op:'replace',path,value:after});
  return out;
}
const protocol='【宿主状态更新】优先于历史摘要；snapshot 替代旧宿主状态，delta 按 RFC 6902 应用于 base 版本，remove 明确撤回该字段。仅修改宿主状态，不撤回用户消息或纠偏；操作约束以请求前部当前版本为准。\n';
function snapshot(value:JSONValue):CustomMessageEntryDraft {
  const state=JSON.stringify(value),v=version(state);
  return {type:'custom_message',customType:HOST_BOUNDARY_SNAPSHOT,display:false,
    content:protocol+JSON.stringify({kind:'snapshot',version:v,state:value}),
    details:{state,format:'json-patch-v1',kind:'snapshot',version:v} satisfies BoundaryDetails};
}

/** Compare only the active PI projection: a compacted-away snapshot is not delivered context. */
export function boundarySnapshot(messages: Messages, state: string): CustomMessageEntryDraft | undefined {
  const value=structured(state);
  if(value!==undefined){
    const full=snapshot(value),details=full.details as BoundaryDetails;
    let previous:BoundaryDetails|undefined;
    // A retained delta without its baseline is not sufficient after compaction.
    for(const message of messages){
      if(!isBoundary(message)||message.role!=='custom')continue;
      const data=message.details as BoundaryDetails|undefined;
      if(data?.format!=='json-patch-v1'){previous=undefined;continue;}
      if(data.kind==='snapshot')previous=data;
      else previous=previous&&data.base===previous.version?data:undefined;
    }
    if(!previous)return full;
    if(previous.state===details.state)return;
    const old=structured(previous.state);
    if(old===undefined)return full;
    const content=protocol+JSON.stringify({kind:'delta',base:previous.version,version:details.version,patch:changes(old,value)});
    // Large replacements can be cheaper and clearer as a fresh baseline.
    if(Buffer.byteLength(content)>=Buffer.byteLength(String(full.content)))return full;
    return {...full,content,details:{...details,kind:'delta',base:previous.version}};
  }
  const previous = messages.findLast(message => message.role === 'custom' && message.customType === HOST_BOUNDARY_SNAPSHOT);
  if (previous?.role === 'custom' && (previous.details as {state?: string} | undefined)?.state === state) return;
  return {
    type: 'custom_message', customType: HOST_BOUNDARY_SNAPSHOT, display: false,
    content: '【宿主状态更新】以下完整快照替代此前宿主状态快照；空快照仅撤回此前快照内的提示及状态，不撤回用户消息或纠偏。操作约束与当前意图仍以请求前部的当前版本为准。\n' + (state || '（空）'),
    details: {state},
  };
}

/** Summary-only projection: the latest delta must be materialized before dropping
 * obsolete snapshots. Never rewrite the committed transcript or normal requests. */
export function compactBoundarySnapshots(messages:Messages):Messages {
  const last=messages.findLastIndex(isBoundary);
  return messages.flatMap((message,index)=>{
    if(!isBoundary(message))return [message];
    if(index!==last)return [];
    const details=message.role==='custom'?message.details as BoundaryDetails|undefined:undefined;
    const value=details?.format==='json-patch-v1'?structured(details.state):undefined;
    if(value===undefined)return [message];
    const full=snapshot(value);
    return [{...message,content:full.content,details:full.details} as Messages[number]];
  });
}
