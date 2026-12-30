import {isSteering,steeringTurnID} from './steering';
import type { Activity } from './types';

export type ConversationTurn = { key:string; user:boolean; steps:Activity[] };
export const turnID = (a:Activity) => isSteering(a) ? steeringTurnID(a) : a.turn_id ?? a.metadata?.turn_id;
export const streamKey = (a:Activity) => {
  const id=a.stream_id??a.metadata?.stream_id;
  return id ? `${id}:${a.channel??a.metadata?.channel??(a.kind==='thinking'?'thinking':'text')}` : undefined;
};
export function legacyReceiptStatus(a: Activity) {
  if (a.kind !== 'result' || !['main','mainagent'].includes(a.worker) || a.metadata?.event_type || a.metadata?.response || a.metadata?.worker_feedback ||
      a.stream_id || a.metadata?.stream_id || a.summary_truncated || a.detail_truncated ||
      (a.detail && a.detail !== a.summary)) return undefined;
  if (a.summary === '回复已停止') return 'stopped';
  if (a.summary === '回复完成') return 'completed';
}
export const isLifecycle = (a: Activity) => a.metadata?.event_type === 'lifecycle' || !!legacyReceiptStatus(a);

/** A host run can contain many pi messages and parallel tools. Never group across lanes. */
export function conversationTurns(items:Activity[]):ConversationTurn[] {
  const turns:ConversationTurn[]=[];
  const explicit=new Map<string,ConversationTurn>();
  const queued=new Map<string,number>();
  const legacy=new Map<string,ConversationTurn>();
  for(const a of items){
    if(a.kind==='usage')continue;
    // Retired initialization notice: older activity records stay hidden.
    if(a.kind==='status' && a.worker==='goals' &&
      (a.summary || a.detail || '').trim()==='目标初始化：同一会话提取约束、登记资产，再保存目标')continue;
    // Keep constraint fingerprints in the audit trail, not in the conversation UI.
    if(a.kind==='status' && /^本次模型上下文采用操作约束版本 [0-9a-f]{64}$/.test((a.summary || a.detail || '').trim()))continue;
    // Scheduling waits remain in the activity log but are not conversation content.
    if(a.kind==='status' && (a.metadata?.event_type==='resource_wait' ||
      /^(?:收尾规划)?正在等待执行资源(?:；尚未加载模型会话或连接 MCP)?[。.]?$/.test((a.summary || a.detail || '').trim())))continue;
    // The attached intent is the result of this Planner turn, not its session.
    const intent = a.worker==='planner' && a.metadata?.event_type==='planner_forced_dispatch' ? '' : a.intent_id??'';
    const lane=`${a.worker==='main'?'mainagent':a.worker}:${intent}:${a.main_seg??0}:${a.source_task_id??''}`;
    if(isSteering(a)&&!turnID(a)){
      turns.push({key:`steering:${a.source_task_id??''}:${a.seq}`,user:false,steps:[a]});continue;
    }
    if(!isSteering(a)&&(a.kind==='user'||a.kind==='intent')){
      const run=turnID(a);
      if(run&&a.metadata?.queued_input)queued.set(run,a.seq);
      turns.push({key:`user:${a.metadata?.queued_input?`queued:${a.seq}`:run??a.seq}`,user:true,steps:[a]});legacy.delete(lane);continue;
    }
    if(a.metadata?.worker_feedback || a.worker==='system'){
      turns.push({key:`notice:${a.seq}`,user:false,steps:[a]});continue;
    }
    const id=turnID(a);
    const key=id?`${lane}:${id}${queued.has(id)?':queued:'+queued.get(id):''}`:undefined;
    let turn=key?explicit.get(key):legacy.get(lane);
    if(!turn || (!id && (a.kind==='round'||a.metadata?.inherited))){
      turn={key:key??`legacy:${lane}:${a.seq}`,user:false,steps:[]};turns.push(turn);
      if(key)explicit.set(key,turn);
      legacy.set(lane,turn);
    }
    turn.steps.push(a);
    if(a.kind==='result')legacy.delete(lane);
  }
  return turns;
}

export type StreamSnapshot={worker:string;intent_id?:string;main_seg?:number;turn_id:string;stream_id:string;channel:'text'|'thinking';text:string;offset:number;text_start?:number;total_chars?:number;truncated?:boolean;ts:string;active:boolean};
export function withLiveStreams(items:Activity[], streams:StreamSnapshot[]):Activity[]{
  if (!streams.length) return items;
  const finalized = new Set<string>();
  for (const row of items) {
    const key = streamKey(row);
    if (key) finalized.add(key);
  }
  const live=streams.filter(s=>!finalized.has(`${s.stream_id}:${s.channel}`)).map((s,i):Activity=>({
    seq:-100000-i,worker:s.worker,intent_id:s.intent_id,main_seg:s.main_seg,ts:s.ts,
    turn_id:s.turn_id,stream_id:s.stream_id,channel:s.channel,kind:s.channel,
    summary:s.text,detail:s.text,streaming:s.active,
    detail_start:s.text_start,detail_total_chars:s.total_chars,detail_truncated:s.truncated,
  }));
  // Existing durable order is authoritative. A snapshot follows the records that
  // existed when its first fragment was emitted, not the newest final activity.
  if (!live.length) return items;
  const out=[...items];
  for (const item of live) {
    const time = Date.parse(item.ts);
    const at = out.findIndex(a => Date.parse(a.ts) > time);
    if (at < 0) out.push(item);
    else out.splice(at, 0, item);
  }
  return out;
}

function inSequence(rows: Activity[], previous = 0) {
  for (const row of rows) {
    if (!(row.seq > previous)) return false;
    previous = row.seq;
  }
  return true;
}

export function mergeConversationActivities(current:Activity[],incoming:Activity[]):Activity[]{
  // Ordered pages and new durable events need no map or sort. Pending sends,
  // repeated sequence numbers and out-of-order replay still use reconciliation.
  if (inSequence(current) && inSequence(incoming, current.at(-1)?.seq)) {
    return incoming.length ? current.concat(incoming) : current;
  }
  const confirmed = new Set<string>();
  const map = new Map<number, Activity>();
  for (const rows of [current, incoming]) {
    for (const row of rows) {
      if (row.seq > 0 && row.kind === 'user' && !isSteering(row)) {
        const id = turnID(row);
        if (id) confirmed.add(id);
      }
    }
  }
  for (const rows of [current, incoming]) {
    for (const row of rows) {
      if (row.seq < 0 && confirmed.has(turnID(row) ?? '')) continue;
      map.set(row.seq, row);
    }
  }
  return [...map.values()].sort((a,b)=>a.seq<0||b.seq<0?Date.parse(a.ts)-Date.parse(b.ts):a.seq-b.seq);
}
