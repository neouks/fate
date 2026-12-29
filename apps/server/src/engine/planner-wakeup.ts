import type {Database} from '../db/index.js';

export const PRIORITY_HINT_KIND='priority_hint';
export const MODEL_CHAIN_CHANGED='model_chain_changed';

export interface PlannerWakeup {
  id:number;node_id:number|null;kind:string;urgent:boolean;oldest_at:Date|string;
}
/** Window over the complete inbox before LIMIT, so urgent controls and
 * settlements behind an asset burst never wait for the coalescing deadline. */
export async function pendingPlannerWakeups(db:Database,expID:number){
  return (await db.query<PlannerWakeup & Record<string,unknown>>(`SELECT id,node_id,kind,
    bool_or(kind NOT IN ('assets_changed','finding_published','source_finding')) OVER() urgent,
    min(created_at) OVER() oldest_at
    FROM blackboard_wakeups WHERE exploration_id=$1 AND acknowledged_at IS NULL ORDER BY (kind=$2) DESC,(kind=$3) DESC,id LIMIT 50`,[expID,MODEL_CHAIN_CHANGED,PRIORITY_HINT_KIND])).rows;
}

export const PLANNER_EVENT_BATCH_MS=30_000;

export function plannerWakeupReady(events:PlannerWakeup[],opts:{now:number;running:number;hasControl:boolean;heartbeatDue:boolean;hasPendingChanges?:boolean}){
  if(opts.hasControl)return true;
  if(!events.length)return opts.heartbeatDue&&opts.hasPendingChanges===true;
  if(opts.heartbeatDue||events[0]!.urgent||opts.running===0)return true;
  // Original DB timestamp makes the bound survive restarts and new arrivals.
  return opts.now-new Date(events[0]!.oldest_at).getTime()>=PLANNER_EVENT_BATCH_MS;
}

/** One new durable message may bypass a previous failure backoff. The same
 * pending message must not turn a failing model into an unbounded retry loop. */
export function newPriorityHints(events:PlannerWakeup[],attempted:Set<number>){
 return events.filter(event=>(event.kind===PRIORITY_HINT_KIND||event.kind===MODEL_CHAIN_CHANGED)&&!attempted.has(Number(event.id)));
}
