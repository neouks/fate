import type {Database} from './index.js';
import {acknowledgePlannerContext} from './planner-context.js';
import type {PlannerRoundSettlement} from './planner-rounds.js';

const EMPTY_ROUND_NOTICE_INTERVAL=3;

async function latestPlannerIntentID(db:Database,expID:number):Promise<string>{
  const {rows}=await db.query<{id:string}>(`SELECT id::text AS id FROM exploration_nodes
    WHERE exploration_id=$1 AND kind='intent' AND origin='planner' ORDER BY exploration_nodes.id DESC LIMIT 1`,[expID]);
  return rows[0]?.id??'0';
}

export async function pendingPlannerDispatchRound(db:Database,expID:number){
  const {rows:[round]}=await db.query<{turn_id:string}>(`SELECT turn_id FROM planner_display_rounds
    WHERE exploration_id=$1 AND dispatch_run_started_at IS NOT NULL AND dispatch_settled_at IS NULL`,[expID]);
  return round?.turn_id;
}

/** Caller holds the task execution lease. Acknowledgment and counting commit
 * together, including when this round is recovered after a restart. */
export async function settlePlannerDispatchRound(db:Database,taskID:number,expID:number,roundID:string,settlement?:PlannerRoundSettlement){
  if(settlement&&settlement.roundID!==roundID)throw new Error('规划结算回执归属不一致');
  const {rows:[task]}=await db.query(`SELECT status,paused,queued,execution_mode,auto_scenario,auto_finish_requested_at,deadline_at
    FROM tasks WHERE id=$1 AND exploration_id=$2 AND deleted_at IS NULL AND archived_at IS NULL FOR SHARE`,[taskID,expID]);
  if(!task)return;

  await db.query('SELECT pg_advisory_xact_lock($1)',[-expID]);
  const {rows:[round]}=await db.query<{intent_before:string;same_run:boolean}>(`SELECT
    r.dispatch_intent_before::text AS intent_before,r.dispatch_run_started_at IS NOT DISTINCT FROM t.first_run_at AS same_run
    FROM planner_display_rounds r JOIN tasks t ON t.exploration_id=r.exploration_id
    WHERE t.id=$1 AND r.turn_id=$2 AND r.dispatch_run_started_at IS NOT NULL AND r.dispatch_settled_at IS NULL`,[taskID,roundID]);
  if(!round)return;
  if(round.same_run&&settlement&&task.status==='running'&&(task.paused||task.queued||task.execution_mode!=='managed'))return;

  await db.query(`UPDATE planner_display_rounds SET dispatch_settled_at=clock_timestamp()
    WHERE exploration_id=$1 AND turn_id=$2`,[expID,roundID]);
  if(!round.same_run||!settlement)return;
  if(settlement.status==='completed'||settlement.status==='replayed'){
    await acknowledgePlannerContext(db,expID,roundID,settlement.contextIDs);
    await db.query(`UPDATE blackboard_wakeups SET acknowledged_at=now()
      WHERE exploration_id=$1 AND id=ANY($2::bigint[]) AND acknowledged_at IS NULL`,[expID,settlement.wakeupIDs]);
  }
  if(settlement.status==='replayed'||task.status!=='running'||task.auto_finish_requested_at||
    (task.deadline_at&&new Date(task.deadline_at as Date).getTime()<=Date.now()))return;
  const graph=db.exploration(expID);
  const counts=await graph.executionCounts();
  if(!task.auto_scenario&&(!counts.goals||counts.goalsSatisfied))return;

  const {rows:[previous]}=await db.query<{last_intent_id:string;rounds_without_intent:number}>(`
    SELECT p.last_intent_id::text AS last_intent_id,p.rounds_without_intent
    FROM planner_dispatch_progress p JOIN tasks t ON t.exploration_id=p.exploration_id
    WHERE t.id=$1 AND p.run_started_at=t.first_run_at`,[taskID]);
  const lastIntentID=await latestPlannerIntentID(db,expID);
  const emptyRounds=round.intent_before!==lastIntentID?0:
    previous?.last_intent_id===lastIntentID?previous.rounds_without_intent+1:1;

  await db.query(`INSERT INTO planner_dispatch_progress(exploration_id,run_started_at,last_round_id,last_intent_id,rounds_without_intent)
    SELECT exploration_id,first_run_at,$2,$3,$4 FROM tasks WHERE id=$1
    ON CONFLICT (exploration_id) DO UPDATE SET run_started_at=EXCLUDED.run_started_at,
      last_round_id=EXCLUDED.last_round_id,last_intent_id=EXCLUDED.last_intent_id,rounds_without_intent=EXCLUDED.rounds_without_intent`,
  [taskID,roundID,lastIntentID,emptyRounds]);
  if(emptyRounds>0&&emptyRounds%EMPTY_ROUND_NOTICE_INTERVAL===0){
    await graph.appendActivity({worker:'planner',kind:'status',summary:`连续 ${emptyRounds} 轮未新增意图，任务目标仍未完成。`,
      metadata:{turn_id:roundID,event_type:'planner_dispatch_stalled',rounds_without_intent:emptyRounds}});
  }
}
