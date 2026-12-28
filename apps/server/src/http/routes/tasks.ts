import {taskStorageReader} from '../../db/task-storage.js';
import {replaceTaskModelChain} from '../../db/task-model-chain.js';
import {PAUSE_CONFIRM_MS} from '../../engine/pause-control.js';
import {parseTaskGateMode} from '../../safety/task-gate-policy.js';
import {registerHumanInputRoutes} from './human-input.js';
import { decidePlannerIntentReview, listPlannerIntentReviewDecisions, pendingPlannerIntentReview } from '../../db/planner-intent-review.js';
import {registerGoalAcceptanceRoutes} from './goal-acceptance.js';
import {taskListUsage} from '../../db/usage-ledger.js';
import {pendingHumanInputTaskIDs} from '../../db/human-input.js';
import {requireTaskGoal} from "../../agent/task-goal.js";
import {autoTargetScope,parseAutoScenario,parseReportSeverities} from '../../agent/task-scenario.js';
import { taskProfiles } from "../../db/task-profiles.js";
import {assetContextCTE} from '../../db/asset-query.js';
import {readAssetRefPage} from '../../db/graph-browse.js';
import {registerOperationRoutes} from './operations.js';
import {executionSnapshot,executionSnapshots} from '../../engine/coordinator.js';
import {prepareAttachments,validateAttachmentRefs} from "../../evidence/attachments.js";
import {resolveChatMentions,searchChatMentions} from '../../evidence/chat-mentions.js';
// 任务路由：CRUD + 生命周期（start/pause/resume/stop|finish|control/delete）+ 意图控制 + 主对话。
// 生命周期约定（对齐 Go manager/engine 分层）：tasks 表状态先落库，再驱动 engine；
// engine 侧未运行（无运行时）时引擎调用静默跳过，DB 状态仍是唯一真源。

import type { FastifyInstance } from "fastify";
import type { Task } from "../../db/tasks.js";
import { TASK_DISPLAY_STATUS,parseGoalOperator } from "../../db/tasks.js";
import { IntentStateConflictError } from "../../db/exploration.js";

/** 列表/详情 DTO：在 store Task 之上补前端仪表盘需要的聚合位（goals/counts 在详情填充）。 */
function taskDTO(t: Task): Record<string, unknown> {
  const out: Record<string, unknown> = { ...t, id: String(t.id) };
  if (t.created_at) out["created_unix"] = Math.floor(new Date(t.created_at).getTime() / 1000);
  if (t.completed_at) out["completed_unix"] = Math.floor(new Date(t.completed_at).getTime() / 1000);
  const related = (t as unknown as { source_task_ids?: unknown }).source_task_ids;
  if (Array.isArray(related)) out["source_task_ids"] = related.map(String);
  return out;
}

/** 引擎调用包装：任务未在引擎中运行（mustRt 抛错）→ no-op。 */
async function engineNoop(p: unknown): Promise<void> {
  await Promise.resolve(p).catch(() => undefined);
}

const DISPLAY_STATE_COLUMNS = `task_display_status(id) AS status, task_display_reason(id) AS status_reason,
  EXISTS(SELECT 1 FROM runtime_task_commands c WHERE c.task_id=tasks.id AND c.command='pause'
    AND c.status='pending' AND c.requested_at<=now()-interval '${PAUSE_CONFIRM_MS} milliseconds') AS pause_overdue,
  (SELECT min(dep.id) FROM task_relations r JOIN tasks dep ON dep.id=r.task_id
   WHERE r.source_task_id=tasks.id AND dep.deleted_at IS NULL AND dep.archived_at IS NULL) AS archive_blocker`;

export function registerTaskRoutes(app: FastifyInstance): void {
  registerOperationRoutes(app);
  registerHumanInputRoutes(app);
  registerGoalAcceptanceRoutes(app);
  const tasks = () => app.db.tasks();
  const readStorage=taskStorageReader(app.db,app.dataDir);
  const serializeTask = async (task: Task, batch?:{states:Map<number,Record<string,unknown>>;snapshot:Awaited<ReturnType<typeof executionSnapshots>>}) => {
    const dto = taskDTO(task);
    const statusRow=batch?batch.states.get(task.id):(await app.db.query(`SELECT ${DISPLAY_STATE_COLUMNS} FROM tasks WHERE id=$1`,[task.id])).rows[0];
    dto.status=statusRow?.status??task.status;
    dto.status_reason=statusRow?.status_reason??'';
    dto.execution_status=dto.status;
    dto.pause_pending=dto.status==='pausing';
    dto.pause_overdue=dto.pause_pending&&statusRow?.pause_overdue===true;
    if(dto.pause_overdue)dto.execution_status='stop_unconfirmed';
    dto.paused=dto.status==='paused';
    if(!batch&&(dto.paused||dto.pause_pending)){
      const pending=await app.db.query(`SELECT DISTINCT intent_id FROM worker_operations
        WHERE task_id=$1 AND status='uncertain' ORDER BY intent_id LIMIT 10`,[task.id]);
      dto.unconfirmed_workers=pending.rows.map(row=>String(row.intent_id));
    }
    dto.queued=dto.status==='queued';
    if (statusRow?.archive_blocker != null) dto.archive_blocked_by_task_id = String(statusRow.archive_blocker);
    dto.scheduling=batch?batch.snapshot(task.id):await executionSnapshot(app.db,task.id);
    dto.in_flight=(dto.scheduling as {task_active:number}).task_active;
    const occupancy=dto.scheduling as {task_active:number;ready:number;planning:number};
    dto.engine_mode=dto.status==='paused'||dto.status==='pausing'?'paused':occupancy.task_active+occupancy.ready+occupancy.planning>0?'exploring':'idle';
    return dto;
  };

  // ─── 列表与创建 ────────────────────────────────────────────────────────────

  app.get("/api/tasks", async (req,reply) => {
    const q=req.query as Record<string,string|undefined>;
    if(['page','page_size'].some(k=>q[k]!==undefined&&(!Number.isSafeInteger(Number(q[k]))||Number(q[k])<1))||
      (q.category!==undefined&&!['all','uncategorized'].includes(q.category)&&(!Number.isSafeInteger(Number(q.category))||Number(q.category)<1)))
      return reply.code(400).send({error:'无效的分页或分类参数'});
    const paged=Object.keys(q).some(k=>['page','page_size','q','status','category','sort','direction','recent'].includes(k));
    const result=paged?await tasks().listTasksPage({page:Math.max(1,Number(q.page)||1),pageSize:Math.min(100,Math.max(1,Number(q.page_size)||20)),q:q.q,status:q.status,category:q.category,sort:q.sort,direction:q.direction,recent:q.recent==='true'},readStorage):{tasks:await tasks().listTasks()};
    const list=result.tasks,ids=list.map(t=>t.id);
    // 派生位聚合：findings 四档 / goals 进度 / 在跑 / 最近活动 / 任务级 token。
    const [snapshot,stateRows,activeSetting,agg,tokenRows,pendingInputTasks]=await Promise.all([
      executionSnapshots(app.db),
      app.db.query(`SELECT id,${DISPLAY_STATE_COLUMNS} FROM tasks WHERE id=ANY($1::bigint[])`,[ids]),
      app.db.platform().getSetting("active_task"),
      app.db.query(
      `SELECT t.id,
              COALESCE((SELECT json_build_object('critical',count(*) FILTER (WHERE f.severity='critical'),'high',count(*) FILTER (WHERE f.severity='high'),'medium',count(*) FILTER (WHERE f.severity='medium'),'low',count(*) FILTER (WHERE f.severity='low'))
                 FROM findings f WHERE f.task_id=t.id),'{"critical":0,"high":0,"medium":0,"low":0}'::json) findings,
              (SELECT json_build_object('total',total,'met',met) FROM task_goal_progress(t.exploration_id)) goals,
              COALESCE((SELECT count(*) FROM engine_worker_slots s JOIN engine_task_leases l ON l.task_id=s.task_id AND l.token=s.token WHERE s.task_id=t.id AND s.phase='running' AND l.expires_at>now()),0) in_flight,
              EXTRACT(EPOCH FROM COALESCE((SELECT max(a.created_at) FROM activity a WHERE a.exploration_id=t.exploration_id), t.created_at))::bigint last_activity_unix
       FROM tasks t WHERE t.id=ANY($1::bigint[])`,[ids]),
      taskListUsage(app.db,ids),
      pendingHumanInputTaskIDs(app.db,ids),
    ]);
    const states=new Map(stateRows.rows.map(r=>[Number(r.id),r]));
    const active=activeSetting??"";
    const aggRows = new Map<number, Record<string, unknown>>();
    for (const r of agg.rows) aggRows.set(Number(r["id"]), r);
    const items=[];
    for(const t of list){
        const dto = await serializeTask(t,{snapshot,states});
        dto["awaiting_user_input"] = pendingInputTasks.has(t.id);
        const a = aggRows.get(Number(t.id));
        if (a) {
          dto["findings"] = a["findings"];
          dto["goals_total"] = ((a["goals"] as { total?: number }) ?? {}).total ?? 0;
          dto["goals_met"] = ((a["goals"] as { met?: number }) ?? {}).met ?? 0;
          dto["in_flight"] = Number(a["in_flight"] ?? 0);
          dto["last_activity_unix"] = Number(a["last_activity_unix"] ?? 0);
          dto["tokens"] = tokenRows.get(t.id)??{input_tokens:0,output_tokens:0,cache_read_tokens:0,cache_write_tokens:0,usage_complete:true,version:'usage-v2'};
        }
        items.push(dto);
    }
    return {...result,tasks:items,active};
  });

  app.get('/api/tasks/storage',async(req,reply)=>{
    const {ids} = req.query as {ids?:string};
    const parts=typeof ids==='string'?ids.split(','):[];
    if(!parts.length||parts.length>100||parts.some(id=>!/^[1-9]\d*$/.test(id)||!Number.isSafeInteger(Number(id))))
      return reply.code(400).send({error:'请提供 1 至 100 个有效任务编号'});
    return readStorage(parts.map(Number));
  });

  app.get('/api/tasks/summary',async()=>{
    const rows=(await app.db.query(`SELECT ${TASK_DISPLAY_STATUS} status,count(*) n FROM tasks WHERE deleted_at IS NULL AND archived_at IS NULL GROUP BY 1`)).rows;
    const by_status=Object.fromEntries(rows.map(r=>[String(r.status),Number(r.n)]));
    return {total:rows.reduce((n,r)=>n+Number(r.n),0),by_status};
  });

  app.post("/api/tasks", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const autoScenario=parseAutoScenario(b.auto_scenario);
    const targetAddress=typeof b.target_address==='string'?b.target_address.trim():'';
    if(autoScenario)autoTargetScope(targetAddress);
    const reportSeverities=parseReportSeverities(b.report_severities);
    const description = autoScenario ? `目标地址：${targetAddress}` : typeof b["description"] === "string" && b["description"].trim() !== "" ? b["description"] : "未命名任务";
    let goal: string;
    try { goal = autoScenario ? '' : requireTaskGoal(b["goal"]); } catch (error) { return reply.code(400).send({error:(error as Error).message,code:"TASK_GOAL_REQUIRED"}); }
    const sourceTaskIDs = Array.isArray(b["source_task_ids"])
      ? b["source_task_ids"].map((v) => Number(v)).filter((n) => Number.isInteger(n))
      : [];
    const llmProfileIDs = Array.isArray(b["llm_profile_ids"])
      ? b["llm_profile_ids"].map((v) => Number(v)).filter((n) => Number.isInteger(n))
      : [];
    const task = await tasks().createTaskWithOptions(description, goal, {
      initializeGoals:!autoScenario,
      autoScenario,targetAddress,reportSeverities,
      goalOperator: b.goal_operator === undefined ? "AND" : parseGoalOperator(b.goal_operator),
      name: autoScenario?targetAddress:typeof b["name"] === "string" ? b["name"].trim() : "",
      categoryID: b["category_id"] === null || b["category_id"] === undefined ? null : Number(b["category_id"]) || null,
      sourceTaskIDs,
      assetIDs: Array.isArray(b.asset_ids) ? b.asset_ids.map(Number) : undefined,
      companyIDs: Array.isArray(b.company_ids) ? b.company_ids.map(Number) : undefined,
      seedFirstIntent: !autoScenario && b.seed_first_intent === true,
      commandGateMode:parseTaskGateMode(b.command_gate_mode),
      executionMode: !autoScenario && b.execution_mode === 'manual' ? 'manual' : 'managed',
      llmProfileIDs,
      timeoutSeconds: Math.max(0, Number(b["timeout_seconds"]) || 0),
      planHeartbeatSeconds: Math.max(0, Number(b["plan_heartbeat_seconds"]) || 0),
      coverageEnabled: b["coverage_enabled"] === undefined ? true : b["coverage_enabled"] !== false,
    });
    // 状态先落库（running），再后台跑 goals 分解 + 引擎循环；分解失败由引擎以活动事件记录。
    await app.engine.admitTask(task.id, autoScenario?{}:{ decompose: { description } });
    return reply.code(201).send(await serializeTask((await tasks().getTask(task.id))!));
  });

  app.get("/api/tasks/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const task = await tasks().getTask(id);
    if (!task) return reply.code(404).send({ error: "task not found" });
    const s = app.db.exploration(task.exploration_id);
    const [goals, counts, coverage, modelChain, plannerReview, plannerReviewHistory] = await Promise.all([
      app.db.query("SELECT id,payload,goal_display_state(id) state FROM exploration_nodes WHERE exploration_id=$1 AND kind='goal' ORDER BY id LIMIT 500",[task.exploration_id]).then(r=>r.rows),
      s.executionCounts(),
      app.db.taskScope().taskCoverage(id, task.exploration_id).catch(() => null),
      app.db.query('SELECT profile_id FROM task_llm_profiles WHERE task_id=$1 ORDER BY position', [id]),
      pendingPlannerIntentReview(app.db, id).catch(error => {
        req.log.warn({ err: error, taskID: id }, 'Failed to load pending Planner review');
        return null;
      }),
      listPlannerIntentReviewDecisions(app.db, id).catch(error => {
        req.log.warn({ err: error, taskID: id }, 'Failed to load Planner review history');
        return [];
      }),
    ]);
    return {
      ...await serializeTask(task),
      llm_profile_ids: modelChain.rows.map((row) => Number(row.profile_id)),
      planner_intent_review: plannerReview,
      planner_intent_review_history: plannerReviewHistory,
      goals: goals.map((g) => ({ id: g.id, text: (g.payload as Record<string,unknown>)["text"] ?? "", vulnclass: (g.payload as Record<string,unknown>)["vulnclass"] ?? "", state: g.state })),
      counts,goals_total:counts.goals,goals_met:counts.met,
      coverage: coverage ?? { enabled: false, scope_rows: 0, denominator: 0, tested: 0, pct: null, by_type: [] },
    };
  });

  app.post("/api/tasks/:id/planner-intent-review/:proposalID", async (req, reply) => {
    const { id, proposalID } = req.params as { id: string; proposalID: string };
    const taskID = Number(id);
    const { decision } = (req.body ?? {}) as { decision?: unknown };
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(taskID) || taskID < 1 ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(proposalID) ||
        (decision !== "confirmed" && decision !== "dismissed")) {
      return reply.code(400).send({ error: "无效的复核意图或操作" });
    }
    if (!await decidePlannerIntentReview(app.db, taskID, proposalID, decision)) {
      return reply.code(409).send({ error: "该复核意图已处理或已失效" });
    }
    return { status: decision };
  });

  // PATCH /api/tasks/:id — 名称/置顶等元数据。
  app.patch("/api/tasks/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const task = await tasks().getTask(id);
    if (!task) return reply.code(404).send({ error: "task not found" });
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b["name"] === "string") {
      await app.db.query(`UPDATE tasks SET name=$2 WHERE id=$1`, [id, b["name"]]);
    }
    if (typeof b["pinned"] === "boolean") {
      await app.db.query(`UPDATE tasks SET pinned_at=$2 WHERE id=$1`, [id, b["pinned"] ? new Date() : null]);
    }
    return serializeTask((await tasks().getTask(id))!);
  });

  // ─── 生命周期 ──────────────────────────────────────────────────────────────

  async function startTask(id: number): Promise<Record<string, unknown>> {
    const task = await tasks().getTask(id);
    if (!task) throw Object.assign(new Error("task not found"), { statusCode: 404 });
    await app.engine.admitTask(id);
    const after=await tasks().getTask(id);
    return after?serializeTask(after):{id};
  }

  async function pauseTask(id: number): Promise<Record<string, unknown>> {
    try {
      await app.db.control().tasks().applyTaskPause(id); // 原子：paused=true + 出队；不可暂停（终态/已暂停）→ 409
    } catch (err) {
      throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), { statusCode: 409 });
    }
    const result=await app.engine.pause(id);
    const after=await tasks().getTask(id);
    return {...(after?await serializeTask(after):{id}),command_id:result.command_id};
  }

  async function resumeTask(id: number): Promise<Record<string, unknown>> {
    await app.engine.resume(id);
    const after=await tasks().getTask(id);
    return after?serializeTask(after):{id};
  }

  async function stopTask(id: number): Promise<Record<string, unknown>> {
    const task = await tasks().getTask(id);
    if (!task) throw Object.assign(new Error("task not found"), { statusCode: 404 });
    await app.engine.stop(id); // only acknowledge local exit; remote ownership is checked below
    // Explicit finish is success only with valid proofs; otherwise it stays pending human handling.
    const status = await tasks().finishManually(id);
    if (!status) throw Object.assign(new Error("task not found"), { statusCode: 404 });
    return serializeTask((await tasks().getTask(id))!);
  }

  app.post("/api/tasks/:id/start", async (req) => startTask(Number((req.params as { id: string }).id)));
  app.post("/api/tasks/:id/pause", async (req) => pauseTask(Number((req.params as { id: string }).id)));
  app.post("/api/tasks/:id/resume", async (req) => resumeTask(Number((req.params as { id: string }).id)));
  app.post("/api/tasks/:id/stop", async (req) => stopTask(Number((req.params as { id: string }).id)));

  app.patch('/api/tasks/:id/status',async(req,reply)=>{
    const id=Number((req.params as {id:string}).id);
    const status=(req.body as {status?:unknown}|null)?.status;
    if(!Number.isSafeInteger(id)||id<1||typeof status!=='string')return reply.code(400).send({error:'需要有效任务 ID 和状态'});
    await app.engine.changeTaskStatus(id,status);
    return serializeTask((await tasks().getTask(id))!);
  });

  // POST /api/tasks/:id/control — 前端现有契约（action=pause|resume|finish）。
  app.post("/api/tasks/:id/control", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const action = (req.body as { action?: unknown })?.["action"];
    if (action !== "pause" && action !== "resume" && action !== "finish") {
      return reply.code(400).send({ error: "action must be pause|resume|finish" });
    }
    let lifecycle:Record<string,unknown>|undefined;
    if (action === "pause") lifecycle=await pauseTask(id);
    else if (action === "resume") lifecycle=await resumeTask(id);
    else await stopTask(id);
    const t = await tasks().getTask(id);
    return {...(t?await serializeTask(t):{id}),...(lifecycle?.command_id===undefined?{}:{command_id:lifecycle.command_id})};
  });

  app.delete("/api/tasks/:id", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!await tasks().getTask(id)) return reply.code(404).send({ error: "task not found" });
    const deleteRecordings=(req.body as {delete_llm_records?:unknown}|undefined)?.delete_llm_records===true;
    await engineNoop(app.engine.stop(id));
    const llmRecordsDeleted = await app.db.transaction(async tx => {
      const result = await tx.query("UPDATE tasks SET deleted_at=now() WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL", [id]);
      if (!result.rowCount) return null;
      if (!deleteRecordings) return 0;
      return (await tx.query("DELETE FROM llm_recordings r USING llm_request_attempts a WHERE r.audit_id=a.id AND a.task_id=$1", [id])).rowCount ?? 0;
    });
    if (llmRecordsDeleted === null) return reply.code(404).send({ error: "task not found" });
    return { ok: true, id, llm_records_deleted:llmRecordsDeleted };
  });

  // POST /api/active — 当前打开的任务 id（前端任务页切换用）。
  app.post("/api/active", async (req, reply) => {
    const id = Number((req.body as { id?: unknown })?.["id"]);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: "bad task id" });
    const task = await tasks().getTask(id);
    if (!task) return reply.code(404).send({ error: "task not found" });
    await app.db.platform().setSetting("active_task", String(id));
    return { active: String(id) };
  });

  // ─── 意图控制 ──────────────────────────────────────────────────────────────

  async function taskExploration(taskID: number): Promise<number> {
    const task = await tasks().getTask(taskID);
    if (!task) throw Object.assign(new Error("task not found"), { statusCode: 404 });
    return task.exploration_id;
  }

  for (const action of ['pause','resume','cancel'] as const) {
    app.post(`/api/tasks/:id/intents/:intentID/${action}`, async req => {
      const p = req.params as {id:string;intentID:string};
      return app.engine.controlIntent(Number(p.id),Number(p.intentID),action,String((req.body as {reason?:string})?.reason ?? ''));
    });
  }

  // Live Worker input uses PI steering; it never resumes or creates an intent.
  app.post("/api/tasks/:id/intents/:intentID/messages", async (req, reply) => {
    const p=req.params as {id:string;intentID:string},taskID=Number(p.id),intentID=Number(p.intentID);
    const message=(req.body as {message?:unknown}|null)?.message;
    if(!Number.isSafeInteger(taskID)||taskID<1||!Number.isSafeInteger(intentID)||intentID<1||typeof message!=='string'||!message.trim()||Array.from(message).length>4000)
      return reply.code(400).send({error:'需要有效任务、意图和 1–4000 字符的消息'});
    const task=await tasks().getTask(taskID);
    if(!task)return reply.code(404).send({error:'任务不存在'});
    if(task.paused||task.queued||task.status!=='running')return reply.code(409).send({error:'任务暂停、排队或结束时不能发送 Worker 消息'});
    const node=await app.db.exploration(task.exploration_id).getNode(intentID);
    if(!node||node.kind!=='intent')return reply.code(404).send({error:'当前任务中不存在此意图'});
    return reply.code(202).send(await app.engine.steerWork(taskID,intentID,message,'user'));
  });

  app.get("/api/tasks/:id/worker-queue", async (req) => {
    const taskID = Number((req.params as { id: string }).id);
    const expID = await taskExploration(taskID);
    const q = await app.db.exploration(expID).workerQueue();
    return {
      scheduling:await executionSnapshot(app.db,taskID),
      items: q.items.map((n) => ({ ...n, id: String(n.id),execution_phase:q.executionMode==='manual'?(n.payload.dispatch_requested?'ready':'pending_dispatch'):n.payload.dispatch_requested?'ready':'awaiting_planner' })),
      version: q.version,
      manual: q.manual,
      execution_mode: q.executionMode,
    };
  });

  app.post("/api/tasks/:id/worker-queue/move", async (req, reply) => {
    const taskID = Number((req.params as { id: string }).id);
    const expID = await taskExploration(taskID);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const id = Number(b["id"]);
    const before = b["before_id"] === null || b["before_id"] === undefined ? null : Number(b["before_id"]);
    const version = Number(b["version"]) || 0;
    try {
      const q = await app.db.exploration(expID).moveWorker(id, before, version);
      return { items: q.items, version: q.version, manual: q.manual, execution_mode: q.executionMode };
    } catch (err) {
      if (err instanceof IntentStateConflictError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  // Main chat never starts the task scheduler implicitly.
  const chat = async (taskID: number, body: Record<string, unknown>) => {
    const segment = body["seg"] === undefined ? 0 : Number(body["seg"]);
    if (!Number.isSafeInteger(segment) || segment < 0) throw Object.assign(new Error("无效会话分段"), { statusCode: 400 });
    const expID = await taskExploration(taskID);
    if (segment > 0) {
      const exists = await app.db.query(`SELECT 1 FROM main_sessions WHERE exploration_id=$1 AND seq=$2`, [expID, segment]);
      if (!exists.rowCount) throw Object.assign(new Error("会话不存在"), { statusCode: 404 });
    }
    const message = typeof body["message"] === "string" ? body["message"] : "";
    if (!message.trim() && !(Array.isArray(body["attachments"]) && body["attachments"].length)) throw Object.assign(new Error("message 不能为空"), { statusCode: 400 });
    // Keep only stored references while the host queues this session. Reading
    // image bytes/base64 before admission multiplied memory by queued chats.
    const uploadedRefs=body["attachments"];
    await validateAttachmentRefs(app.db,taskID,uploadedRefs);
    await resolveChatMentions(app.db,taskID,expID,message);
    const requestID=body["request_id"];
    if(requestID!==undefined&&(typeof requestID!=="string"||!/^[-a-zA-Z0-9:]{1,120}$/.test(requestID)))throw Object.assign(new Error("request_id 无效"),{statusCode:400});
    return { reply: await app.engine.mainChat(taskID,message,segment,async()=>{
      const fresh=await resolveChatMentions(app.db,taskID,expID,message);
      const refs=[...new Map([...(Array.isArray(uploadedRefs)?uploadedRefs:[]),...fresh.attachments].map(ref=>[ref?.path,ref])).values()];
      const prepared=await prepareAttachments(app.db,app.dataDir,taskID,refs);
      return {...prepared,text:[fresh.text,prepared.text].filter(Boolean).join('\n\n')};
    },requestID as string|undefined), mode: "main" };
  };
  app.post("/api/tasks/:id/chat", async (req) => chat(Number((req.params as { id: string }).id), (req.body ?? {}) as Record<string, unknown>));
  app.post("/api/chat", async (req) => {
    const taskID = Number((req.query as Record<string, unknown>)["task"]);
    if (!Number.isSafeInteger(taskID) || taskID <= 0) throw Object.assign(new Error("缺少或无效的 task 查询参数"), { statusCode: 400 });
    return chat(taskID, (req.body ?? {}) as Record<string, unknown>);
  });
  app.post("/api/tasks/:id/chat/stop", async (req) => {
    const taskID = Number((req.params as { id: string }).id);
    await taskExploration(taskID);
    await app.engine.stopMainChat(taskID);
    const pending=!!(await app.db.query("SELECT 1 FROM runtime_session_leases WHERE key LIKE $1 AND expires_at>now()",[`main:${taskID}:%`])).rowCount;
    return { ok: true, status: pending?'waiting_for_executor':'stopped' };
  });
  app.post("/api/tasks/:id/chat/steer", async (req,reply) => {
    const taskID=Number((req.params as {id:string}).id);
    await taskExploration(taskID);
    const body=(req.body??{}) as {seg?:unknown;message?:unknown};
    const segment=Number(body.seg??0);
    if(!Number.isSafeInteger(segment)||segment<0||typeof body.message!=='string'||!body.message.trim()||Array.from(body.message).length>4000)
      return reply.code(400).send({error:'需要有效会话分段和 1–4000 字符的纠偏消息'});
    return reply.code(202).send(await app.engine.steerMainChat(taskID,segment,body.message));
  });
  app.get("/api/tasks/:id/chat/status", async (req) => {
    const taskID = Number((req.params as { id: string }).id);
    await taskExploration(taskID);
    return { running: app.engine.mainChatRunning(taskID)||!!(await app.db.query("SELECT 1 FROM runtime_session_leases WHERE key LIKE $1 AND expires_at>now()",[`main:${taskID}:%`])).rowCount };
  });

  // Current-task records only; resolving a selected reference repeats ownership checks on send.
  app.get("/api/chat/mentions", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const taskID = Number(q["task"]);
    if (!Number.isInteger(taskID) || taskID <= 0) return reply.code(400).send({ error: "缺少或无效的 task 查询参数" });
    const expID = await taskExploration(taskID);
    const kind = typeof q["kind"] === "string" ? q["kind"] : "";
    const needle = typeof q["q"] === "string" ? q["q"].trim().slice(0,200) : "";
    const offset = Number(q["cursor"]??0);
    if(!Number.isSafeInteger(offset)||offset<0||offset>10000)return reply.code(400).send({error:'无效分页游标'});
    return searchChatMentions(app.db,taskID,expID,kind,needle,offset);
  });

  // ─── 任务总览：LLM 绑定 / 资产引用 ──────────────────────────────────────────

  // PUT /api/tasks/:id/llm — 更新任务 LLM 绑定（单绑定：tasks.llm_profile_id 存第一项，
  // 链序同步 task_llm_profiles，active 缺省回落第一项）。
  app.put("/api/tasks/:id/llm", async (req, reply) => {
    const taskID = Number((req.params as { id: string }).id);
    const task = await tasks().getTask(taskID);
    if (!task) return reply.code(404).send({ error: "task not found" });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(b["llm_profile_ids"])
      ? b["llm_profile_ids"].map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const activeRaw = Number(b["active_llm_profile_id"]);
    const activeID = Number.isInteger(activeRaw) && activeRaw > 0 ? activeRaw : null;
    if(new Set(ids).size!==ids.length || (activeID && !ids.includes(activeID)))return reply.code(400).send({error:'模型链不能重复，激活模型必须属于模型链'});
    const first = ids[0] ?? null;
    await replaceTaskModelChain(app.db,taskID,ids,activeID);
    return { ok: true, llm_profile_ids: ids, active_llm_profile_id: activeID ?? first };
  });

  app.get("/api/tasks/:id/profiles", async (req, reply) => {
    const taskId = Number((req.params as { id: string }).id);
    const q = req.query as { page?: string; limit?: string };
    const page = Number(q.page ?? 1);
    const limit = Number(q.limit ?? 25);
    if (!Number.isSafeInteger(taskId) || taskId <= 0 || !Number.isSafeInteger(page) || page < 1 ||
        !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(page * limit)) {
      return reply.code(400).send({ error: "任务或分页参数无效" });
    }
    const exp = await taskExploration(taskId);
    return taskProfiles(app.db, taskId, exp, page, limit, (req.query as { revision?: string }).revision);
  });

  // GET /api/tasks/:id/asset-refs?asset_id= — 某资产在本任务探索图里的意图/事实/发现引用。
  app.get("/api/tasks/:id/asset-refs", async (req, reply) => {
    const taskID = Number((req.params as { id: string }).id);
    await taskExploration(taskID);
    const query = req.query as Record<string, unknown>;
    const assetID = Number(query.asset_id);
    if (!Number.isSafeInteger(assetID) || assetID <= 0) return reply.code(400).send({ error: "缺少或无效的 asset_id" });
    if (query.view === "page") return readAssetRefPage(app.db, taskID, assetID, query);
    const rows = await app.db.query(
      `WITH ${assetContextCTE} SELECT n.id,n.kind,n.state,c.task_id source_task_id,c.task_id<>$1 inherited,
       COALESCE(NULLIF(n.payload->>'summary',''),NULLIF(n.payload->>'text',''),'') summary
       FROM exploration_anchors x JOIN exploration_nodes n ON n.id=x.node_id JOIN context_tasks c ON c.exploration_id=n.exploration_id
       WHERE x.asset_id=COALESCE((SELECT asset_id FROM asset_id_aliases WHERE old_id=$2),$2) AND x.asset_id IN(SELECT id FROM visible) ORDER BY n.id DESC`,[taskID,assetID]);
    const bucket = (nodeKind: string) =>
      rows.rows
        .filter((r) => String(r["kind"]) === nodeKind)
        .map((r) => ({
          id: Number(r["id"]),
          kind: String(r["kind"]),source_task_id:Number(r.source_task_id),inherited:r.inherited===true,
          state: String(r["state"]),
          summary: String(r["summary"] ?? ""),
        }));
    return { intents: bucket("intent"), facts: bucket("fact"), findings: bucket("finding") };
  });

  // GET /api/tasks/:id/intent-assets?before=&limit= — 意图锚定资产（意图 → anchors → assets）。
  app.get("/api/tasks/:id/intent-assets", async (req) => {
    const taskID = Number((req.params as { id: string }).id);
    const expID = await taskExploration(taskID);
    const q = req.query as Record<string, unknown>;
    const before = Number(q["before"]) || 0;
    const limit = Math.min(Math.max(Number(q["limit"]) || 300, 1), 500);
    const rows = await app.db.query(
      `SELECT n.id AS intent_id, a.id AS asset_id, a.type,
              COALESCE(NULLIF(a.domain,''),'') AS domain, COALESCE(NULLIF(a.ip,''),'') AS ip,
              COALESCE(NULLIF(a.url,''),'') AS url, COALESCE(NULLIF(a.app_name,''),'') AS app_name,
              COALESCE(NULLIF(a.service_name,''),'') AS service_name,
              l.source, l.source_summary, l.source_node_id, l.task_id AS link_task_id
       FROM exploration_anchors x
       JOIN exploration_nodes n ON n.id=x.node_id AND n.exploration_id=$1 AND n.kind='intent'
       JOIN assets a ON a.id=x.asset_id
       LEFT JOIN task_asset_links l ON l.task_id=$2 AND l.asset_id=a.id
       WHERE ($3::bigint = 0 OR n.id < $3)
       ORDER BY n.id DESC LIMIT $4`,
      [expID, taskID, before, limit],
    );
    return {
      assets: rows.rows.map((r) => ({
        intent_id: Number(r["intent_id"]),
        asset_id: Number(r["asset_id"]),
        type: String(r["type"]),
        label: String(
          r["domain"] || r["ip"] || r["url"] || r["app_name"] || r["service_name"] || `#${String(r["asset_id"])}`,
        ),
        source: r["source"] === null || r["source"] === undefined ? "agent" : String(r["source"]),
        source_summary: r["source_summary"] === null || r["source_summary"] === undefined ? "" : String(r["source_summary"]),
        ...(r["source_node_id"] ? { source_node_id: Number(r["source_node_id"]) } : {}),
        source_task_id: r["link_task_id"] === null || r["link_task_id"] === undefined ? taskID : Number(r["link_task_id"]),
        inherited: false,
      })),
    };
  });
}
