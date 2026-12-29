import {ensureTaskWorkspace} from '../task-workspace.js';
import {priorityHintContext} from './priority-hints.js';
import {directionFollowUpContext,directionFollowUps} from './direction-review.js';
import {nativeToolNames} from './native-tools.js';
import {pendingHumanInputSources} from '../db/human-input.js';
import {stoppedWorkerCriteria} from './worker-correction.js';
import {stoppedAcceptanceIndices} from './worker-assignment.js';
import {plannerConvergenceContext,plannerConvergenceState} from './planner-convergence.js';
import {PLANNER_FALLBACK_TOOLS} from './planner-continuation.js';
import {configuredBash,resolveShell} from '../config/execution.js';
import {targetProxy} from '../egress/upstream.js';
import {withRuntimeResources,type RuntimeResourceLease} from '../engine/runtime-resources.js';
import {ConstraintBoundary} from './constraint-boundary.js';
import {plannerContextPolicy} from './planner-context-policy.js';
import {roleContextPolicy} from './context-policy.js';
import {beginPlannerDisplayRound,finishPlannerDisplayRound,PLANNER_ROUND_SETTLEMENT_ENTRY,type PlannerRoundSettlement} from '../db/planner-rounds.js';
import {goalsBootstrap,activeBootstrap,saveBootstrapGoals,noteGoalsToolResult,usesCombinedGoals,type GoalsPhase} from '../db/goals-bootstrap.js';
import {scenarioInstructions,parseAutoScenario,parseReportSeverities} from './task-scenario.js';
import {GOALS_STAGE_TOOLS,goalsStageVariables} from './goals-policy.js';
import {assertActiveRole} from '../agent/retired-roles.js';
import {plannerReceipt,plannerReceiptContext} from './planner-grounding.js';
import {readPlannerDispatchPage} from '../db/planner-receipts.js';
import {createPlannerStateReader} from './planner-live-state.js';
import {WorkerOperationJournal} from '../db/operation-journal.js';
import {journalTools} from '../pi/operation-tools.js';
import {contextNeedBoundary} from './context-needs.js';
import {terminalExtension,TERMINAL_TOOLS} from '../pi/terminal.js';
import { applyToolBindings, disabledBuiltinTools } from './tool-bindings.js';
import { CONTEXT_LAYOUT_VERSION } from './prompt-context.js';
import {plannerSessionFile,lockPlannerSession,selectPlannerDelivery,selectIndexedPlannerDelivery,plannerCurrentState,plannerInvalidations,type PlannerRoundJournal} from './planner-memory.js';
import {syncPlannerHistory,type PlannerHistorySnapshot} from '../db/planner-history.js';
import {recoverPlannerActiveSession,preparePlannerActiveSession,type PlannerActiveSession} from './planner-active-session.js';
import {prepareAgentRunSession,acquireNativeWriter,type NativeRunSession} from './native-run-session.js';
import {plannerHostValues} from '../db/planner-host-state.js';
import {createTrackedRunner} from '../engine/runtime-config.js';
import {normalizeContract,basisVersion} from './intent-contract.js';
import {workerLaunchContext} from '../tools/context-read.js';
import {randomUUID} from 'node:crypto';
import {resolveGraphNode} from '../db/graph_view.js';
import {clampOutput} from '../tools/define.js';
import { customWorkerTools } from "../tools/custom.js";
import { roleResources } from "./resources.js";
export { applyToolBindings, disabledBuiltinTools } from './tool-bindings.js';
// 四角色装配：把提示词 + 领域工具 + 预算/guard 接到 AgentRunner 上。
// 角色不感知引擎的调度细节，引擎不感知提示词内容——只经由本文件的四个入口函数交互。

import { mkdirSync } from "node:fs";
import { open } from 'node:fs/promises';
import path from "node:path";
import {syncDirectory} from '../durable-fs.js';
import { ModelResponseError } from '../pi/diagnostic.js';
import { AgentRunner, type RunnerActivity, type ToolGuard, type ToolGuardContext } from "../pi/runner.js";
import { type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Database } from "../db/index.js";
import type { Node } from "../db/exploration.js";
import { runContext, type EngineHooks, type ToolRunContext, type TodoStore } from "../tools/context.js";
import { workerTools, plannerTools, mainTools, goalsTools } from "../tools/index.js";
import { buildGraphOverview, loadConstraints } from "../tools/index.js";
import { taskCredentials } from "../egress/credentials.js";
import {
  WORKER_WRAPUP, MAIN_WRAPUP, PLANNER_TASK_TIMEOUT_WRAPUP, PLANNER_WRAPUP,
  systemRolePrompt, constraintBlock, GENERIC_WRAPUP,
} from "./prompts.js";

/** 技能根目录在启动时配置；角色资源和模型配置在每次会话创建时读取。 */
export interface AgentEnv {
  skillsDir?: string;
  caFile?: string;
}
let agentEnv: AgentEnv = {};
export function configureAgentEnv(env: AgentEnv): void {
  agentEnv = env;
}

/** agents 表的 per-agent 运行配置（pi 同步对接）：轮数/墙钟/专属 profile/收尾词覆盖。 */
export interface AgentRunConfig {
  maxTurns: number | null; // 0=不限；null=配置行缺失，使用调用方默认
  runSeconds: number | null; // 0=不限；null=配置行缺失
  wrapupPrompt: string; // ""=内置默认
  wrapupMaxTurns: number;
  llmProfileID: number; // 0=全局激活
}
export async function agentRunConfig(db: import("../db/index.js").Database, key: string): Promise<AgentRunConfig> {
  assertActiveRole(key);
  try {
    const r = await db.query(
      `SELECT enabled, max_turns, run_seconds, wrapup_prompt, wrapup_max_turns, COALESCE(llm_profile_id,0) llm_profile_id FROM agents WHERE key=$1`,
      [key],
    );
    const row = r.rows[0] as Record<string, unknown> | undefined;
    if (row?.["enabled"] === false) throw new Error(`角色 ${key} 已禁用`);
    if (!row) return { maxTurns: null, runSeconds: null, wrapupPrompt: "", wrapupMaxTurns: 0, llmProfileID: 0 };
    return {
      maxTurns: Number(row["max_turns"] ?? 0),
      runSeconds: Number(row["run_seconds"] ?? 0),
      wrapupPrompt: String(row["wrapup_prompt"] ?? ""),
      wrapupMaxTurns: Number(row["wrapup_max_turns"] ?? 0),
      llmProfileID: Number(row["llm_profile_id"] ?? 0),
    };
  } catch (error) { throw error; }
}

/** Preserve ARTEX/editor semantics: explicit zero disables that limit, not configuration. */
export function agentBudgets(config: Pick<AgentRunConfig,'maxTurns'|'runSeconds'>,defaults:{maxTurns:number;maxDurationMs:number}) {
  return {maxTurns:config.maxTurns??defaults.maxTurns,maxDurationMs:config.runSeconds===null?defaults.maxDurationMs:config.runSeconds*1000};
}

export interface ModelSource {
  modelPolicy?: Parameters<typeof AgentRunner.create>[0]["modelPolicy"];
  modelRuntime: ModelRuntime;
  model: Parameters<typeof AgentRunner.create>[0]["model"];
  thinkingLevel?: Parameters<typeof AgentRunner.create>[0]["thinkingLevel"];
  /** false buffers user-visible assistant deltas while keeping pi's native stream/tool loop. */
  streaming?: boolean;
}

/** 领域工具豁免 guard 的名单（写工具自行鉴权 / 只读无外联）。 */
const GUARD_SKIP_TOOLS = new Set([
  "add_hint",
  'context_search','context_get','steer_work','kill_work',
  "insert_assets", "record_fact", "report_finding", "add_intent", "dispatch_intents",
  "prove_goal", "set_goals", "set_constraints", "register_user_target", "add_task_scope",
  "graph_overview", "node_detail", "search_worker_traces", "get_worker_trace", "traffic_search",
  "asset_search", "asset_get", "list_findings", "list_assets", "list_untested_assets", "todo_write",
]);
const INTERACTIVE_ROLES = new Set(['mainagent','chat','auto','pentest','reporter']);

export function workerIntentToolRestriction(allowedTools: readonly string[] | undefined, g: ToolGuardContext) {
  if (g.toolName==='ask_user' || !allowedTools?.length || allowedTools.includes(g.toolName) || GUARD_SKIP_TOOLS.has(g.toolName) ||
      (g.toolName === 'read' && g.skillDocument) ||
      ['read_tool_output','read_attachment','traffic_body','expand_index','expand_digest','list_facts'].includes(g.toolName)) return;
  return {block:true,reason:`工具不在当前意图 allowed_tools 内：${g.toolName}；意图仅允许：${allowedTools.join(', ')}。此限制独立于平台工具授权，请使用允许的工具；不能通过更换参数绕过。`};
}

/** Closing reads existing evidence; it cannot launch commands, MCP or custom exploration. */
const WORKER_SETTLEMENT_TOOLS = [
  'record_fact','report_finding','insert_assets','asset_search','asset_get',
  'context_search','context_get','node_detail','list_facts','list_findings','list_assets',
  'read','read_tool_output','read_attachment','traffic_search','traffic_body','expand_index','expand_digest','shell_read','shell_close','shell_list',
];

export interface WorkerRunInput {
  resourceLease?:RuntimeResourceLease;
  nativeActivity?:import("../pi/native-activity.js").NativeActivityIdentity;
  turnID?:string;
  signal?: AbortSignal;
  db: Database;
  taskID: number;
  expID: number;
  intent: Node;
  workerName: string;
  model: ModelSource;
  dataDir: string;
  maxTurns: number;
  maxDurationMs: number;
  hooks: EngineHooks;
  /** Drain messages received before the native runner was ready. */
  onActivity: (activity: RunnerActivity, meta: { intentID: number; worker: string }) => unknown;
  /** 引擎注入的额外 guard（执行租约与生命周期校验）。 */
  extraGuard?: ToolGuard;
  /**
   * 出口网关地址（host:port，M6）。给出时向平台自定义命令和交互终端注入
   * HTTP_PROXY/HTTPS_PROXY（值为带签名任务凭据的网关 URL）+ NO_PROXY 本机回环，
   * 网关侧做 CONNECT 级 allowlist 授权（网络层兜底，替代已删除的 MITM 录制）。
   */
  egressAddr?: string;
  egressScope?: string;
  wrapupPromptOverride?: string;
  /** Host cancellation and PI native steering. */
  onRunner?: (runner: { readonly phase:'running'|'closing'|'completed';abort(): Promise<void>;steer(message:string):Promise<'queued'|'handled'> }) => void | Promise<void>;
}

/** worker 会话文件：确定性键，断点续跑身份（Go: WorkerSessionID）。 */
export function workerSessionFile(dataDir: string, expID: number, intentID: number): string {
  return path.join(dataDir, "sessions", `exp${expID}-worker-i${intentID}.jsonl`);
}
export function mainSessionFile(dataDir: string, expID: number, segment = 0): string {
  return path.join(dataDir, "sessions", segment === 0 ? `exp${expID}-main.jsonl` : `exp${expID}-main-${segment}.jsonl`);
}

export interface RunUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface WorkerRunResult {
  aborted: boolean;
  stopReason?: "completed" | "aborted" | "budget";
  budgetReason?: 'turn_limit' | 'duration_limit' | 'token_limit';
  settlementReason?: import('../pi/runner.js').GuardSettlementReason;
  settlementDetail?: string;
  failureSource?: 'host'|'model';
  failure?: string;
  lastAssistantText: string | undefined;
  usage: RunUsage;
}
/** 包装 onActivity：累计 usage 事件（每 run 一份）。 */
function withUsageCounter(
  onActivity: (a: import("../pi/runner.js").RunnerActivity, meta: { intentID?: number; worker: string }) => unknown,
): { wrapped: (a: import("../pi/runner.js").RunnerActivity, meta: { intentID?: number; worker: string }) => unknown; usage: () => RunUsage } {
  const total: RunUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    usage: () => total,
    wrapped: (a, meta) => {
      if (a.kind === "usage") {
        total.input += a.input;
        total.output += a.output;
        total.cacheRead += a.cacheRead;
        total.cacheWrite += a.cacheWrite;
      }
      return onActivity(a, meta);
    },
  };
}

/** Environment for platform custom commands and interactive terminals. */
export function executionEnvironment(egressAddr:string|undefined,taskID:number,scope:string):Record<string,string>{
  const env=Object.fromEntries(Object.entries(process.env).filter((entry):entry is [string,string]=>entry[1]!==undefined));
  if(!egressAddr)return env;
  const creds=taskCredentials(taskID,scope);if(!creds)return env;
  const proxy=`http://${encodeURIComponent(creds.username)}:${encodeURIComponent(creds.password)}@${egressAddr}/`;
  return {...env,...(agentEnv.caFile?{NODE_EXTRA_CA_CERTS:agentEnv.caFile,SSL_CERT_FILE:agentEnv.caFile,REQUESTS_CA_BUNDLE:agentEnv.caFile,CURL_CA_BUNDLE:agentEnv.caFile}:{}),HTTP_PROXY:proxy,HTTPS_PROXY:proxy,ALL_PROXY:proxy,http_proxy:proxy,https_proxy:proxy,all_proxy:proxy,NO_PROXY:'localhost,127.0.0.1,::1',no_proxy:'localhost,127.0.0.1,::1'};
}
export async function executionTools(ctx:ToolRunContext,cwd:string,input:{egressAddr?:string;egressScope?:string;signal?:AbortSignal;extraGuard?:ToolGuard}){
  const env=executionEnvironment(input.egressAddr,ctx.taskID,input.egressScope??`${ctx.role}:${ctx.intentID??0}`);
  if(!input.egressAddr){const proxy=await targetProxy(ctx.db);for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'])env[key]=proxy;}
  const interactive=(await ctx.db.platform().getAgentByKey(ctx.role))?.interactiveShell===true;
  const shell=interactive?resolveShell(await ctx.db.platform().getSetting('shell_mode')??'auto'):undefined;
  const commandTool=input.egressAddr&&ctx.taskID>0?await configuredBash(ctx.db,cwd,env):undefined;
  const tools=await customWorkerTools(ctx,cwd,input.extraGuard,env);
  if(commandTool)tools.push(commandTool);
  return {tools,
    names:interactive?TERMINAL_TOOLS:[],extensions:interactive?[terminalExtension(cwd,env,input.signal,shell)]:[]};
}
/** Scheduler runs stop with the task; user-owned conversations retain their tools. */
export function roleExecutionGuard(ctx:ToolRunContext,extra?:ToolGuard):ToolGuard{
  return async g=>{
    await ctx.hooks.assertOwnership?.(ctx.db);
    const decision=await extra?.(g);if(decision?.block)return decision;
    if(ctx.role==='planner'&&await ctx.db.tasks().executionMode(ctx.expID)==='manual')return {block:true,reason:'任务已切换手工模式，Planner 停止操作；等待用户切回托管'};
    if(g.toolName==='ask_user'||GUARD_SKIP_TOOLS.has(g.toolName)||['read','read_tool_output','read_attachment','traffic_body','shell_read','shell_list','shell_close'].includes(g.toolName))return;
    const task=await ctx.db.tasks().getTask(ctx.taskID);
    if(task && INTERACTIVE_ROLES.has(ctx.role) && (ctx.role==='mainagent'||ctx.conversationID!==undefined))return;
    if(!task||task.paused||task.queued||['done','failed','timeout','stopped'].includes(task.status))return {block:true,reason:'任务已暂停或结束，不能执行新操作'};

  };
}

export async function runWorkerIntent(input: WorkerRunInput): Promise<WorkerRunResult> {
  return withRuntimeResources(input.db,{taskID:input.taskID,role:'worker',intentID:input.intent.id},input.signal,input.resourceLease,
    resourceLease=>runWorkerIntentAdmitted({...input,resourceLease}),
    ()=>input.onActivity?.({kind:'host_status',phase:'resource_wait',text:'正在等待执行资源；尚未加载模型会话或连接 MCP'},{worker:input.workerName,intentID:input.intent.id}));
}
async function runWorkerIntentAdmitted(input: WorkerRunInput): Promise<WorkerRunResult> {
  const active=await prepareAgentRunSession(input.db,{taskID:input.taskID,expID:input.expID,role:'worker',intentID:input.intent.id},workerSessionFile(input.dataDir,input.expID,input.intent.id),input.signal);
  try{return await runWorkerSession(input,active);}finally{await active.close();}
}
async function runWorkerSession(input:WorkerRunInput,active:NativeRunSession):Promise<WorkerRunResult>{
  const { db, taskID, expID, workerName, model, dataDir } = input;
  const intent = await db.exploration(expID).getNode(input.intent.id);
  if(!intent||intent.state!=='running'||intent.owner!==workerName||intent.payload.cancelled_by_user)throw new Error('当前 Worker 不再持有运行中的意图');
  if (intent.payload.execution_result) return {aborted:false,stopReason:'completed',lastAssistantText:String((intent.payload.execution_result as Record<string,unknown>).summary??''),usage:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  const contract = normalizeContract(intent.payload.contract,String(intent.payload.summary??''));
  const fallbackReview=typeof intent.payload.planner_fallback_round==='string';
  const runDir = ensureTaskWorkspace(dataDir,taskID,{role:'worker',intentID:intent.id});
  mkdirSync(runDir, { recursive: true });

  const ctx: ToolRunContext = runContext(db, taskID, expID, "worker", {
    workerName,
    cwd:runDir,
    intentID: intent.id,
    hooks: input.hooks,
    signal: input.signal,
  });
  const journal=new WorkerOperationJournal(ctx);
  await journal.start();
  const constraints=new ConstraintBoundary(db,expID,text=>input.onActivity?.({kind:'host_status',phase:'constraints',text},{worker:workerName,intentID:intent.id}),'worker');
  const tools = await applyToolBindings(db, "worker", workerTools(ctx));
  const disabledBuiltin = await disabledBuiltinTools(db);
  const rc = await agentRunConfig(db, "worker");
  const contextPolicy=roleContextPolicy('worker',model.model.contextWindow,await db.platform().getSetting('worker_context_budget_tokens'));

  // Keep role/Skill/tool prefixes stable. Refresh only platform assignment state
  // at request boundaries, including after compaction and session recovery.
  const anchored = await db.exploration(expID).anchorAssetIDs(intent.id);
  const assets = anchored.length > 0 ? await db.assets().getByIDs(anchored,taskID) : [];
  if(assets.length!==anchored.length)throw new Error('意图引用的资产已移除或不属于当前任务');
  const assetsJSON=clampOutput(JSON.stringify({total:assets.length,items:assets.slice(0,20).map(a=>({id:a.id,type:a.type,url:a.url,method:a.method,host:a.domain||a.ip||a.app_name})),...(assets.length?{detail_tool:'asset_get'}:{})}));
  const workerScenarioRow=(await db.query('SELECT auto_scenario,report_severities FROM tasks WHERE id=$1',[taskID])).rows[0];
  const workerScenario=parseAutoScenario(workerScenarioRow?.auto_scenario);
  const system = (await systemRolePrompt(db, "worker"))+(workerScenario
    ? `\n\n【当前自动场景上报范围】仅报告 ${parseReportSeverities(workerScenarioRow?.report_severities).join('、')} 级的已确认问题。其他观察写入事实，不调用 report_finding。`:'');

  // 首条 user：全局态势（可降级，刻意不含 coverage）。
  const overview = await workerLaunchContext(ctx,intent.id);
  const firstUser =
    `【意图相关上下文摘要（完整节点按引用查询）】\n${clampOutput(JSON.stringify(overview))}\n\n` +
    `【锚定资产索引】\n${assetsJSON}\n\n` +
    `开始执行你的意图 #${intent.id}。`;

  // The native session owns progress persistence; writes go straight to the graph.
  const counter = withUsageCounter(input.onActivity as (a: RunnerActivity, meta: { intentID?: number; worker: string }) => unknown);
  const {maxTurns,maxDurationMs} = agentBudgets(rc,{maxTurns:input.maxTurns,maxDurationMs:input.maxDurationMs});
  ctx.agentSessionState=active.snapshot;
  // PI retains process execution and output handling for task-tagged Bash.
  const execution=fallbackReview?{tools:[],names:[],extensions:[]}:await executionTools(ctx,runDir,input);
  tools.push(...execution.tools);
  const executionJournal=journalTools(journal,ctx,new Set(['bash','write','edit','http_request','shell_open','shell_send',...execution.tools.map(t=>t.name)]));
  const runner = await createTrackedRunner(db,taskID,"worker",{
    resourceLease:input.resourceLease,nativeActivity:input.nativeActivity,
    turnID:input.turnID,
    wrapExecutionTool:executionJournal,
    onSteeringInterrupt:()=>executionJournal.interruptForSteering(),
    contextLayout: CONTEXT_LAYOUT_VERSION,
    contextPolicy,
    compactionSettings:contextPolicy.compactionSettings,
    reserveSettlementTurns: 2,
    stopOnFinalResponse: true,
    contextPrefix:()=>constraints.context(),
    assignmentContext:'【当前意图】\n'+JSON.stringify({intent_id:intent.id,summary:intent.payload.summary,contract,
      ...(anchored.length?{anchor_asset_ids:anchored.slice(0,20),anchor_assets_total:anchored.length}:{})}),
    persistBoundaryContext:true,
    boundaryContext: async()=>{
      const stopped = stoppedAcceptanceIndices(contract, await stoppedWorkerCriteria(db,expID,intent.id));
      const needs=await contextNeedBoundary(ctx);
      return [await priorityHintContext(ctx),JSON.stringify({stopped_acceptance:stopped}),needs].filter(Boolean).join('\n');
    },
    intentID:intent.id,
    cwd: runDir,
    agentDir: path.join(dataDir, "pi-agent"),
    modelRuntime: model.modelRuntime,
    modelPolicy: model.modelPolicy,
    model: model.model,
    thinkingLevel: model.thinkingLevel,
    streaming: model.streaming,
    systemPrompt: system,
    customTools: tools,
    extensionFactories:execution.extensions,
    ...(fallbackReview?{}:await roleResources(db, "worker", agentEnv.skillsDir)),
    signal: input.signal, maxTurns, maxDurationMs,
    toolAllowlist: (fallbackReview?PLANNER_FALLBACK_TOOLS:
      [...nativeToolNames("worker"), "mcp__*",...execution.names, ...tools.map((t) => t.name)]).filter(n=>!disabledBuiltin.has(n)),
    resumeSessionPath: active.file,
    canonicalSessionPath:active.canonical,flushNativeSession:active.flush,
    onSessionCompacted:async manager=>{await active.compact(manager);},
    archiveDiagnostics:active.diagnostics,
    wrapup: async ({reason}) => {
      // Natural completion ends immediately, including runs with no new observations.
      if (reason === 'settled') return undefined;
      return { prompt: input.wrapupPromptOverride ?? (rc.wrapupPrompt || WORKER_WRAPUP) };
    },
    maxWrapupTurns: rc.wrapupMaxTurns || 2,
    settlementTools: WORKER_SETTLEMENT_TOOLS,
    guard: async (g) => {
      await active.flush();
      const constraintDecision=await constraints.guard(g.toolName);if(constraintDecision)return constraintDecision;
      const current = await db.exploration(expID).getNode(intent.id);
      if (!current || current.state !== 'running' || current.owner!==workerName || current.payload.cancelled_by_user) return {block:true,reason:'当前意图已停止或归属已改变，禁止继续执行'};
      if (current.payload.execution_result) return {block:true,reason:'结果已提交，请结束当前会话'};
      const restriction=workerIntentToolRestriction(contract.allowed_tools,g);
      if(restriction)return restriction;
      // 执行租约和调用方生命周期校验。
      if (input.extraGuard) {
        const d = await input.extraGuard(g);
        if (d?.block) return d;
      }
      // 当前意图的依据版本仍须有效。
      if (GUARD_SKIP_TOOLS.has(g.toolName)||WORKER_SETTLEMENT_TOOLS.includes(g.toolName)) return undefined;
      for(const ref of contract.basis){
        try{
          const source=await resolveGraphNode(db,taskID,expID,ref.node_id);
          if(!['fact','finding'].includes(source.node.kind)||!['confirmed','origin'].includes(source.node.state))
            return {block:true,settle:'basis_unavailable',reason:`当前意图依据 #${ref.node_id} 已撤销或不再有效，停止新探测，写回已有观察并总结阻塞原因，交 Planner 重新评估。本次调用在执行前被拒绝，未启动命令或发送新请求。`};
          if(basisVersion({version:source.node.content_version??0,report_revision:source.node.report_revision})!==basisVersion(ref))return {block:true,settle:'basis_changed',reason:`当前意图依据 #${ref.node_id} 已变化（v${ref.version} → v${source.node.content_version}），停止新探测，写回已有观察并总结未完成原因，交 Planner 重新评估。本次调用在执行前被拒绝，未启动命令或发送新请求。`};
        }catch{return {block:true,settle:'basis_unavailable',reason:`当前意图依据 #${ref.node_id} 不再可读，停止访问相关资源并总结阻塞原因，交 Planner 重新评估。本次调用在执行前被拒绝，未启动命令或发送新请求。`};}
      }
    },
    onActivity: (a) => counter.wrapped(a, { intentID: intent.id, worker: workerName }),
  });
  try {
    ctx.sessionEntries=()=>runner.sessionEntries;
    await input.onRunner?.({ get phase(){return runner.phase;},abort: () => runner.abort(),steer:message=>runner.steer(message) });
    const res = await runner.prompt(firstUser);
    await runner.acknowledgeNativeActivities();
    return { ...res, settlementDetail:runner.settlementDetail, usage: counter.usage() };
  } catch (error) {
    // Preserve already-metered usage and domain writes on provider/compaction failures.
    return {aborted:input.signal?.aborted===true,stopReason:input.signal?.aborted?'aborted':undefined,
      settlementReason:runner.settlementReason,settlementDetail:runner.settlementDetail,
      failureSource:error instanceof ModelResponseError?'model':'host',lastAssistantText:undefined,failure:error instanceof Error?error.message:String(error),usage:counter.usage()};
  } finally { await runner.dispose(); }
}

export interface PlannerRoundInput {
  resourceLease?:RuntimeResourceLease;
  nativeActivity?:import("../pi/native-activity.js").NativeActivityIdentity;
  egressAddr?:string;egressScope?:string;extraGuard?:ToolGuard;
  dispatchCapacity?: number;
  planningRoundID?:string;
  changes?:unknown[];
  events?:unknown[];
  contextEventIDs?:number[];
  terminalOnly?: boolean;
  signal?: AbortSignal;
  db: Database;
  taskID: number;
  expID: number;
  goal: string;
  model: ModelSource;
  dataDir: string;
  todos: TodoStore;
  hooks: EngineHooks;
  /** 本轮触发事件的可读渲染（worker 完成/报洞/目标变更…）。 */
  triggersText: string;
  maxTurns: number;
  wrapupPromptOverride?: string;
  onActivity: (activity: RunnerActivity, meta: { worker: string }) => unknown;
}

export interface PlannerRoundResult {
  sessionRestore?:{projected:boolean;sourceEntries:number;activeEntries:number};
  planningTitle?:string|null;
  aborted: boolean;
  stopReason?: "completed" | "aborted" | "budget";
  lastAssistantText: string | undefined;
  usage: RunUsage;
  settlement?:PlannerRoundSettlement;
  moreContext?:boolean;
}

/** Native file session survives rounds. The lock covers writes, tools and disposal. */
export async function runPlannerRound(input: PlannerRoundInput): Promise<PlannerRoundResult> {
  return withRuntimeResources(input.db,{taskID:input.taskID,role:'planner'},input.signal,input.resourceLease,
    resourceLease=>runPlannerRoundAdmitted({...input,resourceLease}),
    ()=>input.onActivity?.({kind:'host_status',phase:'resource_wait',text:'正在等待执行资源；尚未加载模型会话或连接 MCP'},{worker:'planner'}));
}
async function runPlannerRoundAdmitted(input: PlannerRoundInput): Promise<PlannerRoundResult> {
  const unlock=await lockPlannerSession(input.db,input.expID,input.signal);
  let releaseWriter:(()=>Promise<void>)|undefined;
  try{
    await input.hooks.assertOwnership?.(input.db);
    const original=plannerSessionFile(input.dataDir,input.expID);
    releaseWriter=await acquireNativeWriter(input.db,original,unlock.signal);
    await recoverPlannerActiveSession(original);
    const history=await syncPlannerHistory(input.db,input.taskID,input.expID,original,unlock.signal);
    const active=await preparePlannerActiveSession(input.db,history,original);
    const planningRoundID=input.planningRoundID??randomUUID();
    try {
      await beginPlannerDisplayRound(input.db,input.expID,planningRoundID,input.terminalOnly?undefined:input.taskID);
      const result=await runPlannerSession({...input,planningRoundID,signal:unlock.signal},history,active);
      await finishPlannerDisplayRound(input.db,input.expID,planningRoundID,result.planningTitle??null);
      return {...result,sessionRestore:{projected:active.projected,sourceEntries:active.sourceEntries,activeEntries:active.activeEntries}};
    } catch(error) {
      await finishPlannerDisplayRound(input.db,input.expID,planningRoundID,null);
      throw error;
    }finally{await active.close();}
  }finally{try{await releaseWriter?.();}finally{await unlock();}}
}

async function runPlannerSession(input:PlannerRoundInput,history?:PlannerHistorySnapshot,active?:PlannerActiveSession):Promise<PlannerRoundResult>{
  const { db, taskID, expID, goal, model, dataDir, todos } = input;
  const planningRoundID=input.planningRoundID??randomUUID();
  const ctx: ToolRunContext = runContext(db, taskID, expID, "planner", { todos, hooks: input.hooks,planningRoundID });
  const constraints=new ConstraintBoundary(db,expID,text=>input.onActivity?.({kind:'host_status',phase:'constraints',text},{worker:'planner'}),'planner');
  const executionGuard=roleExecutionGuard(ctx,input.extraGuard);
  const tools = await applyToolBindings(db, "planner", plannerTools(ctx).filter((t) => !input.terminalOnly || !["add_intent", "add_hint", "add_task_scope", "steer_work", "kill_work"].includes(t.name)));
  const disabled = await disabledBuiltinTools(db, "planner");
  const prc = await agentRunConfig(db, "planner");
  const plannerBudget = agentBudgets(prc,{maxTurns:input.maxTurns,maxDurationMs:120_000});
  const contextPolicy=plannerContextPolicy(model.model.contextWindow,await db.platform().getSetting('planner_context_budget_tokens'));
  // A task already past its deadline only permits the host's bounded final review.
  if(input.terminalOnly){
    plannerBudget.maxTurns=plannerBudget.maxTurns>0?Math.min(plannerBudget.maxTurns,input.maxTurns):input.maxTurns;
    plannerBudget.maxDurationMs=plannerBudget.maxDurationMs>0?Math.min(plannerBudget.maxDurationMs,120_000):120_000;
  }
  const scenarioRow=(await db.query('SELECT auto_scenario,report_severities FROM tasks WHERE id=$1',[taskID])).rows[0];
  const autoScenario=parseAutoScenario(scenarioRow?.auto_scenario);
  const system = (await systemRolePrompt(db, "planner", { Goal: goal }, input.terminalOnly, input.terminalOnly ? input.wrapupPromptOverride : undefined))
    +(autoScenario?'\n\n'+scenarioInstructions(autoScenario,parseReportSeverities(scenarioRow?.report_severities)): '');

  const overview = await buildGraphOverview(ctx);
  overview.asset_readers=tools.filter(t=>['asset_search','asset_get'].includes(t.name)).map(t=>t.name);
  // Todos are included once in their complete bounded block below.
  delete overview.todos;

  const workDir = ensureTaskWorkspace(dataDir,taskID,{role:'planner'});
  ctx.cwd=workDir;
  mkdirSync(workDir, { recursive: true });
  const execution=await executionTools(ctx,workDir,input);
  tools.push(...execution.tools);
  const plannerCounter = withUsageCounter(input.onActivity);
  let sessionEntries:()=>readonly import('@earendil-works/pi-coding-agent').SessionEntry[]=()=>[];
  let finalActivity:Extract<RunnerActivity,{kind:'assistant_message_end'}>|undefined;
  const runner = await createTrackedRunner(db,taskID,"planner",{
    resourceLease:input.resourceLease,nativeActivity:input.nativeActivity,
    turnID:input.planningRoundID,
    persistBoundaryContext:true,
    contextLayout: CONTEXT_LAYOUT_VERSION,
    cwd: workDir,
    extensionFactories:execution.extensions,
    guard:async g=>{await active?.flush();return (await constraints.guard(g.toolName))??await executionGuard(g);},
    settlementTools:[...GUARD_SKIP_TOOLS,"read","read_tool_output","read_attachment","traffic_body","shell_read","shell_list","shell_close"],
    contextPrefix:()=>constraints.context(),
    boundaryContext:async()=>{
      await input.hooks.assertOwnership?.(db);
      const task=(await db.query('SELECT *,task_display_status(id) AS display_status FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskID])).rows[0];
      if(!task||Number(task.exploration_id)!==expID)throw new Error('Planner 任务已删除或归属变化');
      const currentOverview=await buildGraphOverview(ctx,{currentOnly:true});
      const state=plannerCurrentState(currentOverview,currentOverview.todos);
      const waiting=await pendingHumanInputSources(db,taskID);
      if(waiting.length)state.waiting_for_input=waiting;
      const convergence=await plannerConvergenceState(db,taskID,expID,{forPrompt:true});
      const followUps=await directionFollowUps(ctx);
      const needs=await contextNeedBoundary(ctx);
      const hints = await priorityHintContext(ctx);
      if (hints) delete state.active_hints;
      return JSON.stringify({priority_hints:hints,
        current:{task_goal:task.goal??goal,task_status:task.display_status,...state},
        evidence_index:{...plannerConvergenceContext(convergence),...(followUps.total?{follow_ups:directionFollowUpContext(followUps)}:{})},
        context_needs:needs,
        waiting_instruction:waiting.length?'waiting_for_input 正在等待用户回答；不要重复派单或因等待而纠偏。':''});
    },
    agentDir: path.join(dataDir, "pi-agent"),
    modelRuntime: model.modelRuntime,
    modelPolicy: model.modelPolicy,
    model: model.model,
    thinkingLevel: model.thinkingLevel,
    streaming: model.streaming,
    systemPrompt: system,
    customTools: tools,
    ...await roleResources(db, "planner", agentEnv.skillsDir),
    signal: input.signal, ...plannerBudget,
    toolAllowlist: [...nativeToolNames("planner"), "mcp__*", ...execution.names, ...tools.map((t) => t.name)].filter((name) => !disabled.has(name)),
    resumeSessionPath:active?.file??plannerSessionFile(dataDir,expID),
    canonicalSessionPath:plannerSessionFile(dataDir,expID),flushNativeSession:active?.flush,
    onSessionCompacted:async manager=>{await active?.rebase(manager,()=>syncPlannerHistory(db,taskID,expID,plannerSessionFile(dataDir,expID),input.signal));},
    archiveDiagnostics:active?.diagnostics,
    contextPolicy,
    compactionSettings:contextPolicy.compactionSettings,
    wrapup: async ({reason}) => {
      if(reason!=='settled')return {prompt:(input.wrapupPromptOverride??(input.terminalOnly?PLANNER_TASK_TIMEOUT_WRAPUP:prc.wrapupPrompt||PLANNER_WRAPUP))};
      return undefined;
    },
    maxWrapupTurns: prc.wrapupMaxTurns || 1,
    onActivity: (a) => {
      // Model text is retained by native PI, but isn't a verified execution result.
      // Buffer visible prose until the host can publish a deterministic receipt.
      if(a.kind==='assistant_delta'&&!a.isThinking)return;
      if(a.kind==='assistant_message_end'&&!a.isThinking){finalActivity=a;return;}
      return plannerCounter.wrapped(a, { worker: "planner" });
    },
  });
  try {
    sessionEntries=()=>runner.sessionEntries;
    ctx.sessionEntries=sessionEntries;
    ctx.plannerLeaf=()=>runner.sessionLeafId;
    ctx.plannerState=createPlannerStateReader(()=>({count:runner.sessionEntries.length,leaf:runner.sessionLeafId}),async()=>{
      await active?.flush();return syncPlannerHistory(db,taskID,expID,plannerSessionFile(dataDir,expID),input.signal);
    });
    // Historical recall uses the transcript at runner start. The current query,
    // delivery and its tool output must not become their own search results.
    if(history&&history.sessionID!==runner.sessionId)throw new Error('Planner 原始会话与历史索引身份不一致');
    const historyEntries=history?undefined:runner.sessionEntries;
    ctx.plannerSession={identity:()=>`${taskID}:${expID}:${runner.sessionId}`,...(history?{index:history}:{entries:()=>historyEntries!})};
    const changes=input.changes??[],contextIDs=input.contextEventIDs??[];
    const invalidations=await plannerInvalidations(db,expID,contextIDs,changes);
    const deliveryArgs={taskID,expID,overview,todos:todos.get(expID),changes:[...changes,...invalidations],events:input.events??[],contextIDs,triggers:input.triggersText};
    const {delivery,recovered}=history?await selectIndexedPlannerDelivery(db,history,runner,deliveryArgs):selectPlannerDelivery(runner,deliveryArgs);
    ctx.plannerDelivery={sessionID:runner.sessionId,deliveryID:delivery.id};
    const moreContext=(input.contextEventIDs??[]).some(id=>!delivery.contextIDs.includes(id))||
      (input.events??[]).some(e=>!delivery.wakeupIDs.includes(Number((e as {id:number}).id)));
    const journalSettlement=async(status:PlannerRoundSettlement['status'],completion?:PlannerRoundJournal['completion'])=>{
      if(input.terminalOnly)return;
      const settlement={roundID:planningRoundID,status,contextIDs:delivery.contextIDs,wakeupIDs:delivery.wakeupIDs};
      runner.appendSessionEntry(PLANNER_ROUND_SETTLEMENT_ENTRY,{settlement,completion} satisfies PlannerRoundJournal);
      // Make the outcome recoverable before grounded receipts, UI updates, or
      // queue settlement issue further database queries.
      await active?.flush();
      if(active&&!active.projected){
        const file=await open(active.file,'r+');
        try{await file.sync();}finally{await file.close();}
        await syncDirectory(path.dirname(active.file));
      }
      return settlement;
    };
    if(recovered){
      const settlement=await journalSettlement('replayed');
      const indexed=history?(await plannerHostValues<Awaited<ReturnType<typeof plannerReceipt>>>(db,history,'result',[delivery.id])).get(delivery.id):undefined;
      const prior=runner.sessionEntries.findLast(e=>e.type==='custom'&&e.customType==='planner_grounded_result'&&
        (e.data as {delivery_id?:string}).delivery_id===delivery.id);
      const saved=indexed??(prior?.type==='custom'?prior.data as Awaited<ReturnType<typeof plannerReceipt>>:
        await plannerReceipt(ctx,runner.sessionEntries,delivery.id,recovered.stopReason??'completed'));
      if(!prior&&!indexed)runner.appendSessionEntry('planner_grounded_result',saved);
      await runner.acknowledgeNativeActivities();
      return {...recovered,lastAssistantText:saved.summary,planningTitle:saved.planning_title??null,settlement,moreContext,usage:plannerCounter.usage()};
    }
    const savedInput=await ctx.plannerState();
    if(!savedInput||!(await readPlannerDispatchPage(db,savedInput,delivery.id,{leafID:runner.sessionLeafId})).input_saved)
      await runner.appendContextOnce(`planner:${delivery.id}`,delivery.input);
    const res = await runner.prompt('按最新宿主状态处理本轮变化。').catch(async error=>{
      if(error instanceof ModelResponseError&&!input.signal?.aborted)await journalSettlement('failed');
      throw error;
    });
    const completed=!res.aborted&&res.stopReason==='completed';
    const settlement=completed?await journalSettlement('completed',{deliveryID:delivery.id,result:{aborted:false,stopReason:'completed',lastAssistantText:undefined}}):
      res.stopReason==='budget'&&!input.signal?.aborted?await journalSettlement('budget'):undefined;
    const checked=await plannerReceipt(ctx,runner.sessionEntries,delivery.id,res.stopReason??'completed');
    runner.appendSessionEntry('planner_grounded_result',checked);
    res.lastAssistantText=checked.summary;
    await plannerCounter.wrapped({...finalActivity,kind:'assistant_message_end',text:checked.summary,final:true}, {worker:'planner'});
    if(completed){
      await input.hooks.assertOwnership?.(db);
      await runner.appendContextOnce(`planner-receipt:${delivery.id}`,plannerReceiptContext(checked));
      if(input.terminalOnly)runner.appendSessionEntry('planner_delivery_completed',{deliveryID:delivery.id,result:{aborted:false,stopReason:'completed',lastAssistantText:res.lastAssistantText}});
    }
    await runner.acknowledgeNativeActivities();
    return { ...res,settlement,moreContext,planningTitle:checked.planning_title??null,usage: plannerCounter.usage() };
  } finally { await runner.dispose(); }
}

export interface MainChatInput {
  resourceLease?:RuntimeResourceLease;
  nativeActivity?:import("../pi/native-activity.js").NativeActivityIdentity;
  turnID?:string;
  egressAddr?:string;egressScope?:string;extraGuard?:ToolGuard;
  images?: import("../evidence/attachments.js").ChatImage[];
  signal?: AbortSignal;
  segment?: number;
  db: Database;
  taskID: number;
  expID: number;
  goal: string;
  model: ModelSource;
  dataDir: string;
  hooks: EngineHooks;
  message: string;
  userMessage?: string;
  maxTurns: number;
  onActivity: (activity: RunnerActivity, meta: { worker: string }) => unknown;
  onRunner?: (runner: {readonly phase:'running'|'closing'|'completed';steer(message:string):Promise<'queued'|'handled'>}) => void;
}

/** mainagent：可恢复文件会话（exp<id>-main），人的每条消息驱动一轮。 */
export async function runMainChat(input: MainChatInput): Promise<WorkerRunResult> {
  return withRuntimeResources(input.db,{taskID:input.taskID,role:'mainagent',mainSegment:input.segment??0},input.signal,input.resourceLease,
    resourceLease=>runMainChatAdmitted({...input,resourceLease}),
    ()=>input.onActivity?.({kind:'host_status',phase:'resource_wait',text:'正在等待执行资源；尚未加载模型会话或连接 MCP'},{worker:'mainagent'}));
}
async function runMainChatAdmitted(input: MainChatInput): Promise<WorkerRunResult> {
  const active=await prepareAgentRunSession(input.db,{taskID:input.taskID,expID:input.expID,role:'mainagent',mainSeg:input.segment??0},mainSessionFile(input.dataDir,input.expID,input.segment),input.signal);
  try{return await runMainSession(input,active);}finally{await active.close();}
}
async function runMainSession(input:MainChatInput,active:NativeRunSession):Promise<WorkerRunResult>{
  const { db, taskID, expID, goal, model, dataDir } = input;
  const receipts:unknown[]=[];
  const hooks:EngineHooks={...input.hooks,dispatchIntent:input.hooks.dispatchIntent?async(exp,id)=>{const receipt=await input.hooks.dispatchIntent!(exp,id);receipts.push(receipt??{intent_id:id,status:'submitted'});return receipt;}:undefined};
  const ctx: ToolRunContext = runContext(db, taskID, expID, "mainagent", { hooks,mainSegment:input.segment??0,userMessage:input.userMessage??input.message });
  const tools = await applyToolBindings(db, "mainagent", mainTools(ctx));
  const disabled = await disabledBuiltinTools(db, "mainagent");
  const system = await systemRolePrompt(db, "mainagent", { Goal: input.goal });
  const workDir = ensureTaskWorkspace(dataDir,taskID,{role:'mainagent'});
  ctx.cwd=workDir;
  mkdirSync(workDir, { recursive: true });
  ctx.agentSessionState=active.snapshot;
  const mainCounter = withUsageCounter(input.onActivity);
  const rc = await agentRunConfig(db, "mainagent");
  const execution=await executionTools(ctx,workDir,input);
  tools.push(...execution.tools);
  const runner = await createTrackedRunner(db,taskID,"mainagent",{
    resourceLease:input.resourceLease,nativeActivity:input.nativeActivity,
    turnID:input.turnID,mainSegment:input.segment??0,
    persistBoundaryContext:true,
    contextLayout: CONTEXT_LAYOUT_VERSION,
    stopWhen:async()=>receipts.length>0,
    guard:async g=>{await active.flush();return roleExecutionGuard(ctx,input.extraGuard)(g);},
    extensionFactories:execution.extensions,
    boundaryContext:async()=>{
      // A restored Main transcript can contain an old overview. Supply current
      // lifecycle state through PI's existing context hook, without another turn.
      const task=(await db.query('SELECT goal,goal_operator,execution_mode,task_goals_satisfied(exploration_id) completion_satisfied,task_display_status(id) AS status,task_display_reason(id) AS reason FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskID])).rows[0];
      const goals=await db.query("SELECT id,goal_display_state(id) state FROM exploration_nodes WHERE exploration_id=$1 AND kind='goal' ORDER BY id LIMIT 10",[expID]);
      return constraintBlock(await loadConstraints(db,expID))+
        '\n【当前任务实时状态】\n'+JSON.stringify({task_goal:task?.goal??goal,execution_mode:task?.execution_mode,
          planner_scheduling:task?.execution_mode==='manual'?'停止自动规划；add_hint 仅保存待办，需用户在顶部切回托管后才会处理。主 Agent 可按用户要求直接下发意图。':'托管模式；任务运行时自动规划。',
          goal_completion:{operator:task?.goal_operator??"AND",satisfied:task?.completion_satisfied===true},task_status:task?.status,status_reason:task?.reason,paused:task?.status==='paused',goals:goals.rows});
    },
    settlementTools:[...GUARD_SKIP_TOOLS,"read","read_tool_output","read_attachment","traffic_body","shell_read","shell_list","shell_close"],
    cwd: workDir,
    agentDir: path.join(dataDir, "pi-agent"),
    modelRuntime: model.modelRuntime,
    modelPolicy: model.modelPolicy,
    model: model.model,
    thinkingLevel: model.thinkingLevel,
    streaming: model.streaming,
    systemPrompt: system,
    customTools: tools,
    ...await roleResources(db, "mainagent", agentEnv.skillsDir),
    signal: input.signal, ...agentBudgets(rc,{maxTurns:input.maxTurns,maxDurationMs:120_000}),
    toolAllowlist: [...nativeToolNames("mainagent"),"mcp__*",...execution.names, ...tools.map((t) => t.name)].filter((name) => !disabled.has(name)),
    resumeSessionPath: active.file,
    canonicalSessionPath:active.canonical,flushNativeSession:active.flush,
    onSessionCompacted:async manager=>{await active.compact(manager);},
    archiveDiagnostics:active.diagnostics,
    sessionDir: path.join(dataDir, "sessions"),
    wrapup: ({reason}) => (reason !== 'settled' ? { prompt: rc.wrapupPrompt || MAIN_WRAPUP } : undefined),
    maxWrapupTurns: rc.wrapupMaxTurns || 1,
    onActivity: (a) => mainCounter.wrapped(a, { worker: "main" }),
  });
  try {
    const feedback=(await db.query("SELECT a.id,a.node_id,a.detail,a.summary,a.metadata FROM activity a WHERE a.exploration_id=$1 AND a.main_seg=$2 AND a.metadata ? 'worker_feedback' AND CASE WHEN a.node_id IS NOT NULL THEN exploration_node_readable(a.exploration_id,a.node_id) WHEN (a.metadata->'worker_feedback'->>'intent_id') ~ '^[0-9]+$' THEN exploration_node_readable(a.exploration_id,(a.metadata->'worker_feedback'->>'intent_id')::bigint) ELSE false END ORDER BY a.id DESC LIMIT 20",[expID,input.segment??0])).rows.reverse();
    const delivered=await active.deliveredContextKeys(feedback.map(e=>`worker-feedback:${e.id}`));
    for(const entry of feedback)if(!delivered.has(`worker-feedback:${entry.id}`))await runner.appendContextOnce(`worker-feedback:${entry.id}`,`【Worker 回传摘要，完整结果按 node:${entry.node_id??(entry.metadata as {worker_feedback?:{intent_id?:number}})?.worker_feedback?.intent_id??"未知"} 的 output 视图续读】\n${Array.from(String(entry.detail??entry.summary)).slice(0,180).join('')}`);
    const running=runner.prompt(input.message,input.images);
    input.onRunner?.({get phase(){return runner.phase;},steer:message=>runner.steer(message)});
    const res = await running;
    if(receipts.length){
      const text=`已提交工作：${JSON.stringify(receipts)}。后续结果将回传本会话。`;
      await runner.appendContextOnce(`dispatch-receipt:${randomUUID()}`,text);
      await input.onActivity({kind:'assistant_message_end',text,final:true},{worker:'main'});
      await runner.acknowledgeNativeActivities();
      return {...res,aborted:false,stopReason:'completed',lastAssistantText:text,usage:mainCounter.usage()};
    }
    await runner.acknowledgeNativeActivities();
    return { ...res, usage: mainCounter.usage() };
  } finally { await runner.dispose(); }
}

export interface GoalsRunInput {
  resourceLease?:RuntimeResourceLease;
  nativeActivity?:import("../pi/native-activity.js").NativeActivityIdentity;
  turnID?:string;
  hooks?: EngineHooks;
  onActivity?: (activity: RunnerActivity, meta: {worker:string})=>unknown;
  signal?: AbortSignal;
  db: Database;
  taskID: number;
  expID: number;
  model: ModelSource;
  dataDir: string;
  description: string;
  maxTurns?: number;
}

/** goals：任务创建时的一次性目标分解；内存会话，仅缺少目标提交时提醒保存。 */
export async function runGoalsDecompose(input: GoalsRunInput): Promise<WorkerRunResult> {
  return withRuntimeResources(input.db,{taskID:input.taskID,role:'goals'},input.signal,input.resourceLease,
    resourceLease=>runGoalsDecomposeAdmitted({...input,resourceLease}),
    ()=>input.onActivity?.({kind:'host_status',phase:'resource_wait',text:'正在等待执行资源；尚未加载模型会话或连接 MCP'},{worker:'goals'}));
}
async function runGoalsDecomposeAdmitted(input: GoalsRunInput): Promise<WorkerRunResult> {
  const bootstrap=await goalsBootstrap(input.db,input.taskID);
  if(usesCombinedGoals(bootstrap?.policy))return runCombinedGoals(input);
  if(bootstrap)return runIsolatedGoals(input);
  return runLegacyGoalsDecompose(input);
}
async function runLegacyGoalsDecompose(input: GoalsRunInput): Promise<WorkerRunResult> {
  const { db, taskID, expID, model, dataDir } = input;
  const goalCounter=withUsageCounter(input.onActivity??(()=>{}));
  const gc=await agentRunConfig(db, "goals"),disabled=await disabledBuiltinTools(db,"goals");
  const ctx: ToolRunContext = runContext(db, taskID, expID, "goals", {hooks:input.hooks??{}});
  const tools = await applyToolBindings(db, "goals", goalsTools(ctx));
  if(!tools.some(t=>t.name==='set_goals'))throw new Error('Goals 的 set_goals 已禁用，无法提交目标');
  const system = await systemRolePrompt(db, "goals");
  const workDir = ensureTaskWorkspace(dataDir,taskID,{role:'goals'});
  ctx.cwd=workDir;
  mkdirSync(workDir, { recursive: true });
  const execution=await executionTools(ctx,workDir,{signal:input.signal});
  tools.push(...execution.tools);
  let turns = 0;
  let goalsSaved = false;
  const runner = await createTrackedRunner(db,taskID,"goals",{
    resourceLease:input.resourceLease,nativeActivity:input.nativeActivity,
    turnID:input.turnID,
    stopWhen:async()=>goalsSaved,
    cwd: workDir,
    agentDir: path.join(dataDir, "pi-agent"),
    modelRuntime: model.modelRuntime,
    modelPolicy: model.modelPolicy,
    model: model.model,
    thinkingLevel: model.thinkingLevel,
    streaming: model.streaming,
    systemPrompt: system,
    customTools: tools,
    ...await roleResources(db,"goals",agentEnv.skillsDir),
    extensionFactories:execution.extensions,
    toolAllowlist: [...nativeToolNames('goals'),'mcp__*',...execution.names,...tools.map((t) => t.name)].filter(name=>!disabled.has(name)),
    signal: input.signal, ...agentBudgets(gc,{maxTurns:input.maxTurns??8,maxDurationMs:120_000}),
    inMemory: true,
    wrapup: () => goalsSaved ? undefined : {prompt:gc.wrapupPrompt||GENERIC_WRAPUP},
    maxWrapupTurns: gc.wrapupMaxTurns||1,
    onActivity:a=>{if(a.kind==='tool_end'&&a.toolName==='set_goals'&&!a.isError)goalsSaved=true;return goalCounter.wrapped(a,{worker:"goals"});},
    onRawEvent: (ev) => {
      if (ev.type === "turn_end") turns++;
    },
  });
  try {
  const taskGoal = (await db.tasks().getTask(taskID))?.goal ?? input.description;
  const res = await runner.prompt(`【任务目标】\n${taskGoal}\n\n【任务描述】\n${input.description}\n\n请先抽取操作约束（如有），再分解目标并调用 set_goals 提交。`);
  if(!res.aborted&&!goalsSaved)throw new Error('Goals 未保存可验收目标');
  return { ...res, usage: goalCounter.usage() };
  } finally { await runner.dispose(); }
}

/** Separate native sessions: neither previous messages nor domain compaction can leak description into objectives. */
async function runIsolatedGoals(input:GoalsRunInput):Promise<WorkerRunResult>{
 const {db,taskID,expID,model,dataDir}=input;
 const counter=withUsageCounter(input.onActivity??(()=>{}));
 let state=(await goalsBootstrap(db,taskID))!;
 const completed=():WorkerRunResult=>({aborted:false,stopReason:'completed',lastAssistantText:undefined,usage:counter.usage()});
 if(state.phase==='completed')return completed();
 const ctx=runContext(db,taskID,expID,'goals',{hooks:input.hooks??{},signal:input.signal});
 await db.transaction(tx=>activeBootstrap(ctx,tx));
 await agentRunConfig(db,'goals');
 if(!(await applyToolBindings(db,'goals',goalsTools({...ctx,goalsPhase:'objectives'}))).some(t=>t.name==='set_goals'))throw new Error('Goals 的 set_goals 已禁用，初始化暂停');
 const phaseRun=async(phase:GoalsPhase)=>{
  const config=await agentRunConfig(db,'goals');
  const phaseCtx={...ctx,goalsPhase:phase};
  const tools=(await applyToolBindings(db,'goals',goalsTools(phaseCtx))).filter(t=>(GOALS_STAGE_TOOLS[phase] as readonly string[]).includes(t.name));
  const cwd=ensureTaskWorkspace(dataDir,taskID,{role:'goals',phase});mkdirSync(cwd,{recursive:true});phaseCtx.cwd=cwd;
  const errors=new Set<string>();
  await input.onActivity?.({kind:'host_status',phase,text:phase==='constraints'?'阶段一：提取原文约束与目标资产':'阶段二：仅拆解目标栏'}, {worker:'goals'});
  const runner=await createTrackedRunner(db,taskID,'goals',{
    resourceLease:input.resourceLease,nativeActivity:input.nativeActivity,
   turnID:input.turnID,
   ...model,cwd,agentDir:path.join(dataDir,'pi-agent'),inMemory:true,goalsPhase:phase,
   systemPrompt:await systemRolePrompt(db,'goals',goalsStageVariables(state.goal,state.description,phase))+'\n\n本阶段可用写入工具：'+GOALS_STAGE_TOOLS[phase].join('、')+'。仅调用实际提供的工具；其余步骤由后续阶段处理。',
   customTools:tools,toolAllowlist:tools.map(t=>t.name),signal:input.signal,
   ...agentBudgets(config,{maxTurns:input.maxTurns??8,maxDurationMs:120_000}),
   maxWrapupTurns:config.wrapupMaxTurns||1,wrapup:phase==='objectives'?()=>({prompt:GENERIC_WRAPUP}):undefined,
   stopWhen:async()=>phase==='objectives'&&(await goalsBootstrap(db,taskID))?.phase==='completed',
   onRequestSize:async()=>{await db.transaction(tx=>activeBootstrap(phaseCtx,tx));await agentRunConfig(db,'goals');if(phase==='objectives'&&!(await applyToolBindings(db,'goals',goalsTools(phaseCtx))).some(t=>t.name==='set_goals'))throw new Error('Goals 的 set_goals 已禁用，初始化暂停');},
   guard:async()=>{await db.transaction(tx=>activeBootstrap(phaseCtx,tx));return undefined;},
   onActivity:a=>{if(a.kind==='tool_end'){if(a.isError)errors.add(a.toolName);else errors.delete(a.toolName);}return counter.wrapped(a,{worker:'goals'});},
  });
  try{
   const result=await runner.prompt(phase==='constraints'?`【目标栏原文】\n${state.goal}\n\n【描述原文；仅供约束与资产提取】\n${state.description}`:`【目标栏原文】\n${state.goal}`);
   input.signal?.throwIfAborted();
   if(phase==='objectives'&&(await goalsBootstrap(db,taskID))?.phase==='completed')return;
   if(result.aborted||result.stopReason!=='completed'||errors.size)throw new Error(`Goals ${phase} 阶段未完成：${result.stopReason} ${[...errors].join(',')}`);
  }finally{await runner.dispose();}
 };
 if(state.phase==='constraints'){
  await phaseRun('constraints');
  await db.transaction(async tx=>{await activeBootstrap(ctx,tx);await tx.query("UPDATE goals_bootstrap SET phase='objectives',updated_at=now() WHERE task_id=$1 AND phase='constraints'",[taskID]);});
  state=(await goalsBootstrap(db,taskID))!;
 }
 try{await phaseRun('objectives');}catch(error){
  input.signal?.throwIfAborted();
  await db.transaction(tx=>activeBootstrap(ctx,tx));
  // A role/tool disable is configuration, not permission to bypass the disabled writer.
  await agentRunConfig(db,'goals');
  if(!(await applyToolBindings(db,'goals',goalsTools(ctx))).some(t=>t.name==='set_goals'))throw new Error('Goals 的 set_goals 已禁用，初始化暂停');
  await input.onActivity?.({kind:'host_status',text:'目标阶段未完成；回退保存目标栏原文为单一目标。'}, {worker:'goals'});
 }
 if((await goalsBootstrap(db,taskID))?.phase!=='completed'){
  await agentRunConfig(db,'goals');
  if(!(await applyToolBindings(db,'goals',goalsTools(ctx))).some(t=>t.name==='set_goals'))throw new Error('Goals 的 set_goals 已禁用，初始化暂停');
  await saveBootstrapGoals({...ctx,goalsPhase:'objectives'},[{text:state.goal,source_quote:state.goal}],true);
  await input.onActivity?.({kind:'host_status',text:'已回退为原始目标单目标；未使用任务描述。'}, {worker:'goals'});
 }
 return completed();
}

/** SERIES semantics on a single native pi session; legacy bootstrap policies stay isolated. */
async function runCombinedGoals(input:GoalsRunInput):Promise<WorkerRunResult>{
 const {db,taskID,expID,model,dataDir}=input;
 const counter=withUsageCounter(input.onActivity??(()=>{}));
 const done=():WorkerRunResult=>({aborted:false,stopReason:'completed',lastAssistantText:undefined,usage:counter.usage()});
 const state=(await goalsBootstrap(db,taskID))!;
 if(state.phase==='completed')return done();
 const ctx=runContext(db,taskID,expID,'goals',{hooks:input.hooks??{},signal:input.signal,goalsPhase:'combined'});
 await db.transaction(tx=>activeBootstrap(ctx,tx));
 const requireWriter=async()=>{
  await agentRunConfig(db,'goals');
  const tools=await applyToolBindings(db,'goals',goalsTools(ctx));
  if(!tools.some(t=>t.name==='set_goals'))throw new Error('Goals 的 set_goals 已禁用，初始化暂停');
  return tools;
 };
 const tools=await requireWriter(),config=await agentRunConfig(db,'goals');
 const cwd=ensureTaskWorkspace(dataDir,taskID,{role:'goals',phase:'combined'});mkdirSync(cwd,{recursive:true});ctx.cwd=cwd;
 const execution=await executionTools(ctx,cwd,{signal:input.signal});
 tools.push(...execution.tools);
 const disabled=await disabledBuiltinTools(db,'goals');
 const file=path.join(cwd,'session.jsonl');
 const prematureGoalCalls=new Set<string>();
 await input.onActivity?.({kind:'host_status',phase:'combined',text:'目标初始化：同一会话提取约束、登记资产，再保存目标'}, {worker:'goals'});
 const runner=await createTrackedRunner(db,taskID,'goals',{
    resourceLease:input.resourceLease,nativeActivity:input.nativeActivity,
  turnID:input.turnID,...model,cwd,agentDir:path.join(dataDir,'pi-agent'),goalsPhase:'combined',
  systemPrompt:await systemRolePrompt(db,'goals',goalsStageVariables(state.goal,state.description,'combined')),
  ...await roleResources(db,'goals',agentEnv.skillsDir),
  customTools:tools,toolAllowlist:[...nativeToolNames('goals'),'mcp__*',...execution.names,...tools.map(t=>t.name)].filter(name=>!disabled.has(name)),signal:input.signal,resumeSessionPath:file,
  extensionFactories:[...execution.extensions,pi=>{
   pi.on('message_end',async event=>{
    if(event.message.role==='toolResult'&&(GOALS_STAGE_TOOLS.combined as readonly string[]).includes(event.message.toolName)){
     await noteGoalsToolResult(ctx,event.message.toolName,event.message.isError?'工具保存未成功，请核对工具返回后纠正':undefined);
     return;
    }
    if(event.message.role!=='assistant')return;
    const calls=event.message.content.filter(c=>c.type==='toolCall');
    for(const call of calls.slice(0,-1))if(call.name==='set_goals')prematureGoalCalls.add(call.id);
   });}],
  ...agentBudgets(config,{maxTurns:input.maxTurns??8,maxDurationMs:120_000}),
  stopWhen:async()=>(await goalsBootstrap(db,taskID))?.phase==='completed',
  onRequestSize:async()=>{await db.transaction(tx=>activeBootstrap(ctx,tx));await requireWriter();},
  boundaryContext:async()=>{const current=await goalsBootstrap(db,taskID);return '【初始化持久状态；已成功保存的不重复写入】\n'+JSON.stringify({policy:state.policy,pending_errors:current?.pending_errors,constraints:await loadConstraints(db,expID)});},
  guard:async event=>{
   await db.transaction(tx=>activeBootstrap(ctx,tx));
   if(event.toolName==='set_goals'&&prematureGoalCalls.has(event.toolCallId)){
    const reason='set_goals 必须是本轮最后一次工具提交；先完成约束和资产保存，再提交目标。';
    await noteGoalsToolResult(ctx,'set_goals',reason);return {block:true,reason};
   }
   return undefined;
  },
  onActivity:a=>counter.wrapped(a,{worker:'goals'}),
 });
 try{
  const result=await runner.prompt(`【目标栏原文；最终验收结果唯一来源】\n${state.goal}\n\n【任务描述；背景、约束及资产】\n${state.description}`);
  input.signal?.throwIfAborted();await db.transaction(tx=>activeBootstrap(ctx,tx));
  if((await goalsBootstrap(db,taskID))?.phase==='completed')return {...result,usage:counter.usage()};
  if(result.aborted||result.stopReason==='aborted')throw new Error('Goals 初始化已中断，保持暂停');
  await requireWriter();
  const current=(await goalsBootstrap(db,taskID))!;
  if(Object.keys(current.pending_errors??{}).length)throw new Error('Goals 保存错误未解决，初始化暂停：'+Object.keys(current.pending_errors).join(','));
  await saveBootstrapGoals(ctx,[{text:state.goal,source_quote:state.goal}],true);
  await input.onActivity?.({kind:'host_status',text:'目标拆解无产出；以目标栏原文保存为单一目标。'}, {worker:'goals'});
  return done();
 }finally{await runner.dispose();}
}
