import {INTENT_ASSETS_ALLOWED} from '../db/exploration.js';
import {confirmPause,hasLocalExecutors,recoverTaskQueue} from './pause-control.js';
import {PriorityHintListener} from './priority-hint-listener.js';
import {acquireRuntimeResources,withRuntimeResources,runtimeResourceMetrics,type RuntimeResourceLease} from './runtime-resources.js';
import {ExecutionControlStop,executionControlReason} from '../agent/execution-control.js';
import {streamChanges} from './stream-changes.js';
import {ActivityOutbox,type ActivityJournal} from './activity-outbox.js';
import {NativeActivityRecovery} from './native-activity-recovery.js';
import {taskChainExhausted} from '../db/task-model-chain.js';
import {ContextLimitError} from '../pi/diagnostic.js';
import {MODEL_CHAIN_CHANGED,pendingPlannerWakeups,plannerWakeupReady,plannerHeartbeatDue,newPriorityHints,
  idleReviewKey,isIdleReview,PlannerIdleGuard,PLANNER_IDLE_REVIEW_LIMIT} from './planner-wakeup.js';
import {latestTaskIntentID,savePlannerIntentReview} from '../db/planner-intent-review.js';
import {goalsBootstrap} from '../db/goals-bootstrap.js';
import {blackboardRevision,markWorkerReleased,recoverWorkerSettlements} from '../db/worker-drafts.js';
import {WorkerReleaseQueue} from './worker-release-queue.js';
import {LiveStreamWriter,runnerActivityMetadata} from './live-stream.js';
import {recoverExpiredRuntimes} from './runtime-config.js';
import {workerStopReceipt,workerStopIsError,workerReceiptDisposition,failureReason,persistedWorkerAbortCause,type WorkerStopReason} from './worker-outcome.js';
import {operationReviewMessage,pendingWorkerOperations} from '../db/operation-journal.js';
import {retryUsageHold} from '../db/worker-token-budget.js';
import {ConversationService} from './conversations.js';
import {normalizeContract,validateResult,type IntentResult} from '../agent/intent-contract.js';
import {correctionIdentity,correctionMessage,stoppedWorkerCriteria,validateWorkerCorrection,type WorkerCorrection} from '../agent/worker-correction.js';
import {validateResultEvidence} from '../tools/coordination.js';
import {randomUUID} from 'node:crypto';
import {pendingPlannerContext,acknowledgePlannerContext} from '../db/planner-context.js';
import {TriggerScheduler} from './triggers.js';
import {acquireSessionLease} from './session-lease.js';
import {leaseWatchdog} from './lease-watchdog.js';

import type {ChatImage} from "../evidence/attachments.js";
import { Coordinator } from "./coordinator.js";
import { GraphMaintenance } from './graph-maintenance.js';
// Event-driven task scheduler. Database intents own dispatch and claim state;
// pi sessions own model/tool execution. Chat sessions never implicitly start worker pools.

import { EventEmitter } from "node:events";
import type { Database } from "../db/index.js";
import type { RunnerActivity } from "../pi/runner.js";
import type { ModelSource } from "../agent/roles.js";
import {
  runPlannerRound, runWorkerIntent, runMainChat, runGoalsDecompose,
  type WorkerRunResult,
} from "../agent/roles.js";
import { TodoStore } from "../tools/context.js";
import { PLANNER_TASK_TIMEOUT_WRAPUP } from "../agent/prompts.js";

export interface EngineConfig {
  workers: number;
  debounceMs: number;
  heartbeatMs: number;
  workerMaxTurns: number;
  workerMaxDurationMs: number;
  plannerMaxTurns: number;
  mainMaxTurns: number;
}

export function defaultEngineConfig(): EngineConfig {
  return {
    workers: 3,
    debounceMs: 800,
    heartbeatMs: 600_000,
    workerMaxTurns: 30,
    workerMaxDurationMs: 20 * 60_000,
    plannerMaxTurns: 4,
    mainMaxTurns: 15,
  };
}

/** worker 被中断的原因（终态映射依据，对齐 Go cancelcause）。 */
export type AbortCause = "pause" | "cancel" | "kill" | "task-timeout" | "stop" | "lease-lost" | "task-completed" | "task-ended" | "shutdown";

type SteeringRunner = {readonly phase?:'running'|'closing'|'completed';steer(message:string):Promise<'queued'|'handled'>};
const GOALS_SATISFIED = '目标完成条件已满足（有效证据验收通过）';

interface WorkHandle {
  turnID: string;
  abort: (cause: AbortCause, detail?:string) => void;
  runner:Promise<SteeringRunner>;
  readyRunner?: SteeringRunner;
  settled?: boolean;
  done: Promise<void>;
  cause?: AbortCause;
}

interface TaskRuntime {
  lease?: string;
  workerCount: number;
  workerNames:Set<string>;
  executions: Set<Promise<void>>;
  plannerReserved: boolean;
  idleGuard: PlannerIdleGuard;
  ready: boolean;
  taskID: number;
  expID: number;
  triggers: string[];
  work: Map<number, WorkHandle>;
  plannerBusy: Promise<unknown> | null;
  stopped: boolean;
  paused: boolean;
  settling: boolean;
  loops: Promise<void>[];
  todos: TodoStore;
  /** 单槽唤醒信号量：notify() 置位并唤醒；waitNotify 先消费再等待——防"waiter 注册前 notify 被丢"竞态。 */
  notifyPending: boolean;
  priorityPending?: boolean;
  notifyWaiters: Array<() => void>;
  workerWaiters: Array<() => void>;
  started: boolean;
  workerRevision: number;
  plannerAbort?: AbortController;
  activityTail: Promise<unknown>;
  activityJournal: ActivityJournal;
}

export type EngineActivity = {
  metadata?: Record<string,unknown>;
  taskID: number;
  expID: number;
  nodeID?: number | null;
  worker?: string;
  kind: string;
  tool?: string;
  isError?: boolean;
  summary?: string;
  detail?: string;
  toolCallId?: string;
  mainSeg?: number;
  streamID?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

/** 模型来源解析（引擎不感知 provider 细节；测试注入 faux）。 */
export type ModelResolver = (taskID: number, role: string, context?: {conversationID?:number;profileID?:number;sessionKey?:string}) => Promise<ModelSource>;

export class Engine {

  readonly conversations:ConversationService;
  readonly activityOutbox:ActivityOutbox;
  readonly nativeActivityRecovery:NativeActivityRecovery;
  private triggerScheduler:TriggerScheduler;
  readonly bus = new EventEmitter(); // activity 广播（M5 SSE 接这里）
  private tasks = new Map<number, TaskRuntime>();
  private loading = new Map<number, Promise<TaskRuntime>>();
  private starting = new Map<number, Promise<void>>();
  private coordinator: Coordinator;
  private workerReleases: WorkerReleaseQueue;
  private graphMaintenance: GraphMaintenance;
  private scheduler?: ReturnType<typeof setInterval>;
  private pumping = false;
  private closing = false;
  private priorityHints:PriorityHintListener;
  private dispatching = false;
  private dispatchWatchdog?:ReturnType<typeof setInterval>;
  private dispatchTimer?: ReturnType<typeof setTimeout>;
  private dispatchCursor = 0;
  private plannerQueue = new Map<number,{rt:TaskRuntime;resolve:(granted:boolean)=>void;terminal:boolean}>();
  private plannerPumping = false;

  runtimeMetrics(){return {tasks:this.tasks.size,worker_executions:[...this.tasks.values()].reduce((n,r)=>n+r.executions.size,0),
    planners:[...this.tasks.values()].filter(r=>r.plannerReserved).length,planner_queue:this.plannerQueue.size,pending_worker_releases:this.workerReleases.size,claim_dispatchers:Number(this.dispatching),graph_maintenance:this.graphMaintenance.metrics(),activity_outbox:this.activityOutbox.metrics(),native_activity_recovery:this.nativeActivityRecovery.metrics(),runtime_resources:runtimeResourceMetrics(),...this.coordinator.metrics()};}
  private ensureDispatchWatchdog(){
    if(this.dispatchWatchdog)return;
    this.dispatchWatchdog=setInterval(()=>{
      if(![...this.tasks.values()].some(rt=>rt.started&&!rt.stopped)&&!this.plannerQueue.size&&!this.workerReleases.size){clearInterval(this.dispatchWatchdog);this.dispatchWatchdog=undefined;return;}
      this.scheduleDispatch();
    },1000);this.dispatchWatchdog.unref();
  }
  private scheduleDispatch(){
    if(this.closing||this.dispatchTimer)return;
    this.dispatchTimer=setTimeout(()=>{this.dispatchTimer=undefined;void this.dispatchWorkers().catch(()=>{});void this.pumpPlanners().catch(()=>{});},25);
    this.dispatchTimer.unref();
  }
  private trackExecution(rt:TaskRuntime,run:Promise<void>){
    rt.executions.add(run);
    void run.finally(()=>{rt.executions.delete(run);this.scheduleDispatch();}).catch(()=>{});
  }
  private acquirePlanner(rt:TaskRuntime,terminal=false):Promise<boolean>{
    return new Promise(resolve=>{this.plannerQueue.set(rt.taskID,{rt,resolve,terminal});this.scheduleDispatch();});
  }
  private async pumpPlanners(){
    if(this.plannerPumping||this.closing)return;this.plannerPumping=true;
    try{for(const [id,item] of [...this.plannerQueue].sort((a,b)=>Number(!!b[1].rt.priorityPending)-Number(!!a[1].rt.priorityPending))){
      const {rt,resolve,terminal}=item;
      if(rt.stopped||rt.paused||(!terminal&&rt.settling)){this.plannerQueue.delete(id);resolve(false);continue;}
      if(rt.plannerReserved)continue;
      if(!rt.lease||!await this.coordinator.plannerSlot(id,rt.lease))break;
      this.plannerQueue.delete(id);rt.plannerReserved=true;resolve(true);
    }}finally{this.plannerPumping=false;}
  }
  private async releasePlanner(rt:TaskRuntime){
    try{if(rt.lease)await this.coordinator.releasePlanner(rt.taskID,rt.lease);}finally{rt.plannerReserved=false;this.scheduleDispatch();}
  }
  private trackLoop(rt:TaskRuntime,loop:Promise<void>){
    rt.loops.push(loop);void loop.finally(()=>{rt.loops=rt.loops.filter(p=>p!==loop);}).catch(()=>{});
  }
  private async evictIdleRuntimes(){
    for(const [id,rt] of this.tasks){
      if((rt.started&&!rt.stopped)||rt.loops.length||rt.executions.size||rt.plannerReserved||this.starting.has(id)||[...this.chats.keys()].some(k=>k.startsWith(`${id}:`)))continue;
      const tail=rt.activityTail;await tail.catch(()=>{});
      if(tail===rt.activityTail&&!rt.started&&!rt.executions.size&&!this.starting.has(id)&&![...this.chats.keys()].some(k=>k.startsWith(`${id}:`))){
        this.tasks.delete(id);await rt.activityJournal.close().catch(()=>{});
      }
    }
  }
  private chats = new Map<string, { controller: AbortController; done: Promise<string>; ready: Promise<SteeringRunner>; turnID?:string }>();

  private async loadRuntime(taskID: number): Promise<TaskRuntime> {
    const current = this.tasks.get(taskID);
    if (current) return current;
    const loading = this.loading.get(taskID);
    if (loading) return loading;
    const promise = (async () => {
      const task = await this.db.tasks().getTask(taskID);
      if (!task) throw new Error(`任务 #${taskID} 不存在`);
      const rt: TaskRuntime = {
        taskID, ready: false, workerCount: 0, workerNames:new Set(), executions:new Set(), plannerReserved:false, expID: task.exploration_id, triggers: [], work: new Map(),
        plannerBusy: null, idleGuard:new PlannerIdleGuard(), stopped: false, paused: task.paused === true || task.status === "paused",
        settling: false, loops: [], todos: new TodoStore(this.db), notifyPending: false,
        notifyWaiters: [], workerWaiters: [], started: false, workerRevision: 0, activityTail: Promise.resolve(),
        activityJournal:this.activityOutbox.writer({scope:'task',scopeID:task.exploration_id,taskID}),
      };
      await rt.todos.load(rt.expID);
      this.tasks.set(taskID, rt);
      return rt;
    })();
    this.loading.set(taskID, promise);
    try { return await promise; } finally { this.loading.delete(taskID); }
  }

  constructor(
    private db: Database,
    private cfg: EngineConfig,
    private modelResolver: ModelResolver,
    private dataDir: string,
    /** 出口网关地址（如 127.0.0.1:8788）；worker 的 bash 经它做任务级出口授权。 */
    private egressAddr?: string,
  ) {
    this.bus.setMaxListeners(100);
    this.activityOutbox=new ActivityOutbox(db,dataDir,(source,a,id)=>{
      if(source.scope!=='task')return;
      this.bus.emit('activity',{id,taskID:source.taskID,expID:source.scopeID,nodeID:a.node_id,toolCallId:a.tool_use_id,mainSeg:a.main_seg,
        worker:a.worker,kind:a.kind,tool:a.tool,isError:a.is_error,summary:a.summary,detail:a.detail,metadata:a.metadata,
        streamID:a.metadata?.stream_id,inputTokens:a.input_tokens,outputTokens:a.output_tokens,cacheReadTokens:a.cache_read_tokens,cacheWriteTokens:a.cache_write_tokens});
    });
    this.activityOutbox.start();
    this.nativeActivityRecovery=new NativeActivityRecovery(db,dataDir);
    this.nativeActivityRecovery.start();
    this.coordinator = new Coordinator(db,cfg.workers);
    this.workerReleases = new WorkerReleaseQueue(async item => {
      await this.coordinator.releaseSlot(item.slot);
      await markWorkerReleased(this.db,item.expID,item.intentID);
      await this.publishFeedback(item.taskID);
      this.notify(item.taskID);
    }, (item,error) => {
      this.ensureDispatchWatchdog();
      this.emitActivity(item.taskID,{nodeID:item.intentID,worker:'system',kind:'status',isError:true,
        summary:`Worker 已退出，释放收尾暂时失败，将自动重试；不会重跑意图：${String(error)}`});
    });
    this.graphMaintenance=new GraphMaintenance(db,taskID=>{const rt=this.tasks.get(taskID);return !!rt?.started&&!rt.stopped&&!rt.paused&&!rt.settling;});
    this.conversations=new ConversationService(db,modelResolver,dataDir,this,egressAddr);
    this.triggerScheduler=new TriggerScheduler(db);
    this.priorityHints=new PriorityHintListener(db,taskID=>this.notify(taskID,undefined,{priority:true}));
    void this.priorityHints.start();

  }

  // ─── 任务运行时 ───────────────────────────────────────────────────────────

  private rt(taskID: number): TaskRuntime | undefined {
    return this.tasks.get(taskID);
  }

  private mustRt(taskID: number): TaskRuntime {
    const t = this.tasks.get(taskID);
    if (!t) throw new Error(`任务 #${taskID} 未在引擎中运行`);
    return t;
  }

  /** 启动任务：goals 分解（可选）→ plannerLoop + worker 池。幂等（重复 Run 只踢一轮规划）。 */
  async run(taskID: number, opts: { decompose?: { description: string } } = {}): Promise<void> {
    const pending = this.starting.get(taskID);
    if (pending) return pending;
    const start = this.startTask(taskID, opts);
    this.starting.set(taskID, start);
    try { await start; } finally { this.starting.delete(taskID); }
  }

  private async startTask(taskID: number, opts: { decompose?: { description: string } }): Promise<void> {
    const rt = await this.loadRuntime(taskID);
    let persisted = await this.db.tasks().getTask(taskID);
    if(persisted?.status==='created'){await this.db.transaction(tx=>this.coordinator.admit(tx,taskID,opts.decompose?'bootstrap':'start'));persisted=await this.db.tasks().getTask(taskID);}
    if (!persisted || persisted.paused || persisted.queued || persisted.status !== 'running') return;
    if(!opts.decompose && persisted.execution_mode!=='manual' && (persisted.queue_mode==='bootstrap'||['constraints','objectives'].includes((await goalsBootstrap(this.db,taskID))?.phase??'')))opts={decompose:{description:persisted.description}};
    if (rt.started && !rt.stopped) { this.notify(taskID); return; }
    if (rt.stopped) await Promise.allSettled(rt.loops);
    rt.lease = await this.coordinator.acquire(taskID);
    if (!rt.lease) return;
    rt.stopped = false;
    rt.settling = false;
    rt.started = true;
    rt.paused = false;
    rt.loops = [];
    rt.workerCount = 0; rt.ready=false;
    const stopLeaseWatchdog=leaseWatchdog(
      ()=>this.coordinator.renew(rt.taskID,rt.lease!),
      ()=>{rt.stopped=true;rt.plannerAbort?.abort("lease-expired");void this.cancelAllWorks(rt,"lease-lost");},
    );
    this.trackLoop(rt,(async()=>{while(!rt.stopped)await this.waitWorker(rt,1000,rt.workerRevision);stopLeaseWatchdog();})());
    try {
    // Recover durable completion notifications, then replan unclaimed automatic work.
    await recoverWorkerSettlements(this.db,rt.expID);
    const ready=await this.db.transaction(async db=>{
      await this.coordinator.assert(rt.taskID,rt.lease!,db);
      if(!await recoverTaskQueue(db,taskID,rt.expID))return false;
      await db.query("INSERT INTO blackboard_wakeups(exploration_id,event_key,kind) VALUES($1,$2,'bootstrap') ON CONFLICT DO NOTHING",[rt.expID,`bootstrap:${rt.lease}`]);
      return true;
    });
    if(!ready){
      rt.started=false;rt.stopped=true;stopLeaseWatchdog();
      await this.coordinator.release(taskID,rt.lease);
      streamChanges.emit('change','task',rt.expID);
      return;
    }

    if (opts.decompose) {
      rt.plannerAbort = new AbortController();
      await withRuntimeResources(this.db,{taskID,role:'goals'},rt.plannerAbort.signal,undefined,async resourceLease => {
      const model = await this.modelFor(rt, "goals");
      if(!model){if(await goalsBootstrap(this.db,taskID))throw new Error("未配置 Goals 模型");return;}
      const turn=this.beginActivityTurn(rt,{worker:"goals"});
      return runGoalsDecompose({
        resourceLease,turnID:turn.turnID,
        db: this.db, taskID, expID: rt.expID, model, dataDir: this.dataDir,
        description: opts.decompose!.description, signal: rt.plannerAbort!.signal, hooks:this.engineHooks(rt),onActivity:turn.onActivity,nativeActivity:turn.nativeActivity,
      }).then(result=>{this.emitActivity(taskID,{worker:'goals',kind:'result',metadata:{...turn.metadata,event_type:'lifecycle',status:result.aborted?'stopped':'completed'},summary:result.aborted?'目标分解已停止':'目标分解完成'});return result;})
      .catch(error=>{this.emitActivity(taskID,{worker:'goals',kind:'result',metadata:{...turn.metadata,event_type:'lifecycle',status:'failed'},isError:true,summary:String(error)});throw error;})
      .finally(()=>turn.finish());
      },()=>this.emitActivity(taskID,{worker:'goals',kind:'status',summary:'正在等待执行资源',metadata:{event_type:'resource_wait',status:'waiting'}})).catch(async (err) => {
        this.emitActivity(taskID, { kind: "result", worker: "system", summary: `目标分解失败：${err instanceof Error ? err.message : String(err)}` });
        if(await goalsBootstrap(this.db,taskID)){
          if(!rt.stopped&&!rt.plannerAbort?.signal.aborted)await this.db.tasks().applyTaskPause(taskID);
          rt.paused=true;
        }
      });
      if(rt.stopped||rt.paused||rt.plannerAbort?.signal.aborted){rt.started=false;rt.stopped=true;stopLeaseWatchdog();if(rt.lease)await this.coordinator.release(taskID,rt.lease);return;}
      // ARTEX 同款兜底：分解失败/空产出时规则拆分——goal 节点必须存在，
      // 否则 goalless 判定会把任务立即误判为「frontier 已抽干」而结束。
      const s = this.db.exploration(rt.expID);
      const goalCount = (await s.listByKind("goal", 5)).length;
      if (goalCount === 0 && !(await goalsBootstrap(this.db,taskID))) {
        const fallbackGoal = await s.addGoal({ text: (await this.db.tasks().getTask(taskID))?.goal ?? opts.decompose.description }, "system");
        const origin = await s.originFactID();
        if (origin > 0) await s.link(origin, "spawns", fallbackGoal);
        this.emitActivity(taskID, { kind: "result", worker: "system", summary: "目标分解未产出，已回退规则拆分（整体目标兜底）" });
      }
    }

    await this.db.query("UPDATE tasks SET queue_mode='' WHERE id=$1",[taskID]);
    if (rt.stopped) return;
    const supervise = (name: string, loop: () => Promise<void>) => (async () => {
      while (!rt.stopped) {
        try { await loop(); return; }
        catch (err) {
          this.emitActivity(taskID, { kind: "result", worker: "system", isError: true, summary: `${name}异常：${String(err)}` });
          await this.waitWorker(rt, 1000, rt.workerRevision);
        }
      }
    })();
    rt.ready=true;this.ensureDispatchWatchdog();
    this.trackLoop(rt,supervise("planner", () => this.plannerLoop(rt)));
    this.trackLoop(rt,supervise("deadline", () => this.deadlineLoop(rt)));
    this.trackLoop(rt,supervise("state",async()=>{while(!rt.stopped){await this.maintainRuntime(rt);await new Promise(resolve=>setTimeout(resolve,1000));}}));
    this.notify(taskID);
    } catch (err) {
      rt.started = false; rt.stopped = true;
      if(rt.lease)await this.coordinator.release(taskID,rt.lease);
      this.emitActivity(taskID, { kind: "result", worker: "system", isError: true, summary: `任务启动失败：${String(err)}` });
      throw err;
    }
  }

  /** Startup recovery and FIFO promotion are idempotent across server instances. */
  startScheduler():void {
    if(this.scheduler)return;
    this.scheduler=setInterval(()=>void this.pumpScheduler().catch(()=>{}),1000);this.scheduler.unref();
    void this.pumpScheduler().catch(()=>{});
  }
  private async pumpScheduler(){
    if(this.pumping||this.closing)return;this.pumping=true;
    try{
      this.scheduleDispatch();
      await this.evictIdleRuntimes();
      await recoverExpiredRuntimes(this.db);
      await this.coordinator.promote();
      await this.triggerScheduler.tick();

      await this.conversations.pump();
      const rows=await this.db.query(`SELECT id,description,queue_mode FROM tasks WHERE status='running' AND NOT paused AND NOT queued AND deleted_at IS NULL ORDER BY created_at,id`);
      for(const row of rows.rows){
        const id=Number(row.id);
        if(this.starting.size<4&&(!this.rt(id)?.started||this.rt(id)?.stopped)&&!this.starting.has(id))void this.run(id,row.queue_mode==='bootstrap'?{decompose:{description:String(row.description??'')}}:{}).catch(()=>{});
      }
      const pending=await this.db.query('SELECT DISTINCT task_id FROM worker_feedback_delivery WHERE NOT published');
      for(const row of pending.rows)await this.publishFeedback(Number(row.task_id));
      const pauses=await this.db.query(`SELECT DISTINCT task_id FROM runtime_task_commands WHERE command='pause' AND status='pending' ORDER BY task_id`);
      for(const row of pauses.rows)await this.reconcilePauseWithoutOwner(Number(row.task_id));
    }finally{this.pumping=false;}
  }
  private async hasActiveTaskLease(taskID:number){
    return !!(await this.db.control().query('SELECT 1 FROM engine_task_leases WHERE task_id=$1 AND expires_at>now()',[taskID])).rowCount;
  }
  private pauseStillDraining(taskID:number){
    return this.starting.has(taskID)||hasLocalExecutors(this.rt(taskID))||this.mainChatRunning(taskID);
  }
  private async reconcilePauseWithoutOwner(taskID:number){
    if(await this.hasActiveTaskLease(taskID))return;
    await this.requestMainStop(taskID);
    if(!this.pauseStillDraining(taskID))await confirmPause(this.db.control(),taskID,null,null);
  }
  private maintaining=new Set<number>();
  private async maintainRuntime(rt:TaskRuntime){
    if(rt.stopped||!rt.lease||this.maintaining.has(rt.taskID))return;
    this.maintaining.add(rt.taskID);
    try{
      const task=(await this.db.control().query(`SELECT status,paused,queued,execution_mode,
        CASE WHEN status='running' AND NOT paused AND NOT queued AND execution_mode='managed' AND goal_operator='OR'
             THEN task_goals_satisfied(exploration_id) ELSE false END AS stop_on_goal
        FROM tasks WHERE id=$1 AND deleted_at IS NULL`,[rt.taskID])).rows[0];
      if(!task||['done','failed','timeout'].includes(String(task.status))){
        rt.stopped=true;rt.plannerAbort?.abort('stop');await this.cancelAllWorks(rt,task?.status==='done'?'task-completed':task?.status==='timeout'?'task-timeout':'task-ended');
        await this.coordinator.release(rt.taskID,rt.lease);return;
      }
      // Also applies when another server instance changes the mode. Worker
      // leases remain valid; only automatic planning is cancelled.
      if(task.execution_mode==='manual')rt.plannerAbort?.abort('manual-mode');
      if(task.paused||task.queued){
        const enteringPause=!rt.paused;
        rt.paused=true;rt.plannerAbort?.abort('pause');
        // The pause transition cancels existing chats. Later user-driven Main
        // reads/edits on an already paused task must survive the lease heartbeat.
        this.requestWorkerStops(rt,'pause');
        if(enteringPause)await this.requestMainStop(rt.taskID);
        // The state loop checks again on its next tick. Never park it on a
        // runner, startup promise or planner reservation that may not settle.
        if(this.pauseStillDraining(rt.taskID))return;
        if(!await confirmPause(this.db.control(),rt.taskID,this.coordinator.owner,rt.lease))return;
        rt.started=false;rt.stopped=true;
        await this.coordinator.release(rt.taskID,rt.lease);
        this.notify(rt.taskID);
        return;
      }
      else if(rt.paused){rt.paused=false;this.notify(rt.taskID);}
      if(task.stop_on_goal){
        // A proof or policy edit can arrive while the planner is waiting for capacity.
        await this.finishTask(rt, 'done', GOALS_SATISFIED);
        return;
      }
      const running=[...rt.work];
      const states=running.length?new Map((await this.db.control().query("SELECT id,state,payload ? 'execution_result' legacy_result FROM exploration_nodes WHERE exploration_id=$1 AND id=ANY($2::bigint[])",[rt.expID,running.map(([id])=>id)])).rows.map(row=>[Number(row.id),row])):new Map();
      for(const [id,handle] of running){
        if(rt.work.get(id)!==handle)continue;
        const node=states.get(id);
        if(node?.state!=='running'&&!node?.legacy_result)handle.abort(node?.state==='paused'?'cancel':'kill');
      }
      if(!rt.paused&&!rt.stopped&&!rt.settling){
        const pending=await this.db.control().query("SELECT id,intent_id FROM runtime_worker_resumes WHERE task_id=$1 AND status='pending' ORDER BY id LIMIT 16",[rt.taskID]);
        for(const row of pending.rows)await this.acceptWorkerResume(rt,Number(row.intent_id),Number(row.id));
      }

    }catch(error){
      // Metadata query failures do not imply lease loss. The isolated watchdog
      // fences the executor only when renewal actually fails or expires.
      this.emitActivity(rt.taskID,{worker:'system',kind:'result',isError:true,summary:`运行状态检查失败，将重试：${String(error)}`});
    }finally{this.maintaining.delete(rt.taskID);}
  }

  // ─── 唤醒原语 ─────────────────────────────────────────────────────────────

  notify(taskID: number, trigger?: string, options?:{priority?:boolean}): void {
    const rt = this.rt(taskID);
    if (!rt) return;
    if(options?.priority)rt.priorityPending=true;
    if (trigger){rt.triggers.push('黑板控制状态已变化');void this.db.query("WITH saved AS (INSERT INTO blackboard_wakeups(exploration_id,event_key,kind) VALUES($1,$2,'control_changed') ON CONFLICT DO NOTHING RETURNING id) UPDATE explorations SET published_revision=published_revision+1 WHERE id=$1 AND EXISTS(SELECT 1 FROM saved)",[rt.expID,`control:${randomUUID()}`]).catch(()=>{});}
    rt.notifyPending = true;
    // Local wakeup is only a hint; durable admission and blackboard events decide execution.
    this.wakeWorkers(rt);
    const waiters = rt.notifyWaiters.splice(0);
    for (const w of waiters) w();
  }

  private wakeWorkers(rt: TaskRuntime): void {
    this.scheduleDispatch();
    rt.workerRevision++;
    const waiters = rt.workerWaiters.splice(0);
    for (const w of waiters) w();
  }

  private waitNotify(rt: TaskRuntime, ms: number): Promise<void> {
    if (rt.notifyPending) {
      rt.notifyPending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        rt.notifyWaiters = rt.notifyWaiters.filter((w) => w !== wake);
        resolve();
      }, ms);
      const wake = () => {
        clearTimeout(timer);
        rt.notifyPending = false;
        resolve();
      };
      rt.notifyWaiters.push(wake);
    });
  }

  private waitWorker(rt: TaskRuntime, ms: number, revision: number): Promise<void> {
    if (rt.stopped || revision !== rt.workerRevision) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        rt.workerWaiters = rt.workerWaiters.filter((w) => w !== wake);
        resolve();
      }, ms);
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      rt.workerWaiters.push(wake);
    });
  }

  // ─── plannerLoop ──────────────────────────────────────────────────────────

  private async plannerLoop(rt: TaskRuntime): Promise<void> {
    let retryAfter=0,lastPlannedAt=0,lastRevision=-1;
    let contextBlocked=false;
    const attemptedPriorityHints=new Set<number>();
    while (!rt.stopped) {
      // Poll the durable inbox without invoking an LLM on each poll. Cross-instance
      // facts/checkpoints become visible even if a process-local notification is lost.
      const settings = await this.db.tasks().getTask(rt.taskID);
      await this.waitNotify(rt, Math.min(5000,Math.max(1,settings?.plan_heartbeat_seconds ? settings.plan_heartbeat_seconds * 1000 : this.cfg.heartbeatMs)));
      if (rt.stopped) break;
      // High-priority messages bypass debounce; a new notification can also
      // interrupt a debounce already in progress. Remote events use the inbox.
      const incoming=await pendingPlannerWakeups(this.db,rt.expID);
      const priority=newPriorityHints(incoming,attemptedPriorityHints);
      if(priority.length)rt.priorityPending=true;
      if(!rt.priorityPending)await this.waitNotify(rt,this.cfg.debounceMs);
      if (rt.stopped || rt.paused || rt.settling) continue;

      const s = this.db.exploration(rt.expID);
      if (await this.db.tasks().executionMode(rt.expID) === 'manual') continue;
      if(priority.some(event=>event.kind===MODEL_CHAIN_CHANGED))contextBlocked=false;
      const counts = await s.executionCounts();
      if(settings?.auto_scenario && (await this.db.query('SELECT auto_finish_requested_at FROM tasks WHERE id=$1',[rt.taskID])).rows[0]?.auto_finish_requested_at){
        if(await this.finishTask(rt,'done','Planner 已完成自动场景并提交收尾决定'))break;
        continue;
      }

      // Proofs are durable. A crash after prove_goal must not require another
      // model response (or an available model profile) just to commit task done.
      if (!settings?.auto_scenario && counts.goalsSatisfied) {
        if (await this.finishTask(rt, 'done', GOALS_SATISFIED)) break;
        continue;
      }

      // Keep the inbox intact and let existing work settle. A heartbeat or
      // another fact cannot make an oversized prompt fit the same model.
      if ((!settings?.auto_scenario && counts.goals === 0) || contextBlocked) {
        if (!(await s.hasActiveIntent())) {
          if (await this.holdUnfinishedTask(rt,contextBlocked?{attemptedPriorityHints}:'no_goals')) break;
        }
        continue;
      }
      const wakeups=await pendingPlannerWakeups(this.db,rt.expID);
      const newHints=newPriorityHints(wakeups,attemptedPriorityHints);
      if(Date.now()<retryAfter&&!newHints.length)continue;
      if(newHints.length)rt.priorityPending=true;
      const revision=await blackboardRevision(this.db,rt.expID);
      const heartbeat=Math.max(1,settings?.plan_heartbeat_seconds?settings.plan_heartbeat_seconds*1000:this.cfg.heartbeatMs);
      const hasActiveIntent=await s.hasActiveIntent();
      const inspect=plannerHeartbeatDue({now:Date.now(),lastPlannedAt,heartbeatMs:heartbeat,running:counts.running,
        revisionChanged:revision!==lastRevision,unfinished:!!settings?.auto_scenario||counts.met<counts.goals,hasActiveIntent});
      if(!plannerWakeupReady(wakeups,{now:Date.now(),running:counts.running,hasControl:rt.triggers.length>0,heartbeatDue:inspect}))continue;
      const idleKey=idleReviewKey(counts,revision,hasActiveIntent,!!settings?.auto_scenario);
      if(await rt.idleGuard.suppressHeartbeat(this.db,rt.expID,idleKey,wakeups.length>0||rt.triggers.length>0))continue;
      // Leave the inbox unacknowledged until a route is available again.
      if(await taskChainExhausted(this.db,rt.taskID))continue;
      if(!await this.acquirePlanner(rt))continue;
      const plannerController=new AbortController();rt.plannerAbort=plannerController;
      let resourceLease:RuntimeResourceLease|undefined;
      // undefined leaves the budget untouched on abort, failure or a lost lease.
      let reviewKey:string|null|undefined;
      try{
      if(rt.stopped||rt.paused||rt.settling)continue;
      resourceLease=await acquireRuntimeResources(this.db,{taskID:rt.taskID,role:'planner'},plannerController.signal,
        ()=>this.emitActivity(rt.taskID,{worker:'planner',kind:'status',summary:'正在等待执行资源',metadata:{event_type:'resource_wait',status:'waiting'}}));
      plannerController.signal.throwIfAborted();
      if(rt.stopped||rt.paused||rt.settling)continue;
      // Refresh after waiting for capacity; queued rounds acknowledge nothing.
      const wakeups=await pendingPlannerWakeups(this.db,rt.expID);
      for(const event of newPriorityHints(wakeups,attemptedPriorityHints))attemptedPriorityHints.add(Number(event.id));
      rt.priorityPending=false;
      const revision=await blackboardRevision(this.db,rt.expID);
      // Durable settlement/control events are the wakeup authority, including
      // events whose result contains no new fact. Never discard one by a hash.
      await rt.todos.load(rt.expID);

      const task = await this.db.tasks().getTask(rt.taskID);
      if(!task||task.status!=='running'||task.paused||task.queued||task.execution_mode==='manual'||
        (task.deadline_at&&Date.now()>=new Date(task.deadline_at).getTime()))continue;
      if(!settings?.auto_scenario&&(await s.executionCounts()).goalsSatisfied)continue;
      const goal = task?.goal ?? task?.description ?? "";

      await this.db.query('UPDATE explorations SET round_no=round_no+1 WHERE id=$1',[rt.expID]);
      this.graphMaintenance.request(rt.taskID,rt.expID);
      if (rt.stopped || rt.paused || rt.settling) continue;
      // Maintenance may finish after this snapshot. Only events actually
      // delivered below are acknowledged; later changes remain durable.
      const pending=await pendingPlannerContext(this.db,rt.taskID,rt.expID);
      const reasons=[...rt.triggers,
        ...(wakeups.length?[`持久化通知：${wakeups.map(w=>`${w.kind} (#${w.id})`).join('、')}`]:[]),
        ...(pending.ids.length?[`待交付领域变化：${pending.ids.length} 条${pending.more?'（后续仍有分页）':''}`]:[])];
      const triggersText=`【本轮触发】\n${reasons.length?reasons.join('\n'):'心跳巡检（本轮无待交付通知）'}`;
      const model = await this.modelFor(rt, "planner");
      if (!model) { retryAfter=Date.now()+60_000;continue; }
      // Planning itself uses an execution lease and model resources. A Planner
      // that cannot dispatch any work must still be bounded by task timeout.
      if (task) await this.db.tasks().stampFirstRun(rt.taskID, task.timeout_seconds);
      const planningRoundID=randomUUID();
      const intentBefore = await latestTaskIntentID(this.db, rt.expID).catch(() => null);
      const triggerCount=rt.triggers.length;
      const turn=this.beginActivityTurn(rt,{worker:"planner"},planningRoundID);
      try {
      let planningSucceeded=false;
      let deliveredContextIDs=pending.ids,deliveredWakeupIDs=wakeups.map(w=>w.id),moreContext=pending.more;
      const round = runPlannerRound({
        resourceLease,planningRoundID,contextEventIDs:pending.ids,changes:pending.changes,events:wakeups.map(w=>({id:Number(w.id),kind:w.kind,ref:w.node_id?`node:${w.node_id}`:null})),egressAddr:this.egressAddr,egressScope:`planner:${rt.lease}`,
        db: this.db, taskID: rt.taskID, expID: rt.expID, goal, model,
        dataDir: this.dataDir, todos: rt.todos, hooks: this.engineHooks(rt),
        triggersText, maxTurns: this.cfg.plannerMaxTurns, signal: plannerController.signal,
        onActivity: turn.onActivity,nativeActivity:turn.nativeActivity,
      });
      rt.plannerBusy = round;
      await round.then(async (r) => {
        const u = r.usage;
        this.emitActivity(rt.taskID, {
          kind: "result", worker: "planner", metadata:{...turn.metadata,event_type:"lifecycle",status:r.aborted?"stopped":"completed"},
          summary: (r.lastAssistantText || (r.aborted ? "规划轮已停止" : "规划轮完成")).slice(0, 2000),
          ...(u ? { inputTokens: u.input, outputTokens: u.output, cacheReadTokens: u.cacheRead, cacheWriteTokens: u.cacheWrite } : {}),
        });
        if(!r.aborted && r.stopReason==='completed'){
          planningSucceeded=true;
          deliveredContextIDs=r.deliveredContextIDs??pending.ids;
          deliveredWakeupIDs=r.deliveredWakeupIDs??wakeups.map(w=>w.id);
          moreContext=moreContext||r.moreContext===true;
        }else retryAfter=plannerController.signal.aborted?0:Date.now()+60_000;
      }).catch((err) => {
        const reason=executionControlReason(err,plannerController.signal),detail=err instanceof Error?err.message:String(err);
        contextBlocked=!reason&&err instanceof ContextLimitError;
        retryAfter=reason||contextBlocked?0:Date.now()+60_000;
        const stopReason=reason||(contextBlocked?'model_context_limit':undefined);
        this.emitActivity(rt.taskID, { kind: "result", worker: "planner", metadata:{...turn.metadata,event_type:"lifecycle",status:reason?'stopped':'failed',...(stopReason?{stop_reason:stopReason}:{})},
          isError:!reason,summary:reason?'规划轮已停止；未确认的变化保留待恢复':`规划轮失败：${detail}`,detail });
      });
      if(planningSucceeded){
        await this.db.transaction(async db=>{
          await this.coordinator.assert(rt.taskID,rt.lease!,db);
          await acknowledgePlannerContext(db,rt.expID,planningRoundID,deliveredContextIDs);
          await db.query('UPDATE blackboard_wakeups SET acknowledged_at=now() WHERE exploration_id=$1 AND id=ANY($2::bigint[])',[rt.expID,deliveredWakeupIDs]);
        });
        for(const id of deliveredWakeupIDs)attemptedPriorityHints.delete(Number(id));
        reviewKey=isIdleReview(triggerCount,deliveredWakeupIDs.length,moreContext,pending.changes)?idleKey:null;
        rt.triggers.splice(0,triggerCount);if(moreContext)this.notify(rt.taskID,"继续读取本轮未交付的领域变化");lastPlannedAt=Date.now();lastRevision=revision;retryAfter=0;
        const review = await savePlannerIntentReview(this.db, rt.taskID, rt.expID, intentBefore,
          db => this.coordinator.assert(rt.taskID, rt.lease!, db));
        if (review !== 'unchanged') this.emitActivity(rt.taskID,{
          worker:'planner', kind:'status',
          summary:review === 'created'
            ? '连续三个完成轮次没有新增意图，已生成待人工确认的复核意图。'
            : '本轮复核记录未能保存，规划结果已保留。',
          metadata:{...turn.metadata,event_type:'planner_intent_review',status:review === 'created' ? 'waiting' : 'failed'},
        });
      }
      } finally { await turn.finish(); }
      rt.plannerBusy = null;
      }catch(error){
        if(!plannerController.signal.aborted){retryAfter=Date.now()+60_000;this.emitActivity(rt.taskID,{worker:'planner',kind:'result',isError:true,summary:`规划准备失败：${String(error)}`});}
      }finally{resourceLease?.release();rt.plannerBusy=null;await this.releasePlanner(rt);}

      this.wakeWorkers(rt);

      if (rt.stopped || rt.paused || rt.settling) continue;
      // 收官检查：按任务 AND/OR 规则验收，已有工作完成写回后结束。
      const after = await s.executionCounts();
      if (!settings?.auto_scenario && after.goalsSatisfied && await this.db.tasks().executionMode(rt.expID)!=='manual') {
        if (await this.finishTask(rt, 'done', GOALS_SATISFIED)) break;
      }
      if(reviewKey!==undefined){
        const afterKey=reviewKey&&!rt.triggers.length
          ?idleReviewKey(after,await blackboardRevision(this.db,rt.expID),await s.hasActiveIntent(),!!settings?.auto_scenario)
          :null;
        if(rt.idleGuard.completed(reviewKey,afterKey)){
          this.emitActivity(rt.taskID,{worker:'planner',kind:'status',
            summary:`目标尚未完成。连续 ${PLANNER_IDLE_REVIEW_LIMIT} 次空闲巡检无进展，已停止重复调用模型，等待新消息或任务变化。`,
            metadata:{event_type:'planner_idle',status:'waiting',idle_reviews:PLANNER_IDLE_REVIEW_LIMIT}});
        }
      }
    }
  }

  // ─── workerLoop ───────────────────────────────────────────────────────────

  private async modelFor(rt: TaskRuntime, role: string, sessionKey?:string): Promise<ModelSource | null> {
    try {
      const enabled = await this.db.query('SELECT enabled FROM agents WHERE key=$1', [role]);
      if (enabled.rows[0]?.enabled === false) return null;
      const model = await this.modelResolver(rt.taskID, role, {sessionKey});
      return model;
    }
    catch (err) {
      this.emitActivity(rt.taskID, { kind: "result", worker: role, isError: true, summary: `模型配置不可用：${String(err)}` });
      return null;
    }
  }

  /** One process dispatcher: one claim per task per pass, with no waiting DB locks. */
  private async dispatchWorkers():Promise<void>{
    if(this.dispatching||this.closing)return;this.dispatching=true;
    let claimed=false;
    try{
      await this.workerReleases.flush();
      const tasks=[...this.tasks.values()].filter(rt=>rt.ready&&rt.started&&!rt.stopped&&!rt.paused&&!rt.settling);
      const limit=await this.coordinator.workers();
      const offset=tasks.length?this.dispatchCursor++%tasks.length:0;
      for(let i=0;i<tasks.length;i++){
        const rt=tasks[(i+offset)%tasks.length]!;
        // The task snapshot can outlive pause/stop while earlier tasks claim.
        if(this.closing||rt.stopped||rt.paused||rt.settling||rt.executions.size>=limit||!rt.lease)continue;
        let index=1;while(rt.workerNames.has(`work#${index}`))index++;const name=`work#${index}`;
        try{
          const claim=await this.db.transaction(async db=>{
            // Fast empty check avoids capacity locks and expensive queue snapshots.
            if(!await db.exploration(rt.expID).hasOpenIntent()||await taskChainExhausted(db,rt.taskID))return null;
            if(this.closing||rt.stopped||rt.paused||rt.settling)return null;
            const slot=await this.coordinator.reserveWorkerSlot(db,rt.taskID,rt.lease!);
            if(!slot)return null;
            const locked=(await db.query('SELECT pg_try_advisory_xact_lock($1) locked',[-rt.expID])).rows[0]?.locked;
            const intent=locked?await db.exploration(rt.expID).claimNextWorker(name):null;
            if(!intent){await db.query('DELETE FROM engine_worker_slots WHERE id=$1',[slot]);return null;}
            await db.query('UPDATE engine_worker_slots SET intent_id=$2 WHERE id=$1',[slot,intent.id]);
            return {slot,intent};
          });
          if(!claim)continue;
          claimed=true;rt.workerNames.add(name);
          const execution=(async()=>{
            try{
              if(rt.stopped||rt.paused||rt.settling){
                const task=await this.db.tasks().getTask(rt.taskID);
                await this.db.exploration(rt.expID).compareAndSetIntentState(claim.intent.id,'running',
                  task?.status==='done'&&task.goal_operator==='OR'?'stopped':'open');
                return;
              }
              await this.runOneIntent(rt,claim.intent,name);
            }finally{
              rt.workerNames.delete(name);
              await this.workerReleases.finish({slot:claim.slot,taskID:rt.taskID,expID:rt.expID,intentID:claim.intent.id});
            }
          })().catch(error=>{this.emitActivity(rt.taskID,{worker:name,kind:'result',isError:true,summary:String(error)});});
          this.trackExecution(rt,execution);
        }catch(error){this.emitActivity(rt.taskID,{worker:'system',kind:'result',isError:true,summary:`领取失败：${String(error)}`});}
      }
    }finally{this.dispatching=false;if(claimed)this.scheduleDispatch();}
  }

  private async runOneIntent(rt: TaskRuntime, intent: { id: number }, name: string, model?: ModelSource): Promise<void> {
    const s = this.db.exploration(rt.expID);
    const turn=this.beginActivityTurn(rt,{worker:name,intentID:intent.id});
    this.emitActivity(rt.taskID, {
      metadata:turn.metadata, nodeID: intent.id, worker: name, kind: "round",
      summary: `Worker ${name} 领取意图 #${intent.id}`,
    });

    let cause: AbortCause | undefined;
    let stopDetail = '';
    const controller = new AbortController();
    let complete!: () => void;
    let ready!: (runner:SteeringRunner)=>void;
    const handle: WorkHandle = {
      turnID: turn.turnID,
      runner:new Promise(resolve=>{ready=resolve;}),
      abort: (c, detail='') => {
        if(controller.signal.aborted)return; // Keep the first actual cancellation cause.
        cause = c;
        stopDetail = detail;
        handle.cause = c;
        controller.abort(c);
      },
      done: new Promise<void>((resolve) => { complete = resolve; }),
    };
    rt.work.set(intent.id, handle);

    let resourceLease:RuntimeResourceLease|undefined;
    let result: WorkerRunResult | null = null;
    let failure: unknown = null;
    try {
      resourceLease=await acquireRuntimeResources(this.db,{taskID:rt.taskID,role:'worker',intentID:intent.id},controller.signal,
        ()=>turn.onActivity({kind:'host_status',phase:'resource_wait',text:'正在等待执行资源；尚未加载模型会话或连接 MCP'},{worker:name,intentID:intent.id}));
      controller.signal.throwIfAborted();
      model??=await this.modelFor(rt,'worker',`intent:${intent.id}`)??undefined;
      controller.signal.throwIfAborted();
      if(!model)throw new Error('Worker 模型配置不可用');
      const task=await this.db.tasks().getTask(rt.taskID);
      if(task)await this.db.tasks().stampFirstRun(rt.taskID,task.timeout_seconds);
      result = await runWorkerIntent({
        resourceLease,turnID:turn.turnID,
        onRunner:runner=>{handle.readyRunner=runner;ready(runner);},
        db: this.db, taskID: rt.taskID, expID: rt.expID,
        intent: intent as never, workerName: name, model,
        dataDir: this.dataDir,
        maxTurns: this.cfg.workerMaxTurns,
        maxDurationMs: this.cfg.workerMaxDurationMs,
        egressAddr: this.egressAddr,
        egressScope:`worker:${intent.id}:${rt.lease}`,
        hooks: this.engineHooks(rt,undefined,controller.signal),
        extraGuard: async g => {
          try { await this.coordinator.assert(rt.taskID,rt.lease!); } catch { return {block:true,reason:"执行租约已失效"}; }
          return;
        },
        onActivity: turn.onActivity,nativeActivity:turn.nativeActivity,
        signal: controller.signal,
      });
      if(result.failure)failure=new Error(result.failure);
    } catch (err) {
      failure = err;
    }
    handle.settled=true;

    try {
    // Human input may be invalidated before the control loop reaches this handle.
    // Preserve the durable pause/deadline cause instead of recording generic abort.
    if(!cause&&(result?.aborted||failure))cause=await persistedWorkerAbortCause(this.db,rt.taskID);
    // 终态映射（对齐 Go runIntent 分类）。
    let terminal = "done";
    let summary = result?.lastAssistantText ?? "";
    const causeReason:Record<AbortCause,WorkerStopReason>={pause:'task_paused',cancel:'intent_paused',kill:'planner_terminated',
      'task-timeout':'task_timeout',stop:'executor_stopped','lease-lost':'lease_lost','task-completed':'task_completed','task-ended':'task_ended',shutdown:'service_shutdown'};
    let reason:WorkerStopReason = cause?causeReason[cause]:failure?failureReason(String(failure),result?.failureSource??'host'):result?.stopReason==='budget'?(result.budgetReason??'turn_limit'):result?.aborted?'aborted':'completed';
    if(cause==='kill'&&stopDetail.startsWith('mainagent:'))reason='main_terminated';
    if(cause==='kill'&&stopDetail.startsWith('user:'))reason='user_cancelled';
    if (cause === "cancel") terminal = "paused";
    else if (cause === "kill") terminal = "stopped";
    else if (cause === "task-timeout") terminal = "exhausted";
    else if (cause && cause !== 'pause') terminal = "stopped";
    else if (reason === "token_limit" || result?.stopReason === "budget") terminal = "exhausted";
    else if (result?.aborted) terminal = "stopped";
    else if (failure) {
      terminal = "blocked";
      summary = '';
    }
    const u = result?.usage;
    await rt.activityTail;
    const activityID=await this.db.transaction(async db=>{
      await this.coordinator.assert(rt.taskID,rt.lease!,db);
      await db.query('SELECT pg_advisory_xact_lock($1)',[-rt.expID]);
      const store=db.exploration(rt.expID);
      const latest=await store.getNode(intent.id);
      if(!latest||latest.owner!==name)return null;
      const checkpoint=(await db.query('SELECT progress FROM worker_checkpoints WHERE intent_id=$1',[intent.id])).rows[0]?.progress;
      if(checkpoint){latest.payload.progress=checkpoint;await db.query("UPDATE exploration_nodes SET payload=payload||jsonb_build_object('progress',$2::jsonb) WHERE id=$1",[intent.id,JSON.stringify(checkpoint)]);}
      // A persisted control command wins. Record its receipt without overwriting its state.
      const alreadyCommitted=!!latest.payload.execution_result&&latest.payload.collaboration_policy==='blackboard-v1';
      const externallyStopped=latest.state!=='running'&&!alreadyCommitted;
      if(externallyStopped){
        if(!['paused','stopped'].includes(latest.state))return null;
        reason=latest.state==='paused'?'intent_paused':'user_cancelled';
        terminal=latest.state;
      }
      // The final prose response is not the acceptance boundary. Stop, timeout
      // or pause after complete_intent must preserve its already committed
      // result, subject to the same live evidence/version validation.
      let acceptedResult=false;
      if(!externallyStopped && (alreadyCommitted || cause!=='kill' && cause!=='cancel') && latest.payload.execution_result){
        try {
          const accepted=validateResult(latest.payload.execution_result as IntentResult,normalizeContract(latest.payload.contract,String(latest.payload.summary??'')));
          // blackboard-v1 acceptance was committed with publication. Later
          // authorization/version changes affect reads/proofs, not that history.
          if(!alreadyCommitted){
            const versions=await validateResultEvidence({db,expID:rt.expID},intent.id,accepted);
            const submitted=latest.payload.execution_result_basis as {node_id:number;version:number}[]|undefined;
            if(!submitted||versions.some(ref=>!submitted.some(old=>old.node_id===ref.node_id&&old.version===ref.version)))throw new Error('结果引用的证据版本已变化');
          }
          terminal=accepted.outcome==='complete'?'done':accepted.outcome==='partial'?'exhausted':'blocked';
          acceptedResult=true;
          if(!cause && !failure && result?.stopReason!=='budget')reason=accepted.outcome==='complete'?'completed':accepted.outcome;
          summary=accepted.summary+(accepted.remaining?`\n恢复位置：${accepted.remaining}`:'');
        } catch(error) {terminal='blocked';reason='invalid_result';summary=`结果验收失败：${error instanceof Error?error.message:String(error)}`;}
      }
      if(result?.settlementReason&&!cause&&!externallyStopped&&!alreadyCommitted){
        terminal='blocked';reason=result.settlementReason;acceptedResult=false;
      }
      const interrupted=cause==='pause'||cause==='shutdown'||cause==='lease-lost';
      const pending=await pendingWorkerOperations(db,intent.id,interrupted||terminal==='paused');
      // PI owns the live turn. An uncertain operation stays in the audit trail
      // without replacing the session outcome or accepting unverified effects.
      const disposition=cause||externallyStopped||alreadyCommitted?'clear':workerReceiptDisposition(failure,pending);
      const awaitingReview=disposition==='hold';
      if(disposition!=='clear')acceptedResult=false;
      if(awaitingReview){
        terminal='paused';
        reason='operation_uncertain';
      }
      const failureText=awaitingReview?'':failure instanceof Error?failure.message:failure?String(failure):'';
      const receipt=await workerStopReceipt(db,rt.expID,latest,reason,String(turn.metadata.turn_id),stopDetail||(reason===result?.settlementReason?result.settlementDetail:'')||failureText||(reason==='invalid_result'?summary:''),pending);
      receipt.accepted_result=acceptedResult;
      if (!summary.trim()) summary = receipt.summary;
      else if (reason !== 'completed' && reason !== 'partial' && reason !== 'blocked') summary += `\n执行结束原因：${receipt.summary}`;
      if(disposition==='review'&&reason==='completed')summary += `\n${receipt.recovery}`;
      if (reason !== 'completed') summary += `\n已保存事实：${receipt.fact_refs.map(r=>`node:${r.node_id}`).join(', ')||'无'}\n恢复位置：${receipt.recovery}`;
      receipt.summary = summary;
      await db.query("UPDATE exploration_nodes SET payload=payload||jsonb_build_object('execution_stop',$3::jsonb) WHERE exploration_id=$1 AND id=$2",[rt.expID,intent.id,JSON.stringify(receipt)]);
      // Service replacement interrupts an attempt, not the intent. Preserve its
      // identity/session and bypass stale Planner-basis checks on re-claim.
      // A concurrent explicit pause/cancel always wins over shutdown recovery.
      if(!externallyStopped && !acceptedResult && (interrupted||awaitingReview)){
        terminal=pending.length||awaitingReview?'paused':'open';
        await db.query(`UPDATE exploration_nodes SET owner='',payload=CASE WHEN $2 THEN payload-'resume_requested'
          ELSE payload||'{"resume_requested":true}'::jsonb END WHERE id=$1`,[intent.id,terminal==='paused']);
      }
      const id=await store.appendActivity({node_id:intent.id,worker:name,kind:'result',is_error:terminal!=='paused'&&workerStopIsError(reason),metadata:{...turn.metadata,status:terminal==='open'?'paused':terminal,event_type:'outcome',execution_stop:receipt},summary:summary||`意图 #${intent.id} ${terminal}`,detail:summary,
        ...(u?{input_tokens:u.input,output_tokens:u.output,cache_read_tokens:u.cacheRead,cache_write_tokens:u.cacheWrite}:{})});
      if(alreadyCommitted)await db.query('UPDATE worker_settlements SET activity_id=$2 WHERE intent_id=$1 AND released_at IS NULL',[intent.id,id]);
      if(!externallyStopped&&!alreadyCommitted)await store.compareAndSetIntentState(intent.id,'running',terminal);
      return id;
    });
    if(activityID===null)return;
    streamChanges.emit('change','task',rt.expID);
    this.bus.emit('activity',{id:activityID,taskID:rt.taskID,expID:rt.expID,nodeID:intent.id,worker:name,kind:'result',summary,detail:summary});
    // Completion notification follows slot release; findings may notify earlier.
    } catch(error) {
      // A fenced executor cannot mutate graph state. Keep an append-only attempt
      // receipt for diagnosis; the new lease owner handles recovery and feedback.
      if(cause==='lease-lost' || /租约/.test(String(error))) {
        await s.appendActivity({node_id:intent.id,worker:name,kind:'status',summary:'执行租约失效，旧执行器已停止；由新执行器恢复',metadata:{...turn.metadata,event_type:'lifecycle',status:'stopped',stop_reason:'lease_lost'}});
      } else throw error;
    } finally {
      try{await turn.finish();}finally{resourceLease?.release();rt.work.delete(intent.id);complete();}
    }
  }

  // ─── 控制面 ───────────────────────────────────────────────────────────────

  /** All explicit starts/resumes/dispatches share admission and task-clock semantics. */
  async admitTask(taskID: number, opts: { decompose?: { description: string }; resumePausedWorkers?: boolean } = {}): Promise<boolean> {
    const mode=opts.decompose?'bootstrap':opts.resumePausedWorkers?'resume':'start';
    const admitted=await this.db.transaction(tx=>this.coordinator.admit(tx,taskID,mode));
    if(!admitted)return false;
    const rt = this.rt(taskID);
    if (rt?.started && !rt.stopped) { rt.paused = false; this.notify(taskID); this.wakeWorkers(rt); }
    else if(opts.decompose)void this.run(taskID,opts).catch(()=>{});
    else await this.run(taskID, opts);
    return true;
  }

  async controlIntent(taskID: number, intentID: number, action: 'pause'|'resume'|'cancel'|'delete', reason = '') {
    const task = (await this.db.control().query<{exploration_id:string}>('SELECT exploration_id FROM tasks WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL',[taskID])).rows[0];
    if (!task) throw Object.assign(new Error('task not found'), { statusCode: 404 });
    if (action === 'resume') return this.resumeWorker(taskID, intentID);
    const state = action === 'pause' ? 'paused' : 'stopped';
    await this.db.control().transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1)', [-Number(task.exploration_id)]);
      const n = await db.exploration(Number(task.exploration_id)).getNode(intentID);
      if (!n || n.kind !== 'intent') throw Object.assign(new Error('intent not found'), { statusCode: 404 });
      if (action === 'pause' && (n.payload.cancelled_by_user === true || n.state === 'done'))
        throw Object.assign(new Error('意图已完成或取消'), { statusCode: 409 });
      await db.query("UPDATE runtime_worker_resumes SET status='superseded',settled_at=now(),detail=$3 WHERE task_id=$1 AND intent_id=$2 AND status='pending'",[taskID,intentID,action]);
      {
        const receipt=await workerStopReceipt(db,Number(task.exploration_id),n,action==='pause'?'intent_paused':'user_cancelled',randomUUID(),reason);
        await db.query("UPDATE exploration_nodes SET payload=payload||jsonb_build_object('execution_stop',$3::jsonb) WHERE exploration_id=$1 AND id=$2",[Number(task.exploration_id),intentID,JSON.stringify(receipt)]);
        await db.exploration(Number(task.exploration_id)).appendActivity({node_id:intentID,worker:'system',kind:'status',summary:`停止请求已提交：${receipt.summary}`,detail:`停止请求已提交：${receipt.summary}\n恢复位置：${receipt.recovery}`,metadata:{event_type:'lifecycle',status:'stop_requested',execution_stop:receipt}});
      }
      await db.query(`UPDATE exploration_nodes SET state=$3,completed_at=CASE WHEN $4 THEN now() ELSE NULL END,
        content_version=content_version+1,blocked_reason=NULL,
        payload=payload||CASE WHEN $4 THEN jsonb_build_object('cancelled_by_user',true,'cancel_reason',$5::text) ELSE '{}'::jsonb END
        WHERE id=$1 AND exploration_id=$2`, [intentID,Number(task.exploration_id),state,action==='cancel'||action==='delete',reason]);
    });
    const handle = this.rt(taskID)?.work.get(intentID);
    if (handle) handle.abort(action==='pause' ? 'cancel' : 'kill',`user: ${reason}`);
    this.notify(taskID);
    void this.publishFeedback(taskID).catch(()=>{});
    const waiting=!!handle||!!(await this.db.control().query('SELECT 1 FROM engine_worker_slots s JOIN engine_task_leases l ON l.task_id=s.task_id AND l.token=s.token WHERE s.task_id=$1 AND (s.intent_id=$2 OR s.intent_id IS NULL) AND l.expires_at>now()',[taskID,intentID])).rowCount;
    return { id: intentID, state, status: waiting?'waiting_for_executor':state, execution_confirmed:!waiting, cancelled_by_user: action==='cancel'||action==='delete', cancel_reason: reason, deleted: action==='delete' };
  }

  async dispatchIntent(taskID: number, intentID: number, segment?: number): Promise<{status:'dispatched'|'queued'|'waiting_for_worker';intent_id:number;already_running?:boolean}> {
    const task = await this.db.tasks().getTask(taskID);
    if (!task) throw Object.assign(new Error('task not found'), { statusCode: 404 });
    const selectingRunning=(await this.db.exploration(task.exploration_id).getNode(intentID))?.state==='running';
    const alreadyRunning=await this.db.transaction(async db => {
      // Admission locks precede graph locks. Selecting a running intent only
      // subscribes: it must not resume a task or alter its dispatch grant.
      if(!selectingRunning)await this.coordinator.admit(db,taskID);
      await db.query('SELECT pg_advisory_xact_lock($1)', [-task.exploration_id]);
      const n=await db.exploration(task.exploration_id).getNode(intentID);
      if(!n||n.kind!=='intent'||!['open','running'].includes(n.state)||n.payload.cancelled_by_user===true||
        (selectingRunning&&n.state!=='running'))throw Object.assign(new Error(`意图 #${intentID} 不可下发或订阅`),{statusCode:409});
      if(segment!==undefined && (!Number.isSafeInteger(segment)||segment<0||(segment>0&&!(await db.query('SELECT 1 FROM main_sessions WHERE exploration_id=$1 AND seq=$2',[task.exploration_id,segment])).rowCount)))
        throw Object.assign(new Error('主会话不存在'),{statusCode:404});
      if(!(await db.query(`SELECT 1 FROM exploration_nodes WHERE id=$1 AND exploration_id=$2
        AND ${INTENT_ASSETS_ALLOWED}`,[intentID,task.exploration_id])).rowCount)
        throw Object.assign(new Error('意图资产不属于当前任务'),{statusCode:409});
      if(n.state==='open')await db.query(`UPDATE exploration_nodes SET payload=payload||jsonb_build_object('dispatch_requested',true,
        'dispatch_source','mainagent') WHERE id=$1`,[intentID]);
      if (segment !== undefined) await db.query(`INSERT INTO worker_feedback(exploration_id,task_id,intent_id,main_seg,after_activity)
        VALUES($1,$2,$3,$4,CASE WHEN $5 THEN COALESCE((SELECT after_activity FROM worker_feedback_run WHERE intent_id=$3),
          (SELECT max(id) FROM activity WHERE exploration_id=$1 AND node_id=$3),0)
          ELSE COALESCE((SELECT max(id) FROM activity WHERE exploration_id=$1 AND node_id=$3),0) END)
        ON CONFLICT(exploration_id,intent_id,main_seg) WHERE NOT terminal DO NOTHING`, [task.exploration_id,taskID,intentID,segment,n.state==='running']);
      return n.state==='running';
    });
    if(alreadyRunning)return {status:'dispatched',intent_id:intentID,already_running:true};
    await this.run(taskID);
    const rt=this.rt(taskID);const after=await this.db.tasks().getTask(taskID);
    if(rt && !after?.queued)rt.paused=false;
    this.notify(taskID, `意图 #${intentID} 已下发`);
    if(after?.queued)return {status:'queued',intent_id:intentID};
    const node=await this.db.exploration(task.exploration_id).getNode(intentID);
    return {status:node?.state==='running'?'dispatched':'waiting_for_worker',intent_id:intentID};
  }

  private async publishFeedback(taskID: number): Promise<void> {
    const r = await this.db.query(`SELECT a.* FROM worker_feedback_delivery d JOIN activity a ON a.id=d.activity_id
      WHERE d.task_id=$1 AND NOT d.published AND NOT EXISTS (
        SELECT 1 FROM engine_worker_slots slot JOIN engine_task_leases lease ON lease.task_id=slot.task_id AND lease.token=slot.token
        WHERE slot.task_id=d.task_id AND slot.intent_id=(a.metadata->'worker_feedback'->>'intent_id')::bigint AND lease.expires_at>clock_timestamp()
      ) ORDER BY a.id`, [taskID]);
    for (const a of r.rows) {
      this.bus.emit('activity', { id:Number(a.id),taskID,expID:Number(a.exploration_id),worker:'main',kind:a.kind,
        summary:a.summary,detail:a.detail,mainSeg:a.main_seg,isError:a.is_error,metadata:a.metadata });
      await this.db.query('UPDATE worker_feedback_delivery SET published=true WHERE activity_id=$1', [a.id]);
    }
  }

  async pause(taskID: number): Promise<{status:'paused'|'waiting_for_executor'|'superseded';command_id:number}> {
    // applyTaskPause already committed the command. Never recreate a pause
    // that a scheduler tick may have acknowledged before this call.
    const command=(await this.db.control().query(`SELECT c.id,c.status,t.paused FROM runtime_task_commands c
      JOIN tasks t ON t.id=c.task_id WHERE c.task_id=$1 AND c.command='pause' ORDER BY c.id DESC LIMIT 1`,[taskID])).rows[0];
    if(!command)throw Object.assign(new Error('未找到暂停请求'),{statusCode:409});
    const commandID=Number(command.id);
    if(!command.paused)return {status:'superseded',command_id:commandID};
    if(command.status==='acknowledged')return {status:'paused',command_id:commandID};
    const rt = this.rt(taskID);
    if (rt) { rt.paused = true; rt.plannerAbort?.abort("pause"); }
    this.graphMaintenance.cancel(taskID);
    if(rt)this.requestWorkerStops(rt,'pause');
    // The owner's state loop is the sole local confirmer. The scheduler also
    // reconciles pauses on tasks that have no live owner after a restart.
    void this.requestMainStop(taskID).then(async()=>{
      if(!this.pauseStillDraining(taskID)&&!await this.hasActiveTaskLease(taskID))
        await confirmPause(this.db.control(),taskID,null,null);
    }).catch(error=>this.emitActivity(taskID,{worker:'system',kind:'status',isError:true,
      summary:`暂停确认失败，将重新检查：${String(error)}`}));
    return {status:'waiting_for_executor',command_id:commandID};
  }

  async resume(taskID: number): Promise<void> { await this.admitTask(taskID,{resumePausedWorkers:true}); }

  async changeTaskStatus(taskID:number,status:string):Promise<void>{
    if(!['running','paused','needs_attention','done','failed','timeout'].includes(status))
      throw Object.assign(new Error('无效任务状态'),{statusCode:400});
    const task=await this.db.tasks().getTask(taskID);
    if(!task)throw Object.assign(new Error('任务不存在'),{statusCode:404});
    if(status==='done'){
      // Persist the user's decision first. Slow or remote executors cannot
      // reject completion; durable terminal state fences their next operation.
      await this.coordinator.setManualStatus(taskID,'done');
      void (this.rt(taskID)?this.stop(taskID):this.stopMainChat(taskID)).catch(error=>this.emitActivity(taskID,{worker:'system',kind:'status',isError:true,
        summary:`任务已手工完成；执行器停止清理待重试：${String(error)}`}));
      return;
    }
    if(status==='paused'&&task.status==='running'){
      if(!task.paused){
        await this.db.control().tasks().applyTaskPause(taskID);
        await this.pause(taskID);
      }
      return;
    }
    if(status==='running'){
      await this.resume(taskID);
      await this.db.exploration(task.exploration_id).appendActivity({worker:'system',kind:'status',summary:'用户恢复任务运行',metadata:{event_type:'lifecycle',source:'user',status:'running'}});
      return;
    }
    // Fence new scheduling before draining local work. Remote owners observe
    // the durable pause; setManualStatus refuses success until leases expire.
    if(!task.paused&&!['done','failed','timeout'].includes(task.status))await this.db.control().tasks().applyTaskPause(taskID);
    await this.stopMainChat(taskID);
    await Promise.race([this.stop(taskID),new Promise<void>(resolve=>{const timer=setTimeout(resolve,10_000);timer.unref();})]);
    await this.coordinator.setManualStatus(taskID,status as 'paused'|'needs_attention'|'done'|'failed'|'timeout');
  }

  async stop(taskID: number, cause:AbortCause='stop'): Promise<void> {
    const rt = this.rt(taskID);
    if (!rt) return;
    rt.stopped = true;
    this.graphMaintenance.cancel(taskID);
    this.plannerQueue.get(taskID)?.resolve(false);this.plannerQueue.delete(taskID);
    rt.plannerAbort?.abort("stop");
    await this.stopMainChat(taskID);
    await this.starting.get(taskID)?.catch(() => undefined);
    await this.cancelAllWorks(rt, cause);
    this.notify(taskID);
    this.wakeWorkers(rt);
    await Promise.allSettled(rt.loops);
    await rt.activityTail;
    await rt.activityJournal.close().catch(()=>{});
    if(rt.lease)await this.coordinator.release(taskID,rt.lease);
    this.tasks.delete(taskID);
  }

  async shutdown(): Promise<void> {
    await this.priorityHints.close();
    this.closing=true;clearInterval(this.scheduler);clearInterval(this.dispatchWatchdog);clearTimeout(this.dispatchTimer);
    for(const item of this.plannerQueue.values())item.resolve(false);this.plannerQueue.clear();
    await this.graphMaintenance.close();
    await this.conversations.shutdown();
    await Promise.all([...this.tasks.keys()].map((id) => this.stop(id,'shutdown')));
    await this.workerReleases.flush(true);
    await this.activityOutbox.close();
    await this.nativeActivityRecovery.close();
  }

  async killWork(taskID: number, intentID: number, reason: string, source='planner'): Promise<void> {
    const rt = this.mustRt(taskID);
    const terminal = await this.db.transaction(async db => {
      await this.coordinator.assert(taskID,rt.lease!,db);
      await db.query('SELECT pg_advisory_xact_lock($1)',[-rt.expID]);
      const task = await db.tasks().getTask(taskID);
      const store = db.exploration(rt.expID), node = await store.getNode(intentID);
      if (!task || task.paused || rt.paused || rt.stopped || !node || node.kind !== 'intent' || node.state === 'paused' || node.payload.cancelled_by_user === true)
        throw new Error('任务或意图已暂停、取消或不存在，不能自动替换');
      if (node.state === 'open') {
        await store.setIntentState(intentID,'stopped');
        const receipt = await workerStopReceipt(db,rt.expID,node,source==='mainagent'?'main_terminated':'planner_terminated',randomUUID(),reason);
        await db.query("UPDATE exploration_nodes SET payload=payload||jsonb_build_object('execution_stop',$2::jsonb) WHERE id=$1",[intentID,JSON.stringify(receipt)]);
        await store.appendActivity({node_id:intentID,worker:source,kind:'status',tool:'kill_work',detail:reason,
          metadata:{event_type:'lifecycle',status:'stopped',execution_stop:receipt}});
        return true;
      }
      return ['stopped','done','blocked','exhausted'].includes(node.state);
    });
    const handle = rt.work.get(intentID);
    // A completed result wins a late kill. Do not rewrite it as planner_terminated.
    if(terminal || handle?.readyRunner?.phase==='completed'){
      await handle?.done;
      return;
    }
    if (!handle) {
      throw new Error(`意图 #${intentID} 不在当前执行器运行，尚未确认停止`);
    }
    handle.abort("kill",`${source}: ${reason}`);
    await handle.done;
  }

  private steeringQueues = new Map<string,Promise<void>>();

  async steerWork(taskID:number,intentID:number,input:string|WorkerCorrection,source='planner'){
    // Serialize receipt check + enqueue for this intent, including concurrent agents.
    const key=`${taskID}:${intentID}`,previous=this.steeringQueues.get(key);
    let release!:()=>void;const current=new Promise<void>(resolve=>{release=resolve;});
    this.steeringQueues.set(key,current);
    try{await previous;return await this.steerWorkOnce(taskID,intentID,input,source);}
    finally{release();if(this.steeringQueues.get(key)===current)this.steeringQueues.delete(key);}
  }

  private async steerWorkOnce(taskID:number,intentID:number,input:string|WorkerCorrection,source:string){
    if(source==='user'&&(typeof input!=='string'||!input.trim()||Array.from(input).length>4000))throw Object.assign(new Error('纠偏消息需要 1–4000 字符'),{statusCode:400});
    const rt=this.rt(taskID);
    if(!rt)throw Object.assign(new Error('当前执行器没有运行此任务，请刷新后重试'),{statusCode:409});
    const handle=rt.work.get(intentID);
    if(!handle||handle.settled||handle.cause)throw Object.assign(new Error('意图不在当前执行器运行'),{statusCode:409});
    if(source==='user'&&!handle.readyRunner)throw Object.assign(new Error('Worker 正在初始化，请稍后发送'),{statusCode:409});
    await this.coordinator.assert(taskID,rt.lease!);
    const node=await this.db.exploration(rt.expID).getNode(intentID);
    if(!node||node.kind!=='intent'||node.state!=='running'||rt.paused||rt.stopped)throw Object.assign(new Error('意图已暂停或结束'),{statusCode:409});
    let correction:WorkerCorrection|undefined;
    if(source!=='user'){
      correction=validateWorkerCorrection(input,normalizeContract(node.payload.contract,String(node.payload.summary??'')),
        await stoppedWorkerCriteria(this.db,rt.expID,intentID));
      if(correction.fact_ids?.length){
        const rows=(await this.db.query(`SELECT id FROM exploration_nodes WHERE exploration_id=$1 AND id=ANY($2::bigint[])
          AND kind IN ('fact','finding') AND state IN ('confirmed','origin') AND exploration_node_readable($1,id)`,[rt.expID,correction.fact_ids])).rows;
        const readable=new Set(rows.map(row=>Number(row.id)));
        for(const id of correction.fact_ids)if(!readable.has(id))
          throw Object.assign(new Error(`证据 #${id} 不是当前任务有效的事实或 finding`),{statusCode:400});
      }
      if(correction.kind!=='stop_criteria' && (await this.db.query(`SELECT 1 FROM activity
        WHERE exploration_id=$1 AND node_id=$2 AND kind='status' AND tool='steer_work'
        AND metadata->>'event_type'='steering' AND metadata#>>'{steering,scope_version}'='1'
        AND metadata#>>'{steering,status}' IN ('submitted','delivered','handled')
        AND (metadata#>'{steering,correction}') - 'reason'=$3::jsonb LIMIT 1`,[rt.expID,intentID,JSON.stringify(correctionIdentity(correction))])).rows.length)
        throw Object.assign(new Error('相同纠偏已提交，不重复追加工作'),{statusCode:409});
    }
    const message=correction?correctionMessage(correction):input as string;
    const runner=await Promise.race([handle.runner,handle.done.then(()=>undefined)]);
    if(!runner||handle.settled||handle.cause||rt.paused||rt.stopped||rt.work.get(intentID)!==handle)throw Object.assign(new Error('Worker 已退出或正在停止'),{statusCode:409});
    if(runner.phase&&runner.phase!=='running')throw Object.assign(new Error('Worker 已进入收尾或完成，不再接受纠偏或追加工作'),{statusCode:409});
    // User input reaches PI unchanged: native skill/template expansion and
    // extension input handlers own its interpretation, exactly as in PI chat.
    const disposition=await runner.steer(message);
    const id=randomUUID();
    // Platform control activity is distinct from pi's internal steering message role.
    // Native enqueue confirms submission only, not delivery or semantic effect.
    await this.db.exploration(rt.expID).appendActivity({
      node_id:intentID,worker:node.owner,kind:'status',tool:'steer_work',summary:message,detail:message,
      metadata:{event_type:'steering',turn_id:handle.turnID,source,
        steering:{id,source,intent_id:intentID,target_turn_id:handle.turnID,delivery:'immediate',status:disposition==='handled'?'handled':'submitted',
          ...(correction?{scope_version:1,correction}:{})}},
    });
    return {id,intent_id:intentID,turn_id:handle.turnID,status:disposition};
  }

  /** Durable button continuation; no chat injection and no task admission. */
  private async resumeWorker(taskID:number,intentID:number){
    const rt=this.rt(taskID);
    const request=await this.db.control().transaction(async db=>{
      // Task row precedes graph/request locks: pause invalidates pending requests
      // atomically, including a pause/resume between two owner polling passes.
      const task=(await db.query('SELECT exploration_id,status,paused,queued FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR SHARE',[taskID])).rows[0];
      if(!task||task.paused||task.queued||task.status!=='running')throw Object.assign(new Error('任务暂停、排队或结束时不能续跑 Worker'),{statusCode:409});
      const expID=Number(task.exploration_id);
      await db.query('SELECT pg_advisory_xact_lock($1)',[-expID]);
      const node=await db.exploration(expID).getNode(intentID);
      if(!node||node.kind!=='intent')throw Object.assign(new Error('intent not found'),{statusCode:404});
      const active=!!(await db.query(`SELECT 1 FROM engine_worker_slots s JOIN engine_task_leases l ON l.task_id=s.task_id AND l.token=s.token
        WHERE s.task_id=$1 AND s.intent_id=$2 AND l.expires_at>clock_timestamp()`,[taskID,intentID])).rowCount;
      if(node.state==='running'&&active)return {running:true,duplicate:true,command_id:undefined};
      if(active||rt?.work.has(intentID))throw Object.assign(new Error('旧 Worker 尚未退出'),{statusCode:409});
      if(node.state!=='paused'||node.payload.cancelled_by_user===true)throw Object.assign(new Error('仅允许恢复已暂停的 Worker'),{statusCode:409});
      const pending=await pendingWorkerOperations(db,intentID,true);
      if(pending.length)throw Object.assign(new Error(operationReviewMessage(pending)),{statusCode:409,code:'WORKER_OPERATION_REVIEW_REQUIRED'});
      const hold=await retryUsageHold(db,expID,node.payload.retry_of);
      if(hold)throw Object.assign(new Error(hold),{statusCode:409,code:'WORKER_USAGE_REVIEW_REQUIRED'});
      const existing=(await db.query("SELECT id FROM runtime_worker_resumes WHERE task_id=$1 AND intent_id=$2 AND status='pending'",[taskID,intentID])).rows[0];
      if(existing)return {running:false,duplicate:true,command_id:Number(existing.id)};
      const occupied=Number((await db.query(`SELECT count(*) n FROM engine_worker_slots s JOIN engine_task_leases l ON l.task_id=s.task_id AND l.token=s.token
        WHERE s.task_id=$1 AND s.phase='running' AND l.expires_at>clock_timestamp()`,[taskID])).rows[0]?.n);
      if(occupied>=await this.coordinator.workers(db))throw Object.assign(new Error('本任务 Worker 并发名额已满，请等待执行器退出后恢复'),{statusCode:409,code:'TASK_WORKER_CAPACITY_FULL'});
      const saved=await db.query('INSERT INTO runtime_worker_resumes(task_id,intent_id) VALUES($1,$2) RETURNING id',[taskID,intentID]);
      await db.exploration(expID).appendActivity({node_id:intentID,worker:'system',kind:'status',summary:'Worker 恢复请求已提交，等待执行器',metadata:{event_type:'lifecycle',status:'resume_requested',source:'user',command_id:Number(saved.rows[0]!.id)}});
      return {running:false,duplicate:false,command_id:Number(saved.rows[0]!.id)};
    });
    if(!request.running&&rt?.started&&rt.lease&&!rt.stopped&&!rt.paused){
      await this.acceptWorkerResume(rt,intentID,request.command_id!);
    }
    this.notify(taskID);
    // The regular scheduler acquires an absent/expired owner. Never admit the task
    // or start a second executor simply because this HTTP instance is not its owner.
    // Another owner or a later pause can win while this request is in flight.
    // Return the current committed state, not the enqueue-time optimistic state.
    const current=(await this.db.control().query(`SELECT n.state,n.payload->>'cancelled_by_user' cancelled,
      EXISTS(SELECT 1 FROM runtime_worker_resumes r WHERE r.intent_id=n.id AND r.status='pending') pending,
      EXISTS(SELECT 1 FROM engine_worker_slots s JOIN engine_task_leases l ON l.task_id=s.task_id AND l.token=s.token
        WHERE s.intent_id=n.id AND l.expires_at>clock_timestamp()) active
      FROM exploration_nodes n JOIN tasks t ON t.exploration_id=n.exploration_id WHERE t.id=$1 AND n.id=$2`,[taskID,intentID])).rows[0];
    if(!current)throw Object.assign(new Error('intent not found'),{statusCode:404});
    const state=String(current.state),pending=current.pending===true&&state==='paused',exiting=current.active===true&&state!=='running';
    return {id:intentID,state,status:pending?'resume_requested':exiting?'waiting_for_executor':state,
      execution_confirmed:!pending&&!exiting,cancelled_by_user:current.cancelled==='true',duplicate:request.duplicate,command_id:request.command_id};
  }

  /** Reserve capacity, consume the request and claim the intent in one transaction. */
  private async acceptWorkerResume(rt:TaskRuntime,intentID:number,commandID:number):Promise<boolean>{
    if(rt.stopped||rt.paused||rt.settling||!rt.lease)return false;
    const name=`manual#${intentID}`;
    let slot:string|undefined;
    const inserted=await this.db.control().transaction(async db=>{
      if(!await this.coordinator.lockWorkerCapacity(db))return false;
      await this.coordinator.assert(rt.taskID,rt.lease!,db);
      const task=(await db.query('SELECT status,paused,queued,goal_operator,execution_mode FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR SHARE',[rt.taskID])).rows[0];
      if(!task||task.paused||task.queued||task.status!=='running')return false;
      await db.query('SELECT pg_advisory_xact_lock($1)',[-rt.expID]);
      const request=(await db.query("SELECT status FROM runtime_worker_resumes WHERE id=$1 AND task_id=$2 AND intent_id=$3 FOR UPDATE",[commandID,rt.taskID,intentID])).rows[0];
      if(request?.status!=='pending')return false;
      if(task.execution_mode==='managed'&&task.goal_operator==='OR'&&
         (await db.query('SELECT task_goals_satisfied($1) AS satisfied',[rt.expID])).rows[0]?.satisfied===true)return false;
      const node=await db.exploration(rt.expID).getNode(intentID);
      if(!node||node.kind!=='intent'||node.state!=='paused'||node.payload.cancelled_by_user===true){
        await db.query("UPDATE runtime_worker_resumes SET status='superseded',settled_at=now(),detail='intent no longer paused' WHERE id=$1",[commandID]);return false;
      }
      if(rt.work.has(intentID)||(await db.query(`SELECT 1 FROM engine_worker_slots s JOIN engine_task_leases l ON l.task_id=s.task_id AND l.token=s.token
        WHERE s.intent_id=$1 AND l.expires_at>clock_timestamp()`,[intentID])).rowCount)return false;
      slot=await this.coordinator.reserveWorkerSlot(db,rt.taskID,rt.lease!,true,intentID);
      if(!slot)return false; // Capacity may have changed since HTTP acceptance; retry next pass.
      await db.query("UPDATE runtime_worker_resumes SET status='accepted',settled_at=now(),executor_owner=$2 WHERE id=$1",[commandID,this.coordinator.owner]);
      await db.query(`UPDATE exploration_nodes SET state='running',owner=$3,completed_at=NULL,blocked_reason=NULL,content_version=content_version+1,
        payload=(CASE WHEN payload ? 'execution_result' THEN (payload-'execution_result'-'execution_result_basis')||jsonb_build_object('previous_result',payload->'execution_result') ELSE payload END)
          ||'{"resume_requested":true}'::jsonb WHERE exploration_id=$1 AND id=$2`,[rt.expID,intentID,name]);
      await db.exploration(rt.expID).appendActivity({node_id:intentID,worker:'system',kind:'text',summary:'通过按钮恢复当前 Worker',metadata:{event_type:'lifecycle',status:'resume_started',source:'user',command_id:commandID}});
      return true;
    });
    if(inserted)this.trackExecution(rt,this.runOneIntent(rt,{id:intentID},name).catch(error=>{this.emitActivity(rt.taskID,{nodeID:intentID,worker:name,kind:'result',isError:true,summary:String(error)});}).finally(()=>this.workerReleases.finish({slot:slot!,taskID:rt.taskID,expID:rt.expID,intentID})));
    return inserted;
  }

  /** Chat owns a session, not a worker pool. Reading a paused/finished task must not restart it. */
  async mainChat(taskID: number, message: string, segment = 0, attachments?: {images:ChatImage[];refs:unknown[];text?:string}|(()=>Promise<{images:ChatImage[];refs:unknown[];text?:string}>), requestID?:string): Promise<string> {
    const key = `${taskID}:${segment}`;
    if (this.chats.has(key)) throw new Error("该会话正在回复，请先停止当前回复");
    const controller = new AbortController();
    const lease=await acquireSessionLease(this.db,`main:${key}`,controller);
    let runnerReady!: (runner:SteeringRunner)=>void;
    const ready=new Promise<SteeringRunner>(resolve=>{runnerReady=resolve;});
    let resourceLease:RuntimeResourceLease|undefined;
    const done = (async () => {
      const rt = await this.loadRuntime(taskID);
      if(requestID){const existing=await this.db.query("SELECT 1 FROM activity WHERE exploration_id=$1 AND worker IN ('main','mainagent') AND kind='user' AND main_seg=$2 AND metadata->>'turn_id'=$3",[rt.expID,segment,requestID]);if(existing.rowCount)return "";}
      const task = await this.db.tasks().getTask(taskID);
      resourceLease=await acquireRuntimeResources(this.db,{taskID,role:'mainagent',mainSegment:segment},controller.signal,
        ()=>this.emitActivity(taskID,{worker:'main',mainSeg:segment,kind:'status',summary:'正在等待执行资源',metadata:{event_type:'resource_wait',status:'waiting'}}));
      controller.signal.throwIfAborted();
      const attached=typeof attachments==='function'?await attachments():attachments;
      controller.signal.throwIfAborted();
      const modelMessage=[message,attached?.text].filter(Boolean).join('\n\n');
      const model = await this.modelResolver(taskID, "mainagent", {sessionKey:`main:${segment}`});
      if(attached?.images.length && !model.model.input.includes("image"))throw Object.assign(new Error("当前模型链未启用图片输入，请在 LLM 配置中启用 supports_images 或选择支持图片的模型"),{statusCode:400});
      controller.signal.throwIfAborted();
      const turn=this.beginActivityTurn(rt,{worker:"main",mainSeg:segment},requestID);
      const chat=this.chats.get(key);
      if(chat)chat.turnID=turn.turnID;
      this.emitActivity(taskID, { kind: "user", worker: "main", mainSeg: segment, summary: message, detail: message, metadata:{...turn.metadata,attachments:attached?.refs??[]} });
      try {
        const res = await runMainChat({
          resourceLease,turnID:turn.turnID,
          db: this.db, taskID, expID: rt.expID, goal: task?.goal ?? task?.description ?? "",
          model, dataDir: this.dataDir, hooks: {...this.engineHooks(rt, segment),assertOwnership:lease.assert}, message:modelMessage,userMessage:message, segment, images:attached?.images,
          egressAddr:this.egressAddr,egressScope:`main:${taskID}:${segment}:${lease.token}`,
          signal: controller.signal, maxTurns: this.cfg.mainMaxTurns,
          onRunner:runnerReady,
          onActivity: turn.onActivity,nativeActivity:turn.nativeActivity,
        });
        this.emitActivity(taskID, { kind: "result", worker: "main", mainSeg: segment, metadata:{...turn.metadata,event_type:"lifecycle",status:res.aborted?"stopped":"completed"},
          summary: res.aborted ? "回复已停止" : "回复完成", inputTokens: res.usage.input, outputTokens: res.usage.output,
          cacheReadTokens: res.usage.cacheRead, cacheWriteTokens: res.usage.cacheWrite });
        return res.lastAssistantText ?? "";
      } catch (err) {
        this.emitActivity(taskID, { kind: "result", worker: "main", mainSeg: segment, metadata:{...turn.metadata,event_type:"lifecycle",status:"failed"}, isError: true, summary: `回复失败：${String(err)}` });
        throw err;
      } finally { await turn.finish(); }
    })();
    this.chats.set(key, { controller, done, ready });
    try { return await done; } finally { resourceLease?.release();this.chats.delete(key); await lease.release(); }
  }

  mainChatRunning(taskID: number): boolean {
    return [...this.chats.keys()].some((key) => key.startsWith(`${taskID}:`));
  }

  async steerMainChat(taskID:number,segment:number,message:string):Promise<{status:'queued'|'handled'}>{
    if(!message.trim()||Array.from(message).length>4000)throw Object.assign(new Error('纠偏消息需要 1–4000 字符'),{statusCode:400});
    const chat=this.chats.get(`${taskID}:${segment}`);
    if(!chat||chat.controller.signal.aborted)throw Object.assign(new Error('当前主 Agent 会话没有运行中的回复'),{statusCode:409});
    const runner=await Promise.race([chat.ready,chat.done.then(()=>{throw Object.assign(new Error('回复已结束'),{statusCode:409});},()=>{throw Object.assign(new Error('回复已结束'),{statusCode:409});})]);
    if(chat.controller.signal.aborted||runner.phase!=='running')throw Object.assign(new Error('回复已进入收尾，无法纠偏'),{statusCode:409});
    const status=await runner.steer(message);
    this.emitActivity(taskID,{kind:'user',worker:'main',mainSeg:segment,summary:message,detail:message,
      metadata:{event_type:'steering',source:'user',status,turn_id:chat.turnID}});
    return {status};
  }

  private async requestMainStop(taskID:number){
    await this.db.control().query("UPDATE runtime_session_leases SET stop_requested=true WHERE key LIKE $1",[`main:${taskID}:%`]);
    const chats = [...this.chats].filter(([key]) => key.startsWith(`${taskID}:`)).map(([, chat]) => chat);
    for (const chat of chats) chat.controller.abort("user");
    return chats;
  }

  async stopMainChat(taskID: number): Promise<void> {
    const chats=await this.requestMainStop(taskID);
    await Promise.race([Promise.allSettled(chats.map((chat) => chat.done)),new Promise<void>(resolve=>{const timer=setTimeout(resolve,10_000);timer.unref();})]);
  }

  private requestWorkerStops(rt:TaskRuntime,cause:AbortCause){
    for(const handle of rt.work.values())handle.abort(cause);
  }

  private async cancelAllWorks(rt: TaskRuntime, cause: AbortCause): Promise<void> {
    const works = [...rt.work.values()];
    this.requestWorkerStops(rt,cause);
    await Promise.allSettled(works.map((w) => w.done));
    await Promise.allSettled(rt.executions);
  }

  private async holdUnfinishedTask(rt:TaskRuntime,cause:'no_goals'|{attemptedPriorityHints:Set<number>}):Promise<boolean>{
    const message=cause!=='no_goals'
      ?'Planner 输入达到模型上限，已停止自动重试。请检查请求大小、切换更大窗口的模型或允许压缩后恢复任务。'
      :'当前没有可验收目标，需要补充目标';
    const changed=await this.db.transaction(async db=>{
      await this.coordinator.assert(rt.taskID,rt.lease!,db);
      const task=await db.query(`SELECT id FROM tasks WHERE id=$1 AND status='running' AND execution_mode='managed'
        AND NOT paused AND NOT queued AND deleted_at IS NULL AND archived_at IS NULL
        AND (deadline_at IS NULL OR deadline_at>now())
        AND NOT EXISTS(SELECT 1 FROM runtime_task_commands WHERE task_id=$1 AND command='pause' AND status='pending')
        FOR UPDATE`,[rt.taskID]);
      if(!task.rowCount)return false;
      await db.query('SELECT pg_advisory_xact_lock($1)',[-rt.expID]);
      const counts=await db.exploration(rt.expID).executionCounts();
      if(counts.goalsSatisfied||cause==='no_goals'&&counts.goals>0)return false;
      // A model selection can commit between the inbox poll and this task lock.
      if(cause!=='no_goals'){
        const fresh=newPriorityHints(await pendingPlannerWakeups(db,rt.expID),cause.attemptedPriorityHints);
        if(fresh.some(event=>event.kind===MODEL_CHAIN_CHANGED))return false;
      }
      if(rt.work.size||rt.executions.size||await db.exploration(rt.expID).hasActiveIntent())return false;
      if((await db.query("SELECT 1 FROM engine_worker_slots WHERE task_id=$1 UNION ALL SELECT 1 FROM runtime_worker_resumes WHERE task_id=$1 AND status='pending' LIMIT 1",[rt.taskID])).rowCount)return false;
      const row=await db.query("UPDATE tasks SET status='needs_attention',status_reason=$2,completed_at=NULL WHERE id=$1 AND status='running' AND NOT paused AND NOT queued RETURNING id",[rt.taskID,message]);
      return !!row.rowCount;
    });
    if(!changed)return false;
    rt.stopped=true;rt.started=false;this.graphMaintenance.cancel(rt.taskID);
    this.emitActivity(rt.taskID,{kind:'status',worker:'system',summary:'任务待处理：'+message});
    this.notify(rt.taskID);this.wakeWorkers(rt);
    if(rt.lease)await this.coordinator.release(rt.taskID,rt.lease);
    return true;
  }

  private async finishTask(rt: TaskRuntime, status: "done" | "timeout", note: string): Promise<boolean> {
    // Commit under the execution lease before publishing success or stopping
    // the runtime. A failed write remains retryable; pause/delete and a newer
    // owner cannot be overwritten by a stale Planner finishing its last turn.
    const committed = await this.db.transaction(async db => {
      await this.coordinator.assert(rt.taskID, rt.lease!, db);
      const task = (await db.query('SELECT status,paused,queued,deleted_at,execution_mode,auto_scenario,auto_finish_requested_at FROM tasks WHERE id=$1 FOR UPDATE', [rt.taskID])).rows[0];
      if (!task || task.deleted_at || task.paused || task.queued) return null;
      if(status==='done'&&task.execution_mode==='manual')return null;
      if (['done','failed','timeout'].includes(String(task.status))) return {won:false};
      if(status==='done'){
        await db.query('SELECT pg_advisory_xact_lock($1)', [-rt.expID]);
        const graph = db.exploration(rt.expID);
        const counts = await graph.executionCounts();
        if(task.auto_scenario){
          if(!task.auto_finish_requested_at)return null;
          if(rt.work.size || (await db.query("SELECT 1 FROM engine_worker_slots WHERE task_id=$1 AND phase='running'",[rt.taskID])).rowCount)return null;
          if((await db.query("SELECT 1 FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent' AND state IN ('open','running') LIMIT 1",[rt.expID])).rowCount)return null;
        }else if (!counts.goalsSatisfied) return null;
        if(!task.auto_scenario&&counts.goalOperator==='AND'){
          if(rt.work.size || (await db.query("SELECT 1 FROM engine_worker_slots WHERE task_id=$1 AND phase='running'",[rt.taskID])).rowCount)return null;
          if((await db.query("SELECT 1 FROM exploration_nodes WHERE exploration_id=$1 AND kind='intent' AND state='open' AND payload->>'dispatch_requested'='true' AND origin<>'planner'",[rt.expID])).rowCount)return null;
        }else{
          await db.query("UPDATE runtime_worker_resumes SET status='superseded',settled_at=now(),detail=$2 WHERE task_id=$1 AND status='pending'",[rt.taskID,task.auto_scenario?'auto_completed':'goal_satisfied']);
        }
        if(!task.auto_scenario)await db.query("UPDATE exploration_nodes SET state='stopped',completed_at=now(),payload=payload||'{\"close_reason\":\"goal_satisfied\"}'::jsonb WHERE exploration_id=$1 AND kind='intent' AND state='open'",[rt.expID]);
      }
      const won = await db.tasks().setTaskStatusGuarded(rt.taskID, status);
      return won ? {won} : null;
    });
    if (!committed) return false;
    if(rt.stopped)return true;
    // 注意：本函数可能从 plannerLoop/deadlineLoop 内部调用——绝不能 await rt.loops
    // （自等待死锁）。置停 + 唤醒 + 摘除任务即可，循环见 stopped 自行退出。
    rt.stopped = true;
    this.graphMaintenance.cancel(rt.taskID);
    this.plannerQueue.get(rt.taskID)?.resolve(false);
    this.plannerQueue.delete(rt.taskID);
    const cause = status==='done'?'task-completed':'task-timeout';
    rt.plannerAbort?.abort(cause);
    if (committed.won) this.emitActivity(rt.taskID, { kind: "result", worker: "system", summary: note });
    await Promise.all([this.cancelAllWorks(rt, cause),rt.plannerBusy?.catch(()=>undefined)]);
    this.notify(rt.taskID);
    this.wakeWorkers(rt);
    // Keep chat state available; run() can restart the drained scheduler explicitly.
    rt.started = false;
    if(rt.lease)await this.coordinator.release(rt.taskID,rt.lease);
    return true;
  }

  // ─── 任务级超时（deadline 协调，简化版）───────────────────────────────────

  private async deadlineLoop(rt: TaskRuntime): Promise<void> {
    while (!rt.stopped) {
      await new Promise((r) => setTimeout(r, 2_000));
      if (rt.stopped) return;
      if (rt.settling || rt.paused) continue;
      const row = await this.db
        .query<{ deadline_at: string | null; status: string }>(
          `SELECT deadline_at, status FROM tasks WHERE id=$1`,
          [rt.taskID],
        )
        .catch(() => null);
      const deadline = row?.rows[0]?.deadline_at;
      if (!deadline || row?.rows[0]?.status !== "running") continue;
      if (Date.now() < new Date(deadline).getTime()) continue;
      await this.settleTask(rt);
      if (!rt.stopped) { rt.settling = false; continue; }
      return;
    }
  }

  /** 超时收尾：置 settling → abort 在跑（timeout 收尾词已注入的由 wrapup 兜底）→ 终局 planner 轮 → guarded 终态。 */
  private async settleTask(rt: TaskRuntime): Promise<void> {
    if (rt.settling) return;
    rt.settling = true;
    this.emitActivity(rt.taskID, { kind: "result", worker: "system", summary: "任务到达超时上限，开始收尾" });
    rt.plannerAbort?.abort("task-timeout");
    await rt.plannerBusy?.catch(() => undefined);
    await this.cancelAllWorks(rt, "task-timeout");
    // 等在跑意图落终态。
    for (let i = 0; i < 100 && rt.work.size > 0; i++) await new Promise((r) => setTimeout(r, 200));

    // 终局 planner 轮：只判目标、不派意图（任务超时词注入）。
    const s = this.db.exploration(rt.expID);
    const beforeWrapup = await s.executionCounts();
    if(beforeWrapup.goalOperator==='OR'&&beforeWrapup.goalsSatisfied&&await this.finishTask(rt, 'done', GOALS_SATISFIED))return;
    if(!await this.acquirePlanner(rt,true))return;
    const plannerController=new AbortController();rt.plannerAbort=plannerController;
    let resourceLease:RuntimeResourceLease|undefined;
    try{
    resourceLease=await acquireRuntimeResources(this.db,{taskID:rt.taskID,role:'planner'},plannerController.signal,
      ()=>this.emitActivity(rt.taskID,{worker:'planner',kind:'status',summary:'收尾规划正在等待执行资源',metadata:{event_type:'resource_wait',status:'waiting'}}));
    plannerController.signal.throwIfAborted();
    const model = await this.modelFor(rt, "planner");
    if (model && !rt.stopped && !rt.paused) {
      const task = await this.db.tasks().getTask(rt.taskID);
      if (rt.stopped || rt.paused) return;
      const turn=this.beginActivityTurn(rt,{worker:"planner"});
      await runPlannerRound({
        resourceLease,planningRoundID:turn.turnID,
        db: this.db, taskID: rt.taskID, expID: rt.expID,
        goal: task?.goal ?? task?.description ?? "",
        model, dataDir: this.dataDir, todos: rt.todos, hooks: this.engineHooks(rt),
        triggersText: "【本轮触发】任务超时收尾（终局判定：只 prove_goal，不派新意图）",
        maxTurns: 3, signal: plannerController.signal,
        terminalOnly: true,
        wrapupPromptOverride: PLANNER_TASK_TIMEOUT_WRAPUP,
        onActivity: turn.onActivity,nativeActivity:turn.nativeActivity,
      }).then(result=>{this.emitActivity(rt.taskID,{worker:'planner',kind:'result',metadata:{...turn.metadata,event_type:'lifecycle',status:result.aborted?'stopped':'completed'},summary:'收尾规划结束'});})
      .catch(error=>{
        const reason=executionControlReason(error,plannerController.signal);
        this.emitActivity(rt.taskID,{worker:'planner',kind:'result',metadata:{...turn.metadata,event_type:'lifecycle',status:reason?'stopped':'failed',...(reason?{stop_reason:reason}:{})},
          isError:!reason,summary:reason?'收尾规划已停止':String(error),detail:String(error)});
      })
      .finally(()=>turn.finish());
    }
    if (rt.stopped || rt.paused) return;
    }catch(error){if(plannerController.signal.aborted)return;throw error;}finally{resourceLease?.release();await this.releasePlanner(rt);}
    const counts = await s.executionCounts();
    const status = counts.goalsSatisfied ? "done" : "timeout";
    try {
      await this.finishTask(rt, status, status === "done" ? "任务超时前目标完成条件已满足" : "任务超时结束");
    } finally {
      // The supervisor can retry a failed terminal transaction; do not leave
      // deadlineLoop permanently gated behind a failed settlement attempt.
      if (!rt.stopped) rt.settling = false;
    }
  }

  // ─── 杂项 ─────────────────────────────────────────────────────────────────

  private engineHooks(rt: TaskRuntime, segment?: number, workerSignal?:AbortSignal) {
    const token=rt.lease;
    return {
      platform: this,
      assertOwnership: segment===undefined && token ? async(tx:Database)=>{
        workerSignal?.throwIfAborted();
        if(rt.stopped)throw new ExecutionControlStop('stopped');
        if(rt.paused)throw new ExecutionControlStop('paused');
        await this.coordinator.assert(rt.taskID,token,tx);
        const task=(await tx.query('SELECT paused,queued,status FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR SHARE',[rt.taskID])).rows[0];
        if(rt.stopped)throw new ExecutionControlStop('stopped');
        workerSignal?.throwIfAborted();
        if(rt.paused||task?.paused)throw new ExecutionControlStop('paused');
        if(task?.queued)throw new ExecutionControlStop('queued');
        if(!task||task.status!=='running')throw new Error('任务已结束或执行权限已撤销');
      } : undefined,
      notifyFinding: (expID: number, nodeID: number) => {
        void expID;
        // report_finding already committed a durable finding_published event.
        // Do not misclassify it as a second, urgent user control change.
        void nodeID;
        this.notify(rt.taskID);
      },
      notifyGoalMet: (expID: number, goalID: number) => {
        void expID;
        this.notify(rt.taskID);
      },
      goalsChanged: async (_expID: number) => {
        // Goal edits notify an already running scheduler; only explicit dispatch
        // or task resume may admit work or unpause the task.
        this.notify(rt.taskID, "任务目标已更新");
      },
      constraintsChanged: (_expID: number) => this.notify(rt.taskID, "操作约束已更新"),
      notifyIntent: (_expID: number, _intentID: number) => this.wakeWorkers(rt),
      dispatchIntent: async (_expID: number, intentID: number) => this.dispatchIntent(rt.taskID, intentID, segment),
      killWork: async (expID: number, intentID: number, reason: string, source?:string) => {
        void expID;
        await this.killWork(rt.taskID, intentID, reason,source);
      },
      steerWork: async (expID: number, intentID: number, message: WorkerCorrection,source?:string) => {
        void expID;
        await this.steerWork(rt.taskID, intentID, message,source);
      },
    };
  }



  private beginActivityTurn(rt: TaskRuntime, identity: {worker: string; intentID?: number; mainSeg?: number}, turnID: string = randomUUID()) {
    const writer = new LiveStreamWriter(this.db,'task',rt.expID,{worker:identity.worker,node_id:identity.intentID,main_seg:identity.mainSeg,turn_id:turnID});
    return {turnID, metadata:{turn_id:turnID},
      nativeActivity:{source:{scope:'task' as const,scopeID:rt.expID,taskID:rt.taskID},worker:identity.worker,turn_id:turnID,node_id:identity.intentID,main_seg:identity.mainSeg},
      onActivity:(a:RunnerActivity,meta:{worker:string;intentID?:number})=>this.mapActivity(rt,a,{...meta,...identity,turnID},writer),
      finish:async()=>{await rt.activityTail;await writer.close().catch(()=>undefined);}};
  }

  private mapActivity(
    rt: TaskRuntime,
    a: RunnerActivity,
    meta: { intentID?: number; worker: string; mainSeg?: number; turnID?: string },
    writer?: LiveStreamWriter,
  ): unknown {
    switch (a.kind) {
      case "assistant_delta":
        writer?.push(a);
        this.bus.emit("delta", { taskID: rt.taskID, expID: rt.expID, worker: meta.worker, nodeID: meta.intentID, mainSeg: meta.mainSeg, text: a.text, streamID: a.streamID, isThinking: a.isThinking });
        break;
      case "host_status":
        return this.emitActivity(rt.taskID,{nodeID:meta.intentID??null,worker:meta.worker,mainSeg:meta.mainSeg,kind:"status",summary:a.text,metadata:{turn_id:meta.turnID,...runnerActivityMetadata(a)}});
      case "settled":
      case "run_metadata":
        return this.emitActivity(rt.taskID,{nodeID:meta.intentID??null,worker:meta.worker,mainSeg:meta.mainSeg,kind:'status',summary:'',metadata:{turn_id:meta.turnID,...runnerActivityMetadata(a)}});
      case "assistant_message_end": {
        if (!a.text && !a.response) break;
        const stream=a.streamID,channel=a.isThinking?'thinking':'text';
        return this.emitActivity(rt.taskID, {
          nodeID: meta.intentID ?? null, worker: meta.worker, mainSeg: meta.mainSeg,
          kind: a.isThinking ? "thinking" : a.text ? "text" : "status", streamID: a.streamID,
          metadata:{turn_id:meta.turnID,...runnerActivityMetadata(a)},
          summary: a.text.slice(0, 4000), detail: a.text,
        }, stream && writer ? ()=>writer.committed(stream,channel) : undefined,
          stream && writer ? ()=>writer.deferFinal(stream,channel) : undefined);
      }
      case "tool_start":
        return this.emitActivity(rt.taskID, {
          nodeID: meta.intentID ?? null, worker: meta.worker, mainSeg: meta.mainSeg, kind: "tool_use", metadata:{turn_id:meta.turnID,...runnerActivityMetadata(a)},
          toolCallId: a.toolCallId, tool: a.toolName, summary: toolCallSummary(a.toolName, a.args),
          detail: JSON.stringify(a.args),
        });
      case "tool_end":
        return this.emitActivity(rt.taskID, {
          nodeID: meta.intentID ?? null, worker: meta.worker, mainSeg: meta.mainSeg, kind: "tool_result", metadata:{turn_id:meta.turnID,...runnerActivityMetadata(a)},
          toolCallId: a.toolCallId, tool: a.toolName, isError: a.isError,
          detail: a.text,
        });
      default:
        break;
    }
  }

  private emitActivity(taskID: number, a: Omit<EngineActivity, "taskID" | "expID">, committed?:()=>Promise<unknown>,spooled?:()=>void): Promise<unknown> | undefined {
        const rt = this.rt(taskID);
        if (!rt)
            return;
        // Journal bytes are fsynced first. Only a disk reference waits for the
        // shared DB slots; callbacks must capture stream IDs, not full bodies.
        const saved = rt.activityJournal.append({
            node_id:a.nodeID??undefined,tool_use_id:a.toolCallId,main_seg:a.mainSeg,worker:a.worker,kind:a.kind,tool:a.tool,
            is_error:a.isError,summary:a.summary,detail:a.detail,metadata:a.metadata,input_tokens:a.inputTokens,
            output_tokens:a.outputTokens,cache_read_tokens:a.cacheReadTokens,cache_write_tokens:a.cacheWriteTokens,
        },spooled).then(async()=>{await committed?.();});
        // System callers may be fire-and-forget; keep the ordering tail usable.
        // Runner callers receive `saved` and stop on failure after PI persists
        // the original transcript, instead of accumulating more tool output.
        rt.activityTail = saved.catch(() => undefined);
        return saved;
  }
}


/** 工具调用摘要：bash/命令显示原文片段；领域工具取核心参数。 */
function toolCallSummary(toolName: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  if (toolName === "bash" && typeof a["command"] === "string") {
    return a["command"].replace(/\s+/g, " ").slice(0, 120);
  }
  if (typeof a["summary"] === "string") return a["summary"].slice(0, 100);
  if (Array.isArray(a["intents"])) return `提交 ${a["intents"].length} 条意图`;
  if (typeof a["query"] === "string") return String(a["query"]).slice(0, 80);
  if (typeof a["node_id"] === "number") return `节点 #${a["node_id"]}`;
  return toolName;
}
