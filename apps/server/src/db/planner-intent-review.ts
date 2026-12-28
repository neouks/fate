import { randomUUID } from "node:crypto";
import type { Database } from "./index.js";

export const PLANNER_INTENT_REVIEW_ROUNDS = 3;

type ReviewDecision = "confirmed" | "dismissed";
type PlannerIntentReview = {
  id: string;
  blocker: string;
  next_step: string;
  created_at: Date;
};
type PlannerIntentReviewDecision = PlannerIntentReview & {
  status: ReviewDecision;
  decided_at: Date;
};
type ReviewTask = {
  exploration_id: number | string;
  status: string;
  paused: boolean;
  queued: boolean;
  auto_scenario: string | null;
  auto_finish_requested_at: Date | null;
  execution_mode: string;
  goal_operator: "AND" | "OR";
};

const currentIntent = `COALESCE((SELECT max(n.id) FROM exploration_nodes n
  WHERE n.exploration_id=t.exploration_id AND n.kind='intent'),0)`;
const currentReview = `
  t.deleted_at IS NULL AND t.archived_at IS NULL
  AND t.status IN ('running','paused','queued','needs_attention')
  AND t.execution_mode='managed' AND t.auto_finish_requested_at IS NULL
  AND (t.paused OR t.deadline_at IS NULL OR t.deadline_at>clock_timestamp())
  AND t.first_run_at IS NOT DISTINCT FROM h.run_started_at
  AND h.last_intent_id=${currentIntent}
  AND (t.auto_scenario IS NOT NULL OR NOT task_goals_satisfied(t.exploration_id))`;

export async function latestTaskIntentID(db: Database, explorationID: number): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "SELECT n.id::text FROM exploration_nodes n WHERE n.exploration_id=$1 AND n.kind='intent' ORDER BY n.id DESC LIMIT 1",
    [explorationID],
  );
  return rows[0]?.id ?? "0";
}

async function lockReviewTask(db: Database, taskID: number) {
  const { rows } = await db.query<ReviewTask>(`
    SELECT exploration_id,status,paused,queued,auto_scenario,auto_finish_requested_at,execution_mode,goal_operator
    FROM tasks WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL FOR SHARE
  `, [taskID]);
  const task = rows[0];
  // Serialize with intent creation and goal updates, in task -> exploration order.
  if (task) await db.query("SELECT pg_advisory_xact_lock($1)", [-Number(task.exploration_id)]);
  return task;
}

async function describeReview(db: Database, task: ReviewTask, explorationID: number) {
  const exploration = db.exploration(explorationID);
  const counts = await exploration.executionCounts();
  if (!task.auto_scenario && (!counts.goals || counts.goalsSatisfied)) return null;

  const { rows: [work] } = await db.query<{
    open: number;
    running: number;
    active_id: string | null;
    last_id: string | null;
    last_state: string | null;
  }>(`
    SELECT active.*,last_intent.id AS last_id,last_intent.state AS last_state
    FROM (
      SELECT count(*) FILTER (WHERE state='open')::int AS open,
             count(*) FILTER (WHERE state='running')::int AS running,
             COALESCE(min(id) FILTER (WHERE state='running'),min(id) FILTER (WHERE state='open')) AS active_id
      FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent'
        AND state IN ('open','running') AND payload->>'cancelled_by_user' IS DISTINCT FROM 'true'
    ) active LEFT JOIN LATERAL (
      SELECT id,state FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent'
        AND state NOT IN ('open','running') ORDER BY id DESC LIMIT 1
    ) last_intent ON true
  `, [explorationID]);

  const progress = task.auto_scenario ? "" : `目标已达成 ${counts.met}/${counts.goals}（${task.goal_operator}）。`;
  if (work?.running) {
    return {
      blocker: `已有 ${work.running} 条意图运行中、${work.open} 条排队。${progress}`,
      nextStep: `查看现有意图 #${work.active_id} 的会话进度，等运行结果写回后核对已完成项和剩余验收项。`,
    };
  }
  if (work?.open) {
    const runnable = await exploration.hasOpenIntent();
    return {
      blocker: runnable
        ? `已有 ${work.open} 条意图排队，当前没有正在运行的 Worker。${progress}`
        : `有 ${work.open} 条未关闭意图，当前没有符合执行条件的排队项。${progress}`,
      nextStep: runnable
        ? `在任务对话中查看意图 #${work.active_id} 的派发状态，并检查任务和 Worker 的运行状态。`
        : `打开意图 #${work.active_id} 查看队列限制。由负责人核对该意图的范围与权限后决定保留还是关闭。`,
    };
  }

  const lastStates: Record<string, string> = {
    done: "已完成", blocked: "受阻", exhausted: "预算耗尽", stopped: "已停止", failed: "失败", paused: "已暂停",
  };
  const latestWork = work?.last_id && work.last_state
    ? `最近一条意图 #${work.last_id}（${lastStates[work.last_state] ?? work.last_state}）` : "";
  if (!task.auto_scenario) {
    const { rows: [goal] } = await db.query<{ id: string; title: string | null }>(`
      SELECT id,left(nullif(btrim(payload->>'text'),''),120) AS title
      FROM exploration_nodes WHERE exploration_id=$1 AND kind='goal' AND goal_display_state(id)<>'met'
      ORDER BY id LIMIT 1
    `, [explorationID]);
    const target = goal ? `目标 #${goal.id}${goal.title ? `「${goal.title}」` : ""}` : "尚未验收的目标";
    return {
      blocker: `当前没有可继续处理的意图。${progress}${target}尚未获得有效验收。${latestWork ? `${latestWork}。` : ""}`,
      nextStep: latestWork
        ? `对照${target}与${latestWork}的结束记录，核对已有结果能否作为验收依据，并标出缺少的证据或负责人需明确的条件。`
        : `请负责人核对${target}的验收标准和现有证据，补充缺失的验收条件或证据引用。`,
    };
  }
  return {
    blocker: latestWork
      ? `${latestWork}，目前没有排队或运行中的意图，也尚未提交收尾决定。`
      : "目前没有排队或运行中的意图，也没有可用于判断是否收尾的意图记录。",
    nextStep: latestWork
      ? `打开${latestWork}的结束记录并对照已登记结果，请负责人确认是否需要补充说明或可以收尾。`
      : "请负责人查看本任务已有材料，补充期望产出，或确认是否结束任务。",
  };
}

/** Persist review state independently from Planner's inbox acknowledgment. */
export async function recordPlannerIntentReviewRound(
  db: Database,
  taskID: number,
  explorationID: number,
  before: string,
): Promise<boolean> {
  return db.transaction(async tx => {
    const task = await lockReviewTask(tx, taskID);
    if (!task || Number(task.exploration_id) !== explorationID || task.status !== "running" ||
        task.paused || task.queued || task.execution_mode !== "managed" || task.auto_finish_requested_at) return false;

    const after = await latestTaskIntentID(tx, explorationID);
    const { rows: [state] } = await tx.query<{
      rounds_without_intent: number; proposal_id: string | null; same_run: boolean; last_intent_id: string;
    }>(`
      SELECT r.rounds_without_intent,r.proposal_id,
        r.run_started_at IS NOT DISTINCT FROM t.first_run_at AS same_run,r.last_intent_id
      FROM planner_intent_reviews r JOIN tasks t ON t.id=r.task_id WHERE t.id=$1
    `, [taskID]);
    const sameStreak = before === after && state?.same_run && state.last_intent_id === after;
    const rounds = before !== after ? 0 : sameStreak
      ? Math.min(state.rounds_without_intent + 1, PLANNER_INTENT_REVIEW_ROUNDS) : 1;
    let proposalID = sameStreak ? state.proposal_id : null;
    if (!sameStreak && state?.proposal_id) {
      await tx.query("UPDATE planner_intent_review_history SET status='expired' WHERE id=$1 AND status='pending'", [state.proposal_id]);
    }

    let created = false;
    if (rounds === PLANNER_INTENT_REVIEW_ROUNDS && !proposalID) {
      const review = await describeReview(tx, task, explorationID);
      if (review) {
        proposalID = randomUUID();
        await tx.query(`
          INSERT INTO planner_intent_review_history(id,task_id,last_intent_id,run_started_at,blocker,next_step,status,created_at)
          SELECT $2,t.id,$3,t.first_run_at,$4,$5,'pending',clock_timestamp() FROM tasks t WHERE t.id=$1
        `, [taskID, proposalID, after, `Planner 连续 ${PLANNER_INTENT_REVIEW_ROUNDS} 个完成轮次未新增意图。${review.blocker}`, review.nextStep]);
        created = true;
      }
    }

    await tx.query(`
      INSERT INTO planner_intent_reviews(task_id,last_intent_id,rounds_without_intent,run_started_at,proposal_id)
      SELECT t.id,$2,$3,t.first_run_at,$4 FROM tasks t WHERE t.id=$1
      ON CONFLICT (task_id) DO UPDATE SET last_intent_id=EXCLUDED.last_intent_id,
        rounds_without_intent=EXCLUDED.rounds_without_intent,run_started_at=EXCLUDED.run_started_at,proposal_id=EXCLUDED.proposal_id
    `, [taskID, after, rounds, proposalID]);
    return created;
  });
}

/** Best-effort post-commit bookkeeping. Call only after the round's inbox acknowledgment commits. */
export async function savePlannerIntentReview(
  db: Database,
  taskID: number,
  explorationID: number,
  before: string | null,
  assertAuthority: (tx: Database) => Promise<void>,
): Promise<"created" | "unchanged" | "unavailable"> {
  if (before === null) return "unavailable";
  try {
    const created = await db.transaction(async tx => {
      await tx.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='1500ms'");
      await assertAuthority(tx);
      return recordPlannerIntentReviewRound(tx, taskID, explorationID, before);
    });
    return created ? "created" : "unchanged";
  } catch {
    return "unavailable";
  }
}

export async function pendingPlannerIntentReview(db: Database, taskID: number): Promise<PlannerIntentReview | null> {
  const { rows } = await db.query<PlannerIntentReview>(`
    SELECT h.id,h.blocker,h.next_step,h.created_at
    FROM planner_intent_reviews r JOIN planner_intent_review_history h ON h.id=r.proposal_id
    JOIN tasks t ON t.id=r.task_id WHERE t.id=$1 AND h.status='pending' AND ${currentReview}
  `, [taskID]);
  return rows[0] ?? null;
}

export async function listPlannerIntentReviewDecisions(db: Database, taskID: number): Promise<PlannerIntentReviewDecision[]> {
  const { rows } = await db.query<PlannerIntentReviewDecision>(`
    SELECT id,blocker,next_step,status,created_at,decided_at
    FROM planner_intent_review_history WHERE task_id=$1 AND status IN ('confirmed','dismissed')
    ORDER BY created_at DESC,id LIMIT 20
  `, [taskID]);
  return rows;
}

export async function decidePlannerIntentReview(db: Database, taskID: number, id: string, decision: ReviewDecision) {
  return db.transaction(async tx => {
    if (!await lockReviewTask(tx, taskID)) return false;
    // Only write to the review history. An identical retry acknowledges the saved decision.
    const result = await tx.query(`
      UPDATE planner_intent_review_history h
      SET status=$3,decided_at=COALESCE(decided_at,clock_timestamp())
      FROM tasks t
      WHERE t.id=$1 AND h.task_id=t.id AND h.id=$2
        AND (h.status=$3 OR (h.status='pending' AND ${currentReview}
          AND EXISTS (SELECT 1 FROM planner_intent_reviews r WHERE r.task_id=t.id AND r.proposal_id=h.id)))
    `, [taskID, id, decision]);
    return result.rowCount === 1;
  });
}
