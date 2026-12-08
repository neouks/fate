import type {ContextEvent, CustomMessageEntryDraft} from '@earendil-works/pi-coding-agent';
import {createHash} from 'node:crypto';

export const HOST_BOUNDARY_SNAPSHOT = 'host_boundary_snapshot_v1';
export const BOUNDARY_CHECKPOINT_POLICY={maxUpdates:8,maxUpdateBytes:16*1024};
type Messages = ContextEvent['messages'];
type JSONValue=null|boolean|number|string|JSONValue[]|{[key:string]:JSONValue};
type BoundaryDetails={state:string;format?:'json-patch-v1'|'entity-updates-v2';kind?:'snapshot'|'delta';version?:string;base?:string};
type Update={path:string;current:JSONValue}|{path:string;removed:true}|{path:string;key:'id'|'ref';upsert:JSONValue[];remove:JSONValue[];order?:JSONValue[]};
const canonical=(value:JSONValue):JSONValue=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key]!)])):value;
const version=(state:string)=>createHash('sha256').update(state).digest('hex').slice(0,16);
const pointer=(key:string)=>key.replaceAll('~','~0').replaceAll('/','~1');
const isBoundary=(message:Messages[number])=>message.role==='custom'&&message.customType===HOST_BOUNDARY_SNAPSHOT;
function structured(state:string):JSONValue|undefined {
  try{const value=JSON.parse(state);if(value&&typeof value==='object'&&!Array.isArray(value))return canonical(value);}catch{/* Legacy text snapshots remain supported. */}
}
function identity(items:JSONValue[],key:'ref'|'id'){
 const ids=items.map(item=>item&&typeof item==='object'&&!Array.isArray(item)?item[key]:undefined);
 return ids.every(id=>typeof id==='string'||typeof id==='number')&&new Set(ids).size===ids.length?ids as JSONValue[]:undefined;
}
/** Full changed entities, never positional edits or partial entity field patches.
 * Non-entity arrays are replaced as a whole; ordering is explicit only if changed.
 */
function changes(before:JSONValue,after:JSONValue,path='',out:Update[]=[]):Update[] {
 if(JSON.stringify(before)===JSON.stringify(after))return out;
 if(Array.isArray(before)&&Array.isArray(after)){
  for(const key of ['ref','id'] as const){
   const oldIDs=identity(before,key),newIDs=identity(after,key);if(!oldIDs||!newIDs)continue;
   const old=new Map(oldIDs.map((id,i)=>[id,before[i]])),next=new Set(newIDs);
   out.push({path,key,upsert:after.filter((item,i)=>JSON.stringify(item)!==JSON.stringify(old.get(newIDs[i]!))),remove:oldIDs.filter(id=>!next.has(id)),
    ...(JSON.stringify(oldIDs)!==JSON.stringify(newIDs)?{order:newIDs}:{})});
   return out;
  }
 }else if(before&&after&&typeof before==='object'&&typeof after==='object'&&!Array.isArray(before)&&!Array.isArray(after)){
  // Small leaf objects are meaningful units (goal completion, scope, counts).
  if(path&&!Object.values(after).some(v=>v&&typeof v==='object')&&!Object.values(before).some(v=>v&&typeof v==='object')){
   out.push({path,current:after});return out;
  }
  for(const key of Object.keys(before))if(!Object.hasOwn(after,key))out.push({path:`${path}/${pointer(key)}`,removed:true});
  for(const key of Object.keys(after)){
   const next=`${path}/${pointer(key)}`;
   if(!Object.hasOwn(before,key))out.push({path:next,current:after[key]!});
   else changes(before[key]!,after[key]!,next,out);
  }
  return out;
 }
 out.push({path,current:after});return out;
}
const protocol='【宿主状态更新】snapshot 是完整当前状态，替代旧宿主状态；delta 的 updates 给出变化对象的完整最新值。path 是字段位置；current 完整替换该位置，removed 撤回字段；集合按 key 的稳定 ID 用 upsert 完整替换或新增对象、remove 移出当前集合，order 若有则为最新顺序。移出集合不等于删除证据或任务完成。空值是明确清空。仅更新宿主状态，不撤回用户消息或纠偏；证据仍须按引用核对。\n';
function snapshot(value:JSONValue):CustomMessageEntryDraft {
 const state=JSON.stringify(value),v=version(state);
 return {type:'custom_message',customType:HOST_BOUNDARY_SNAPSHOT,display:false,
  content:protocol+JSON.stringify({kind:'snapshot',version:v,state:value}),
  details:{state,format:'entity-updates-v2',kind:'snapshot',version:v} satisfies BoundaryDetails};
}

/** Append only: checkpoints bound the reasoning chain without rewriting a cached prefix.
 * Multiple source updates before this boundary naturally coalesce to the latest state.
 * User corrections and evidence events are separate transcript entries, never coalesced here.
 */
export function boundarySnapshot(messages: Messages, state: string): CustomMessageEntryDraft | undefined {
 const value=structured(state);
 if(value!==undefined){
  const full=snapshot(value),details=full.details as BoundaryDetails;
  let previous:BoundaryDetails|undefined,updates=0,bytes=0;
  for(const message of messages){
   if(!isBoundary(message)||message.role!=='custom')continue;
   const data=message.details as BoundaryDetails|undefined;
   if(data?.format!=='entity-updates-v2'){previous=undefined;updates=bytes=0;continue;}
   if(data.kind==='snapshot'){previous=data;updates=bytes=0;}
   else if(previous&&data.base===previous.version){previous=data;updates++;bytes+=Buffer.byteLength(String(message.content));}
   else {previous=undefined;updates=bytes=0;}
  }
  if(!previous)return full;
  if(previous.state===details.state)return;
  const old=structured(previous.state);if(old===undefined)return full;
  const content=protocol+JSON.stringify({kind:'delta',base:previous.version,version:details.version,updates:changes(old,value)});
  const size=Buffer.byteLength(content),fullSize=Buffer.byteLength(String(full.content));
  if(size>=fullSize||updates>=BOUNDARY_CHECKPOINT_POLICY.maxUpdates||bytes+size>=Math.max(fullSize,BOUNDARY_CHECKPOINT_POLICY.maxUpdateBytes))return full;
  return {...full,content,details:{...details,kind:'delta',base:previous.version}};
 }
 const previous = messages.findLast(isBoundary);
 if(previous?.role==='custom'&&(previous.details as BoundaryDetails|undefined)?.state===state)return;
 return {type:'custom_message',customType:HOST_BOUNDARY_SNAPSHOT,display:false,
  content:'【宿主状态更新】以下完整快照替代此前宿主状态；空快照仅撤回此前快照内提示及状态，不撤回用户消息或纠偏。\n'+(state||'（空）'),details:{state}};
}

/** Only compaction removes obsolete state entries. Normal requests retain their exact prefix. */
export function compactBoundarySnapshots(messages:Messages):Messages {
 const last=messages.findLastIndex(isBoundary);
 return messages.flatMap((message,index)=>{
  if(!isBoundary(message))return [message];
  if(index!==last)return [];
  const details=message.role==='custom'?message.details as BoundaryDetails|undefined:undefined;
  const value=details?.format?structured(details.state):undefined;
  if(value===undefined)return [message];
  const full=snapshot(value);
  return [{...message,content:full.content,details:full.details} as Messages[number]];
 });
}
