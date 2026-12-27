import {createReferenceGuard,referenceReads} from './reference-bindings.js';
import {classifyCustomToolCalls,type CustomToolIdentity,type CustomToolCall} from './custom-tool-usage.js';
import {toolAllowedInSession} from '../agent/tool-registry.js';
import {toolFailureLimit} from './tool-failure-policy.js';
import {ARGUMENT_RECOVERY_ENTRY,CORRECTION_NOTICE,correctionNotice,focusToolCorrection,projectArgumentFeedback,ToolArgumentRecovery,trackPreparedArguments} from './tool-argument-recovery.js';
import type {ToolCall} from '@earendil-works/pi-ai';
import {SDK_NATIVE_TOOLS,nativeToolRejection} from '../agent/native-tools.js';
import {webAccessLifecycle} from '../search/web-access-host.js';
import {WORKER_FACT_GUIDANCE} from '../agent/worker-fact-policy.js';
import {humanInputUI,type HumanInputHandler} from './human-input.js';
import {ActiveClock} from './active-clock.js';
import {projectRecallHistory} from './recall-history.js';
import {formatSkillsForPrompt} from '@earendil-works/pi-coding-agent';
import {classifyResourceCall,NATIVE_RESOURCE_CALL,type ResourceCall,type McpOwner} from './resource-usage.js';
import {loadBoundSkills} from '../agent/skill-files.js';
import {ActivityDelivery} from './activity-delivery.js';
import type {WorkerTokenBudget} from '../db/worker-token-budget.js';
import {NATIVE_NESTED_TOOL_ACTIVITY,nativeStreamID,withNativeActivity,type NativeActivityIdentity,type NativeActivityReference} from './native-activity.js';
import {compactToolDeclaration,compactWireToolDeclarations} from '../agent/compact-tool-declarations.js';
import { platformMcpExtension,declaredToolNames,mcpAuthorizationInstructions } from './platform-mcp.js';
import {ContextLimitError,ModelResponseError,contextLimitDiagnostic,contextLimitReached,diagnosticText,outputLimitDiagnostic} from './diagnostic.js';
import {summaryFailure,type SummaryTarget} from './retry-policy.js';
import {checkpointVerifier} from './checkpoint-sources.js';
import {guardRecovery,roleContextPolicy,isCompactionAllowed} from '../agent/context-policy.js';
import type {CompactionObserver} from './usage-meter.js';
import {validatePlatformRunner,type PlatformPolicy} from './platform-policy.js';
import {requestSize,systemPromptSize,textSize} from '../agent/prompt-diagnostics.js';
import {compactHostTaskContext,createToolOrder,hostTaskContext,sharedHostContext,TOOL_ORDER_ENTRY} from './request-prefix.js';
import {boundarySnapshot,PLANNER_BOUNDARY_CHECKPOINT_POLICY} from './boundary-snapshot.js';
import {restrictRegisteredTools,wrapRegisteredTools} from './operation-tools.js';
import {operationFingerprint} from '../db/operation-journal.js';
import { randomUUID } from "node:crypto";
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { nativeWorkspaceFileTools } from './workspace-file-changes.js';
/**
 * pi SDK 会话生命周期、工具守卫、运行预算和事件适配。
 *
 * 使用 @earendil-works/pi-coding-agent 的以下 API：
 * - 会话：createAgentSession({ model, modelRuntime, sessionManager, settingsManager, resourceLoader,
 *   tools, customTools, cwd, agentDir })
 * - guard：注入 InlineExtension，监听扩展事件 `tool_call`，返回 { block, reason } 阻断（等价于
 *   pi-agent-core Agent.beforeToolCall，但带会话/扩展上下文，spike T4 已验证）
 * - wrapup：InlineExtension 监听 `agent_before_settle`，返回 { continue: true, entries: [...] }
 *   注入收尾提示并续跑一轮（spike T5 已验证；预算封顶由本层计数保证）
 * - resume：SessionManager.open(path) 恢复 JSONL 会话继续对话（spike T6 已验证）
 * - steer/abort：session.steer() / session.abort()（spike T7/T7b 已验证）
 *
 * 模型对象类型从 pi-coding-agent 的导出推导；pi-ai 与 coding-agent 版本保持一致。
 */

import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentBeforeSettleEventResult,
	type AgentSession,
	type AgentSessionEvent,
	type SessionEntry,
	type CreateAgentSessionOptions,
	type ExtensionFactory,
	type ToolCallEventResult,
	type ToolDefinition,
} from '@earendil-works/pi-coding-agent';

/** 会话模型对象（等价 pi-ai 的 Model<Api>） */
export type PiModel = NonNullable<CreateAgentSessionOptions['model']>;
/** 思考级别（等价 pi-agent-core 的 ThinkingLevel） */
export type PiThinkingLevel = Extract<AgentSessionEvent, { type: 'thinking_level_changed' }>['level'];

interface CompactionHealth {error?:Error; requests:number; completed:number; failed:number; cancelled?:number;}
const SUMMARY_COOLDOWN_MS=30_000;

export interface RunnerModelPolicy {
  /** One short response without reasoning; explicit output/token caps still apply. */
  prepareOutputRecovery?():void;
  summaryTarget?():SummaryTarget;
  redactError?(message:string):string;
  isStreaming?(): boolean;
  bindContextWindow?(listener:(size:number)=>void):()=>void;
  onResponse(message: unknown): Promise<void>;
  retrySettings?(): import('@earendil-works/pi-coding-agent').RetrySettings;
  failover(signal?: AbortSignal): Promise<boolean>;
  setPurpose?(purpose:'conversation'|'compaction',observer?:CompactionObserver):void;
  setRuntimeID?(id: string): void;
  setScope?(scope: import('../db/usage-ledger.js').UsageScope): void;
  finish?(): Promise<void>;
  workerTokenBudget?(): Promise<WorkerTokenBudget | undefined>;
}

/** 工具门控决定：block=true 时工具不执行，reason 会作为错误工具结果返回给模型 */
export interface ToolGuardDecision {
	block: boolean;
	reason?: string;
  outcome?: 'gate_blocked';
  /** A durable prerequisite changed: restrict tools and allow only a bounded writeback phase. */
  settle?: GuardSettlementReason;
}
export type GuardSettlementReason = 'basis_changed' | 'basis_unavailable' | 'tool_retries_exhausted' | 'tool_arguments_exhausted';

/** 一次工具调用的门控上下文 */
export interface ToolGuardContext {
	signal?: AbortSignal;
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	/** Set by the host after checking the session Skill binding and file path. */
	skillDocument?: boolean;
}

/** 外部 guard：每次工具调用前询问（同步或异步） */
export type ToolGuard = (ctx: ToolGuardContext) => ToolGuardDecision | undefined | Promise<ToolGuardDecision | undefined>;

/** wrapup 决定：预算到点时给出收尾提示，本层注入并只允许有限轮收尾 */
export interface WrapupDecision {
  /** One bounded host receipt check may continue the current execution phase. */
  continueExecution?: boolean;
	/** 注入给模型的收尾提示（作为 custom_message 进入上下文） */
	prompt: string;
}

/** 外部预算函数：每次 agent 即将 settle 时询问。返回 undefined 表示正常运行结束 */
export interface WrapupContext {
  reason: 'turn_limit' | 'duration_limit' | 'token_limit' | 'settled';
  usedRequests: number;
  remainingRequests?: number;
}
export type WrapupBudget = (context: WrapupContext) => WrapupDecision | undefined | Promise<WrapupDecision | undefined>;

type ClosingState = { active: boolean; reason?: WrapupContext['reason'];
  control?: {reason:GuardSettlementReason;prompt:string;limit:number;announced:boolean;excludedTool?:string} };
const CLOSING_RULE = '已进入收尾阶段，停止新探索。bash、外部请求、MCP 等探索工具已停用，不要重试或排查工具环境。被宿主拒绝的调用未执行，不能当作目标响应或实测证据。仅读取已有证据、整理并提交本角色的最终结果；未完成的条件如实标记，不能继续探测来补齐。';
const WORKSPACE_TOOLS = new Set(['bash','read','write','edit','find','grep','ls','shell_open']);
function closingToolError(name: string, text: string | undefined, closing: ClosingState, tools?: readonly string[]) {
  // pi resolves inactive tools before tool_call. Preserve the real failure but
  // explain deliberate host deactivation in both the transcript and activity UI.
  return closing.active && tools && (!tools.includes(name) || closing.control?.excludedTool === name) && text === `Tool ${name} not found`
    ? `${CLOSING_RULE}\n原始工具错误：${text}` : text;
}

/** 归一化后的 activity 事件（对接 Go/norma 的 activity 流） */
export type RunnerActivity = (
  | {kind:'host_status';text:string;phase?:string}
	| { kind: 'run_metadata'; runtimeID: string; role: string; mode: string; startedAt: string }
	| { kind: 'assistant_delta'; text: string; streamID: string; isThinking?: boolean }
	| { kind: 'assistant_message_end'; text: string; streamID?: string; isThinking?: boolean; durationMs?: number; final?: boolean; response?: { stop_reason: string; has_tools: boolean; model: string; provider: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } } }
	| { kind: 'tool_start'; toolCallId: string; toolName: string; args: unknown }
	| { kind: 'tool_end'; toolCallId: string; toolName: string; isError: boolean; durationMs?: number; text?: string; receipt?: ReturnType<typeof toolReceipt> }
	| { kind: 'settled'; aborted: boolean; stopReason?: string }
	| { kind: 'usage'; input: number; output: number; cacheRead: number; cacheWrite: number }
	| { kind: 'queue_update'; steering: readonly string[]; followUp: readonly string[] }) & {native_event?:NativeActivityReference;resource_call?:ResourceCall;custom_tool_calls?:CustomToolCall[]};

export interface AgentRunnerOptions {
  independent?:import('./independent-session.js').IndependentSession;
  onQueuedInput?:(text:string)=>Promise<void>;
  /** Observability only: manual compaction must not replace an agent tool snapshot. */
  runtimeKind?: 'compaction';
  humanInput?:HumanInputHandler;
  resourceOwners?:Map<string,McpOwner>;
  resourceServers?:Map<string,number>;
  customUsageCatalog?:CustomToolIdentity[];
  nativeActivity?:NativeActivityIdentity;
  nativeActivityRuntime?:string;
  flushNativeSession?:()=>Promise<void>;
  /** Host admission lease; never serialized into model context. */
  resourceLease?: import("../engine/runtime-resources.js").RuntimeResourceLease;
  goalsPhase?: import('../db/goals-bootstrap.js').GoalsPhase;
  /** Host execution receipts; never wraps model requests or changes pi's tool loop. */
  wrapExecutionTool?: (tool:ToolDefinition)=>ToolDefinition;
  /** Label active tool calls before PI cancels them for an immediate correction. */
  onSteeringInterrupt?: () => void;
  writeWorkspaceFile?: (absolutePath: string, content: string) => Promise<void>;
  contextLayout?: 'stable-prefix-v1' | 'stable-prefix-v2' | 'stable-prefix-v3' | 'stable-prefix-v4' | 'stable-prefix-v5' | 'stable-prefix-v6' | 'stable-prefix-v7' | 'stable-prefix-v8';
  /** Host mandate rebuilt on restore, never compacted away; v7 keeps it before history. */
  taskContext?: string;
  /** Host-owned durable completion; checked after paired tool results are saved. */
  stopWhen?: () => Promise<boolean>;
  /** Bounded Workers finish on a natural final response; queued input must not reopen them. */
  stopOnFinalResponse?: boolean;
  reserveSettlementTurns?: number;
  /** Current, mostly invariant host state, placed after role policy and before conversation. */
  contextPrefix?: () => Promise<string>;
  /** Per-child assignment follows the shared task prefix, before its isolated PI history. */
  assignmentContext?: string;
  /** Commit changed host state through native PI boundaries; unchanged state is not resent. */
  persistBoundaryContext?: boolean;
  boundaryContext?: () => Promise<string>;
  /** Request-only projection; native transcript stays immutable, including during compaction. */
  projectMessages?: (messages:import('@earendil-works/pi-coding-agent').ContextEvent['messages']) => import('@earendil-works/pi-coding-agent').ContextEvent['messages'];
  toolAuthorizationGuard?: (name:string)=>Promise<void>;
  platform?: {role:string;taskID:number;conversationID?:number;policy:PlatformPolicy};
  intentID?: number;
  turnID?:string;
  mainSegment?:number;
  compactionSettings?: {enabled?:boolean;reserveTokens?:number;keepRecentTokens?:number};
  contextPolicy?: ReturnType<typeof roleContextPolicy>;
  /** Recheck the system switch immediately before a summary, including active runs. */
  allowCompaction?: () => Promise<boolean>;
  /** Platform storage at the awaited native compaction boundary. Never another model loop. */
  onSessionCompacted?: (manager:SessionManager)=>Promise<void>;
  canonicalSessionPath?:string;
  archiveDiagnostics?:()=>unknown;
  /** Explicit SDK aggregate retention. Managed sessions default to last-turn;
   * originals remain in JSONL. False retains the SDK full-run default. */
  boundedRunHistory?:boolean;
  onRequestSize?: (size: ReturnType<typeof requestSize>,purpose?:'conversation'|'compaction') => void | Promise<void>;
	mcpGuard?: (server:string,method:string,tool?:string)=>Promise<void>;
	modelPolicy?: RunnerModelPolicy;
	signal?: AbortSignal;
	maxTurns?: number;
	maxDurationMs?: number;
	allowedSkills?: string[];
	/** 工作目录（项目本地发现 + 会话默认目录基准） */
	cwd: string;
	/** pi 全局配置目录（auth.json / models.json 所在；建议每实例独立临时目录或服务级共享目录） */
	agentDir: string;
	/** 会话目录（文件会话存放处；缺省用 pi 默认） */
	sessionDir?: string;
	/** 已注入 provider 的模型运行时（服务启动时构造一次，多个 runner 复用） */
	modelRuntime: ModelRuntime;
	/** 模型对象 */
	model: PiModel;
	thinkingLevel?: PiThinkingLevel;
	/** 替换 SDK 默认角色正文；SDK 仍追加允许的 Skill 索引和工作目录。 */
	systemPrompt?: string;
  /** Explicit prompt (including empty) and unmodified native PI history/tools. */
  nativeMinimal?: boolean;
	/** 允许启用的工具名（内置 + customTools；缺省 ['read','bash','edit','write']） */
	toolAllowlist?: string[];
	/** 服务端自定义工具 */
	customTools?: ToolDefinition[];
	/** Read-only compatibility candidates; the host filters these before registration. */
  extensionFactories?: ExtensionFactory[];
	/** 工具门控（等价 norma 的 guard） */
	guard?: ToolGuard;
	/** 收尾预算（等价 norma 的 settlement wrapup） */
	wrapup?: WrapupBudget;
	/** wrapup 最大续跑轮数（防止预算函数一直返回续跑导致死循环） */
	maxWrapupTurns?: number;
	/** Once closing begins only these tools may run; domain authorization still applies. */
	settlementTools?: readonly string[];
	/** 恢复既有会话文件（JSONL 路径）；给出时忽略 sessionDir 的新建语义 */
	resumeSessionPath?: string;
	/** 内存会话（不落盘），用于一次性角色。 */
	inMemory?: boolean;
	/** skills 根目录（SKILL.md 发现目录）；给出时注入会话技能（agentskills 渐进披露） */
	skillsDir?: string;
  liveAllowedSkills?:()=>Promise<string[]>;
	/** MCP 服务器配置（DB mcp_servers 映射）；非空时挂 pi 的 MCP 扩展 */
	mcpEntries?: Array<{ name: string; config: Record<string, unknown> }>;
  mcpResourceTools?: string[];
	/** 原始 AgentSessionEvent 透传（调试 / 持久化用） */
	onRawEvent?: (event: AgentSessionEvent) => void;
	/** Hide incremental text events when the selected model profile disables visible streaming. */
	streaming?: boolean;
	/** 归一化 activity 流（对接 Go 侧 activity 映射） */
	onActivity?: (activity: RunnerActivity) => unknown;
}

export interface RunResult {
	/** settled 时是否被 abort */
	aborted: boolean;
	/** 最后一条助手文本（若有） */
	lastAssistantText: string | undefined;
	stopReason?: "completed" | "aborted" | "budget";
	budgetReason?: "turn_limit" | "duration_limit" | "token_limit";
  settlementReason?: GuardSettlementReason;
}

/**
 * 单个 agent 运行器：封装「构造 session → 订阅事件 → guard/wrapup 门控 → resume/abort」。
 * 一个 runner 对应一个会话（内存或文件），不可跨会话复用；多会话由上层池化管理。
 */
export class AgentRunner {
	private entryCache?:{sessionID:string;count:number;entries:readonly SessionEntry[]};
  private runHistory = {mode:'all' as 'all'|'last-turn',native_starts:0,native_ends:0,omitted_messages:0,last_result_messages:0};
	private readonly session: AgentSession;
  private readonly unsubscribe:()=>void;
  private initialUserSeen=false;
  private conversationInput?: Promise<unknown>;
	private readonly opts: AgentRunnerOptions;
	private turns = 0;
	private streamID:string = randomUUID();
  private thinkingStartedAt?: number;
  private thinkingDurationMs?: number;
	private budgetExceeded = false;
	private closing: ClosingState = { active: false };
  private wrapupContext!: (reason: WrapupContext['reason']) => WrapupContext;
	private budgetReason: RunResult['budgetReason'];
  private unbindContextWindow?:()=>void;
  private compactionHealth:CompactionHealth={requests:0,completed:0,failed:0};
	private modelError: ModelResponseError | undefined;
  private hostContextFailure: {error?:Error} = {};
  private inputAbort=new AbortController();
  private correction={pending:false,resuming:false,aborting:undefined as Promise<void>|undefined};
  private humanWaiting=false;
  private durationClosingDue=false;
  private activeClock?:ActiveClock;
  private domainCompletion = {done:false};
  private finalResponse = {done:false};
	private settled!: (result: RunResult) => void;
	private settledPromise!: Promise<RunResult>;

	private constructor(session: AgentSession, opts: AgentRunnerOptions, private readonly activityDelivery: ActivityDelivery) {
		this.session = session;
		this.opts = opts;
		this.resetSettled();
		this.unsubscribe=this.session.subscribe((event) => this.handleEvent(event));
	}

	private resetSettled(): void {
		this.settledPromise = new Promise<RunResult>((resolve) => {
			this.settled = resolve;
		});
	}

	// -------------------------------------------------------------------------
	// 构造
	// -------------------------------------------------------------------------

	static async create(opts: AgentRunnerOptions): Promise<AgentRunner> {
    const boundaryPolicy=opts.platform?.role==='planner'?PLANNER_BOUNDARY_CHECKPOINT_POLICY:undefined;
    if(opts.independent){
      if(opts.platform?.role!=='pi'||opts.platform.taskID||!opts.platform.conversationID)throw new Error('原生会话仅限独立 PI 对话');
      const delivery=new ActivityDelivery();
      const session=await opts.independent.attach(opts,()=>delivery.drain());
      return new AgentRunner(session,opts,delivery);
    }
    const closing: ClosingState = { active: false };
    const domainCompletion = {done:false};
    const finalResponse = {done:false};
    let clearWorkerQueue = () => {};
    let turns = 0;
    const wrapupContext = (reason: WrapupContext['reason']): WrapupContext => ({reason,
      usedRequests: turns + compactionHealth.requests,
      remainingRequests: Number.isFinite(requestLimit()) ? Math.max(0, requestLimit() - turns - compactionHealth.requests) : undefined,
    });
    const closingPrompt = (prompt: string) => opts.settlementTools ? `${CLOSING_RULE}\n${prompt}` : prompt;
    let tokenClosingLimit = Infinity;
    let tokenClosingPrompt = '';
    let tokenNeedsWrapup = false;
    const requestLimit=()=>Math.min(
      opts.maxTurns?opts.maxTurns+(opts.wrapup?(opts.maxWrapupTurns??1):0):Infinity,
      closing.control?.limit??Infinity,
      tokenClosingLimit,
    );
    let enterClosing = () => {closing.active=true;};
    if(opts.platform) validatePlatformRunner(opts.platform.role,opts,opts.platform.taskID);
    opts.resourceOwners??=new Map();
    const activityDelivery = new ActivityDelivery();
    const hostContextFailure: {error?:Error} = {};
    const refreshTokenBudget = async (afterResponse = false) => {
      if (!opts.settlementTools || tokenClosingPrompt) return;
      const budget = await opts.modelPolicy?.workerTokenBudget?.();
      if (!budget?.closing) return;
      const decision = await opts.wrapup?.(wrapupContext('token_limit'));
      tokenClosingPrompt = `Worker token 总预算 ${budget.limit}，进入收尾时预算占用 ${budget.used}（已确认缓存读取按 ${budget.cacheReadPercent??100}% 计入；实际累计用量 ${budget.measured??budget.used}），其中未知用量保守预留 ${budget.unverifiedReserve??0}，剩余 ${budget.remaining}。预留收尾额度 ${budget.reserve}，收尾及压缩均计入同一总预算。停止新操作。${WORKER_FACT_GUIDANCE}先用 record_fact 和 report_finding 写回尚未保存的已有事实与已验证发现，已有记录不要重复；finding 仅简述并关联证据，不生成完整报告。最后简述已保存记录和未完成事项。\n${decision?.prompt ?? ''}`;
      closing.reason = 'token_limit';
      tokenClosingLimit = turns + compactionHealth.requests + (afterResponse ? 1 : 0) + Math.max(1, opts.maxWrapupTurns ?? 2);
      tokenNeedsWrapup = afterResponse;
      enterClosing();
      activityDelivery.emit(() => opts.onActivity?.({kind:'host_status',phase:'closing',text:tokenClosingPrompt}));
    };
    const correction={pending:false,resuming:false,aborting:undefined as Promise<void>|undefined};
    const argumentRecovery=new ToolArgumentRecovery();
    const preparedArguments=trackPreparedArguments();
    const referenceTools=new Set((opts.customTools??[]).filter(t=>referenceReads in t&&t[referenceReads]===true).map(t=>t.name));
    let referenceIssue=createReferenceGuard([],referenceTools);
    const argumentCalls=new Map<string,ToolCall>();
    const validatedCalls=new Set<string>();
    let focusedArgumentCorrection:string|undefined;
    let invalidCorrection:string|undefined;
    let invalidCorrectionReceipt:string|undefined;
    let invalidateNativeEntries=()=>{};
    const activityExtension: ExtensionFactory = api => {
      api.on('message_end', event => {
        if(opts.stopOnFinalResponse && event.message.role==='assistant' && event.message.stopReason==='stop'
          && !event.message.content.some(block=>block.type==='toolCall')){
          finalResponse.done=true;
          if(!closing.active)domainCompletion.done=true;
          clearWorkerQueue();
        }
      });
      const drain = async (_event: unknown, context: {abort():void}) => {
        try { await activityDelivery.drain(); } catch { context.abort(); }
      };
      // These hooks are awaited by PI. A subscribe callback is deliberately not
      // used as an async queue: PI does not await public event listeners.
      api.on('message_start', drain);
      api.on('tool_execution_start', drain);
      api.on('tool_execution_end', drain);
      api.on('turn_end', drain);
      api.on('before_provider_request', drain);
      api.on('agent_before_settle', drain);
      api.on('tool_call', async (_event, context) => {
        try { await activityDelivery.drain(); }
        catch(error) { context.abort(); return {block:true,reason:String(error),terminate:true}; }
      });
    };
    const orderTools = createToolOrder(() => {
      const entry = sessionManager.getBranch().findLast(item => item.type === 'custom' && item.customType === TOOL_ORDER_ENTRY);
      return entry?.type === 'custom' ? entry.data : undefined;
    }, order => { sessionManager.appendCustomEntry(TOOL_ORDER_ENTRY, order); });
    // A native summary may consume the last request after turn_start.
    // Settle as a budget stop before PI opens the next conversation stream.
    const checkAfterCompaction=(context:{abort():void})=>{
      if(opts.runtimeKind==='compaction'||finalResponse.done||turns+compactionHealth.requests<requestLimit())return;
      closing.reason??='turn_limit';
      context.abort();
    };
    const diagnosticsExtension: ExtensionFactory = api => {
      const persistRecovery=()=>sessionManager.appendCustomEntry(ARGUMENT_RECOVERY_ENTRY,argumentRecovery.snapshot());
      api.on('agent_start',()=>{
        argumentCalls.clear();validatedCalls.clear();
        focusedArgumentCorrection=undefined;
        argumentRecovery.reset();
        if(opts.platform?.role==='worker'||correction.resuming){
          const entry=sessionManager.getBranch().findLast(item=>item.type==='custom'&&item.customType===ARGUMENT_RECOVERY_ENTRY);
          if(entry?.type==='custom')argumentRecovery.restore(entry.data);
        }else if(sessionManager.getBranch().findLast(item=>item.type==='custom'&&item.customType===ARGUMENT_RECOVERY_ENTRY))
          persistRecovery();
      });
      api.on('tool_call',event=>{
        // This SDK hook is reached only AFTER preparation and schema validation.
        // An external tool's error text must never be mistaken for preflight failure.
        if(event.parentToolCallId)return;
        if(invalidCorrection)return {block:true,reason:invalidCorrection,terminate:false};
        const call=argumentCalls.get(event.toolCallId);
        const definition=session.getToolDefinition(event.toolName);
        if(call&&definition){
          const issue=preparedArguments.issue(call.arguments,event.input,definition)??referenceIssue(event.toolName,event.input);
          if(issue)return {block:true,reason:issue,terminate:false};
        }
        validatedCalls.add(event.toolCallId);
      });
      let failure:ReturnType<typeof summaryFailure>;
      let tokensBefore=0;
      let lengthCooldownUntil=0;
      const fallback={contextWindow:opts.model.contextWindow,outputLimit:opts.model.maxTokens,cooldown:{until:0}};
      const target=()=>opts.modelPolicy?.summaryTarget?.()??fallback;
      const hasRoom=(model:SummaryTarget)=>tokensBefore>0&&tokensBefore+model.outputLimit<model.contextWindow;
      let deferred=false;
      api.on('session_compact',async(_event,context)=>{
        lengthCooldownUntil=0;
        opts.modelPolicy?.setPurpose?.('conversation');
        try{
          if(opts.onSessionCompacted){
            await activityDelivery.drain();
            await opts.onSessionCompacted(sessionManager);
          }
          compactionHealth.completed++;
          checkAfterCompaction(context);
        }catch(error){
          compactionHealth.failed++;
          hostContextFailure.error=new Error('原生会话归档失败，已停止本次执行：'+diagnosticText(error),{cause:error});
          context.abort();
        }finally{invalidateNativeEntries();}
      });
      // PI checks the threshold before and after a turn. Avoid starting another
      // retry cycle immediately after overload. Never defer overflow recovery.
      api.on('session_before_compact',async event=>{
        if(!await isCompactionAllowed(opts))return {cancel:true};
        failure=undefined;
        tokensBefore=event.preparation.tokensBefore;
        const model=target();
        deferred=event.reason==='threshold'&&!event.signal.aborted&&hasRoom(model)
          &&Date.now()<Math.max(lengthCooldownUntil,model.cooldown.until);
        if(deferred)return {cancel:true};
        const archiveFile=opts.canonicalSessionPath??sessionManager.getSessionFile();
        if(archiveFile)Object.assign(event.preparation,{
          verifyArchive:checkpointVerifier(sessionManager,event.preparation.firstKeptEntryId,archiveFile,opts.flushNativeSession,event.signal),
        });
        opts.modelPolicy?.setPurpose?.('compaction',{
          start(){
            failure=undefined;
            if(turns+compactionHealth.requests>=requestLimit())throw new Error('模型请求预算已用尽');
            compactionHealth.requests++;
          },
          payload:payload=>opts.onRequestSize?.(requestSize(payload),'compaction'),
          response(message,status){
            failure=summaryFailure(message,status);
            // Signal congestion on the first failed attempt, before PI finishes
            // retrying. A truncated summary only affects the current history.
            if(failure&&failure!=='length')target().cooldown.until=Date.now()+SUMMARY_COOLDOWN_MS;
            const u=message.usage;
            activityDelivery.emit(()=>opts.onActivity?.({kind:'usage',input:u.input,output:u.output,cacheRead:u.cacheRead,cacheWrite:u.cacheWrite}));
          },
        });
      });
      api.on('session_compact_failed',(event,context)=>{
        opts.modelPolicy?.setPurpose?.('conversation');
        if(deferred&&event.aborted){deferred=false;return;}
        if(event.aborted){compactionHealth.cancelled=(compactionHealth.cancelled??0)+1;return;}
        if(compactionHealth.error)return;
        const message=event.errorMessage||'PI 未提供失败原因';
        const detail=diagnosticText(opts.modelPolicy?.redactError?.(message)??message);
        compactionHealth.failed++;
        const model=target();
        const reason=failure?{
          overload:'摘要服务过载或限流',timeout:'摘要请求超时',transient:'摘要服务暂时不可用',
          length:'摘要达到输出上限，PI 未保存截断内容',
        }[failure]:/\b(?:ENOSPC|EACCES|EPERM|EIO|EROFS)\b/.test(detail)?'检查点写入或会话刷新失败':'PI 压缩失败';
        // An unsuccessful summary has no checkpoint. Never suppress a write
        // failure after a successful response or extend a full context.
        if(event.reason==='threshold'&&failure&&hasRoom(model)){
          if(failure==='length')lengthCooldownUntil=Date.now()+SUMMARY_COOLDOWN_MS;
          const text=reason+'，暂缓自动压缩，PI 保留原始会话。';
          activityDelivery.emit(()=>opts.onActivity?.({kind:'host_status',phase:'compaction_failed',text}));
          checkAfterCompaction(context);
          return;
        }
        const capacity=event.reason==='threshold'&&failure&&!hasRoom(model)?'，剩余窗口不足以预留下一次回复':'';
        compactionHealth.error=new Error(reason+capacity+'：'+detail);
        context.abort();
      });
      api.on('before_agent_start',async (event,context)=>{
        // Empty customPrompt falls back to PI's coding preamble. Use the SDK's
        // explicit opaque-prompt option so an intentionally empty prompt stays empty.
        if(opts.nativeMinimal)event.systemPromptOptions.forceSystemPrompt=opts.systemPrompt??'';
        if(opts.liveAllowedSkills){const names=await opts.liveAllowedSkills();event.systemPromptOptions.skills=event.systemPromptOptions.skills.filter(s=>names.includes(s.name));}
        if(opts.contextLayout)event.systemPromptOptions.sections.cwd='实际工作目录和操作系统见宿主执行上下文的 cwd/platform；相对路径在当前 cwd 下解析，不自动定位任务根目录；读取其他意图的文件先核对实际路径。使用系统命令前核对平台与可用命令；darwin 为 macOS，默认 BSD 工具，不假定存在 GNU shuf 或 GNU grep 扩展。';
        if(opts.persistBoundaryContext)try{
          const draft=boundarySnapshot(context.sessionManager.buildSessionProjection().messages,await opts.boundaryContext?.()??'',boundaryPolicy);
          if(draft)return {message:draft};
        }catch(error){hostContextFailure.error=new Error('宿主状态读取失败，停止模型请求',{cause:error});context.abort();}
      });
      api.on('turn_end',async(event,context)=>{
        // Never reopen a completed run. Native boundary entries follow paired tool
        // results, and PI commits them before the next assistant request.
        if(!opts.persistBoundaryContext||!event.toolResults.length||event.outcome!=='completed'||finalResponse.done)return;
        try{
          const draft=boundarySnapshot(event.context.contextMessages,await opts.boundaryContext?.()??'',boundaryPolicy);
          if(draft)return {entries:[draft]};
        }catch(error){hostContextFailure.error=new Error('宿主状态读取失败，停止模型请求',{cause:error});context.abort();}
      });
      api.on('context_with_system',async(event,context)=>{
        try{
          let messages=event.messages;
          if(opts.liveAllowedSkills&&opts.skillsDir){
            const names=await opts.liveAllowedSkills();
            const skills=formatSkillsForPrompt(loadBoundSkills(opts.skillsDir,names).skills,'read').trim();
            messages=messages.map(m=>m.role==='system'&&m.sections?{...m,sections:{...m.sections,skills:skills||null}}:m);
          }
          if(opts.toolAuthorizationGuard){
            const revoked=new Set<string>();
            const names=new Set([...api.getActiveTools(),...messages.flatMap(m=>m.role==='system'?m.toolsAdded?.map(t=>t.name)??[]:[])]);
            for(const name of names){
              if(name.startsWith('mcp__'))continue;
              try{if(opts.toolAllowlist&&!permitted(name))throw new Error('未授权');await opts.toolAuthorizationGuard(name);}catch{revoked.add(name);}
            }
            if(revoked.size){
              api.setActiveTools(api.getActiveTools().filter(name=>!revoked.has(name)));
              messages=messages.map(m=>m.role==='system'&&m.toolsAdded?{...m,toolsAdded:m.toolsAdded.filter(t=>!revoked.has(t.name))}:m);
            }
          }
          if(opts.mcpGuard&&opts.resourceOwners?.size){
            const revoked=new Set<string>();
            for(const [name,owner]of opts.resourceOwners){try{await opts.mcpGuard(owner.server,'tools/call',owner.tool);}catch{revoked.add(name);}}
            if(revoked.size){
              api.setActiveTools(api.getActiveTools().filter(name=>!revoked.has(name)));
              messages=messages.map(m=>m.role==='system'&&m.toolsAdded?{...m,toolsAdded:m.toolsAdded.filter(t=>!revoked.has(t.name))}:m);
            }
          }
          // Append only after live authorization. A request retry sees the
          // same notice; subsequent replies retain it as a historical turn.
          messages=projectArgumentFeedback(messages);
          if(!closing.active&&argumentRecovery.pending){
            const active=new Set(api.getActiveTools());
            while(argumentRecovery.pending&&!active.has(argumentRecovery.pending)){
              argumentRecovery.resolve(argumentRecovery.pending);
              persistRecovery();
            }
            if(argumentRecovery.pending){
              const content=correctionNotice(argumentRecovery.pending);
              const last=messages.at(-1);
              if(last?.role!=='custom'||last.customType!==CORRECTION_NOTICE||last.content!==content){
                sessionManager.appendCustomMessageEntry(CORRECTION_NOTICE,content,false);
                session.refreshContext();
                invalidateNativeEntries();
                messages.push({role:'custom',customType:CORRECTION_NOTICE,display:false,content,timestamp:0});
              }
            }
          }
          // Validate the visible PI transcript, independent of provider
          // schema dialect, strict mode and outgoing tool order.
          referenceIssue=createReferenceGuard(messages,referenceTools);
          return {messages};
        }catch(error){hostContextFailure.error=new Error('资源授权检查失败，停止模型请求',{cause:error});context.abort();return {messages:event.messages};}
      });
      api.on('context', async (event,context) => {
        try {
        await refreshTokenBudget();
        // Keep legacy feedback in the audit session, never in Agent coordination.
        const projected = opts.projectMessages?.(event.messages) ?? event.messages;
        // A moving read window rewrites an already sent prefix. Native
        // compaction is the history boundary for stable-layout sessions.
        const messages = opts.nativeMinimal || opts.contextLayout ? [...projected] : projectRecallHistory(projected);
        const splitIdentity=opts.contextLayout==='stable-prefix-v8';
        const sharedLayout = splitIdentity || opts.contextLayout === 'stable-prefix-v7';
        const compactTail = sharedLayout || opts.contextLayout === 'stable-prefix-v3' || opts.contextLayout === 'stable-prefix-v4' || opts.contextLayout === 'stable-prefix-v5' || opts.contextLayout === 'stable-prefix-v6';
        const prefix: typeof messages = [];
        const tail: string[] = [];
        const append = (customType:string,content:string) => {
          if (compactTail) tail.push(content);
          else messages.push({ role:'custom', customType, display:false, timestamp:Date.now(), content });
        };
        if (compactTail) {
          // Workspace identity is fixed for the session. Discovery and
          // closing change the callable tools, not this context segment.
          const hasWorkspace = (sharedLayout ? declared : api.getActiveTools()).some(name => WORKSPACE_TOOLS.has(name));
          const task = compactHostTaskContext(hasWorkspace ? opts.cwd : undefined, opts.taskContext);
          if(splitIdentity){
            prefix.push(...sharedHostContext(hasWorkspace?opts.cwd:undefined,opts.taskContext,opts.assignmentContext)
              .map(item=>({role:'custom' as const,...item,display:false,timestamp:0})));
          }else if (task) {
            if(sharedLayout)prefix.push({role:'custom',customType:'host_task_context',display:false,timestamp:0,content:task});
            else append('host_task_context', task);
          }
        } else if (opts.contextLayout) {
          append('host_task_context',hostTaskContext(opts.cwd,opts.taskContext));
        }
        const current=await opts.boundaryContext?.();
        if(opts.persistBoundaryContext){
          // Recheck immediately before every request, including after compaction.
          // A racing hint/revocation must take effect even before the next native boundary.
          const draft=boundarySnapshot(messages,current??'',boundaryPolicy);
          if(draft){
            // A change racing the native boundary must not be an ephemeral
            // request suffix: dropping it on the next call breaks both recall
            // and prefix caching. Persist before dispatch, then refresh the
            // SDK's canonical transcript. No previously sent entry is edited.
            sessionManager.appendCustomMessageEntry(draft.customType,draft.content,false,draft.details);
            session.refreshContext();
            invalidateNativeEntries();
            messages.push({role:'custom',customType:draft.customType,content:draft.content,details:draft.details,display:false,timestamp:0});
          }
        }else if(current)append('blackboard_boundary',current);
        // Revalidate the authoritative version at each request. The original PI
        // transcript stays intact, and an actual revision invalidates this prefix once.
        const fixed=await opts.contextPrefix?.();
        if(opts.assignmentContext&&!splitIdentity)prefix.unshift({role:'custom',customType:'host_assignment',display:false,timestamp:0,content:opts.assignmentContext});
        if(fixed)prefix.unshift({role:'custom',customType:'host_context_prefix',display:false,timestamp:0,content:fixed});
        messages.unshift(...prefix);
        if(opts.settlementTools){
          const budget=wrapupContext(closing.reason??'settled');
          // Current host state takes precedence over old budget notices on resume.
          // This projection does not grow the persisted conversation each turn.
          if (!compactTail || closing.active || tokenClosingPrompt || closing.control ||
            budget.remainingRequests !== undefined && budget.remainingRequests <= 4) append('execution_budget',
            '【本次执行预算，以此为准】'+(budget.remainingRequests===undefined?'配置为不限模型请求轮数；时间限制、暂停和授权仍生效。':`已用 ${budget.usedRequests} 次，剩余最多 ${budget.remainingRequests} 次模型请求（含收尾和压缩）；工具失败后的重试也占用轮数。`)+
            (closing.active ? CLOSING_RULE : '当前仍在执行阶段；完成本意图即可提交，不必用满预算。')+
            (tokenClosingPrompt ? `\n${tokenClosingPrompt}` : '')+
            (closing.control?`\n【宿主收尾，以此为准】${closing.control.prompt}；剩余最多 ${Math.max(0,requestLimit()-turns-compactionHealth.requests)} 次请求（含压缩）。写回已有观察并总结，不重试探测。`:''));
        }
        if (tail.length) messages.push({role:'custom',customType:'host_request_tail',display:false,timestamp:Date.now(),content:'【宿主状态】\n'+tail.join('\n')});
        return {messages};
        } catch(error) {
          // PI reports extension errors, but may otherwise continue with the
          // default transcript. A failed authoritative context must stop the
          // request, never silently omit current state/read-gap metadata.
          hostContextFailure.error=new Error(`宿主上下文构建失败，已停止本次执行：${error instanceof Error?error.message:String(error)}`,{cause:error});
          context.abort();
          return {messages:event.messages};
        }
      });
      api.on('message_end', (event,context) => {
        const message=event.message;
        if(message.role==='assistant'){
          argumentCalls.clear();validatedCalls.clear();
          invalidCorrectionReceipt=undefined;
          const calls=message.content.filter(block=>block.type==='toolCall');
          for(const call of calls)argumentCalls.set(call.id,call);
          invalidCorrection=focusedArgumentCorrection&&!closing.active&&calls.length&&
            (calls.length!==1||calls[0]!.name!==focusedArgumentCorrection)
            ?`参数纠错期间，整个模型响应只能包含一个工具调用，且工具必须为 ${focusedArgumentCorrection}；不能同时调用同名工具或其他工具。本响应的 ${calls.length} 个调用均未执行。请先单独纠正，成功后再继续其他操作。`:undefined;
          return;
        }
        if(message.role!=='toolResult')return;
        // A successful sibling in the original batch is not a correction.
        if(validatedCalls.has(message.toolCallId)&&message.toolName===focusedArgumentCorrection){
          argumentRecovery.resolve(message.toolName);
          persistRecovery();
        }
        if(!message.isError)return;
        const original=toolResultText(message);
        let text=closingToolError(message.toolName,original,closing,opts.settlementTools);
        const call=argumentCalls.get(message.toolCallId);
        const target=invalidCorrection?focusedArgumentCorrection!:message.toolName;
        const schema=session.getToolDefinition(target)?.parameters;
        if(call&&schema&&!validatedCalls.has(message.toolCallId)&&original&&!context.signal?.aborted&&!opts.signal?.aborted
          &&!closing.active&&!original.includes('was not executed: the response hit the output token limit')
          &&original!=='Operation aborted'&&(invalidCorrection||original!==`Tool ${message.toolName} not found`)){
          if(!invalidCorrectionReceipt){
            const failure=argumentRecovery.reject(target,schema,invalidCorrection??original,!invalidCorrection&&!!call.argumentsError);
            persistRecovery();
            text=failure.text;
            if(invalidCorrection)invalidCorrectionReceipt=text;
            activityDelivery.emit(()=>opts.onActivity?.({kind:'host_status',phase:'tool_argument_correction',
              text:`工具 ${target} 的参数校验未通过，本次未执行。${failure.exhausted?'纠正次数已耗尽，准备收尾。':'已向模型返回字段约束，纠正计入原请求预算。'}`}));
          }else text=invalidCorrectionReceipt;
          return {message:{...message,details:{outcome:'argument_validation'},content:[{type:'text' as const,text}]}};
        }
        if(!validatedCalls.has(message.toolCallId)&&original?.includes('was not executed: the response hit the output token limit'))
          text=JSON.stringify({error_code:'TOOL_OUTPUT_TRUNCATED',executed:false,error:original,
            recovery:'本次模型输出被截断，同一响应中的工具均未执行，并非工具本身执行失败。下一次只发一个必要工具，使用简短完整参数，不重发整组长调用；todo_write 只改状态时用 updates/version。思考与工具参数可能共用输出上限，缩短本轮内容，不猜补被截断的数据。',
            ...(closing.active?{closing_rule:CLOSING_RULE}:{})});
        if(text!==original && text)return {message:{...message,content:[{type:'text' as const,text}]}};
      });
      api.on('before_provider_request', async (event,context) => {
        if(finalResponse.done){context.abort();return event.payload;}
        if(hostContextFailure.error||compactionHealth.error){context.abort();return event.payload;}
        if(closing.active)enterClosing();
        // Only restrict execution when the current wire request actually
        // declares the tool. Revocation or a changed loadout can remove it.
        let focused=event.payload;
        focusedArgumentCorrection=undefined;
        if(!closing.active&&Array.isArray((event.payload as {tools?:unknown}|null)?.tools)){
          while(argumentRecovery.pending){
            const name=argumentRecovery.pending;
            focused=focusToolCorrection(event.payload,name);
            if(focused!==event.payload){focusedArgumentCorrection=name;break;}
            argumentRecovery.resolve(name);
            persistRecovery();
          }
        }
        const payload=opts.contextLayout?orderTools(compactWireToolDeclarations(focused)):focused;
        await opts.onRequestSize?.(requestSize(payload));
        return payload;
      });
    };
    const declared=declaredToolNames(opts);
    const permitted=(name:string)=>toolAllowedInSession(name,declared,opts.platform?.role,opts.platform?opts.platform.taskID>0:true);

		const settings = SettingsManager.inMemory({
      // The host owns model requests, usage accounting and task lifetime.
      cacheWarming: 'off',
      // Keep PI's default delivery order for independent chats. Task corrections
      // received during cancellation still belong to the same next request.
      ...(!opts.onQueuedInput ? { steeringMode: 'all' as const } : {}),
      ...(opts.toolAllowlist?{defaultTools:declared.filter(n=>!n.includes('*')&&(n!=='codemode'||opts.toolAllowlist!.includes(n)))}:{}),
			// pi owns conversation compaction; graph compaction remains a separate domain projection.
			retry: opts.modelPolicy?.retrySettings?.()??{enabled:true},
			compaction: { enabled: true,...opts.compactionSettings },
		});
		const modelPolicyExtension: ExtensionFactory = (pi) => {
			pi.on('message_end', async (event,context) => {
				if(event.message.role === 'assistant') {
          await guardRecovery(opts,settings,event.message.stopReason);
          await opts.modelPolicy?.onResponse(event.message);
          if(opts.modelPolicy?.retrySettings)settings.applyOverrides({retry:opts.modelPolicy.retrySettings()});
          // Meter receipts are durable before this hook; close before tool dispatch.
          if(event.message.stopReason!=='error' && event.message.stopReason!=='aborted') {
            try { await refreshTokenBudget(true); }
            catch(error) { hostContextFailure.error=error instanceof Error?error:new Error(String(error)); context.abort(); }
          }
        }
			});
			pi.on('agent_before_settle', async (event,context) => {
        const signal=opts.signal&&context.signal?AbortSignal.any([opts.signal,context.signal]):opts.signal??context.signal;
				if(event.outcome === 'error' && !(runner.modelError instanceof ContextLimitError) && !signal?.aborted && await opts.modelPolicy?.failover(signal)) return {
					continue:true, entries:[{type:'custom_message' as const,customType:'model_failover',display:false,
					content:'原模型请求失败后已切换到候补模型。依据已有消息和工具结果继续；已完成的工具操作无需重复。'}],
				};
			});
		};

    // PI turns a pre-execution refusal into an ordinary error without details.
    // Keep its ID only for this turn. Never classify errors by model-visible text.
    const gateDenials=new Set<string>();
		const guardExtension: ExtensionFactory | undefined = opts.toolAllowlist || opts.platform?.role==='planner' || opts.guard || opts.settlementTools || opts.stopWhen
			? (pi) => {
					pi.on('tool_call', async (event, context): Promise<ToolCallEventResult | undefined> => {
            if(opts.toolAllowlist&&!permitted(event.toolName))return {block:true,reason:`工具 ${event.toolName} 未获当前会话授权`,terminate:false};
            try{await opts.toolAuthorizationGuard?.(event.toolName);}catch(error){return {block:true,reason:String(error),terminate:false};}
            if(await opts.stopWhen?.())return {block:true,reason:'本角色的最终结果已提交，不能继续操作',terminate:false};
            if (closing.active && opts.settlementTools && (!opts.settlementTools.includes(event.toolName) || closing.control?.excludedTool === event.toolName))
              return {block:true,reason:CLOSING_RULE,terminate:false};
						const decision = await opts.guard?.({
							signal: context.signal,
							toolCallId: event.toolCallId,
							toolName: event.toolName,
							args: event.input as Record<string, unknown>,
						});
						if (decision?.block) {
              if(decision.outcome==='gate_blocked')gateDenials.add(event.toolCallId);
              if(decision.settle&&!closing.control){
                closing.control={reason:decision.settle,prompt:decision.reason??'意图依据不可用，停止新探测并保存已有观察',
                  limit:turns+compactionHealth.requests+1+Math.max(1,opts.maxWrapupTurns??2),announced:false};
                enterClosing();
                const text=`宿主已切换为收尾：${closing.control.prompt}；仅保留读取与写回，最多 ${Math.max(1,opts.maxWrapupTurns??2)} 次收尾请求。`;
                activityDelivery.emit(() => opts.onActivity?.({kind:'host_status',phase:'closing',text}));
              }
              return { block: true, reason: decision.reason ?? 'blocked by server guard', terminate: false };
            }
            return undefined;
					});
				}
			: undefined;

		const wrapupExtension: ExtensionFactory | undefined = opts.wrapup
			? (pi) => {
					pi.on('agent_before_settle', async (event): Promise<AgentBeforeSettleEventResult | undefined> => {
						if (runner.modelError instanceof ContextLimitError || closing.control || tokenClosingPrompt || event.outcome !== 'completed' || (opts.maxTurns && turns >= opts.maxTurns)) return undefined;
						const maxTurns = opts.maxWrapupTurns ?? 1;
						if (this_wrapupUsed(opts) >= maxTurns) return undefined;
						const decision = await opts.wrapup?.(wrapupContext('settled'));
						if (!decision) return undefined;
            if(!decision.continueExecution){
              closing.reason ??= 'settled';
              enterClosing();
            }
						incWrapup(opts);
						return {
							continue: true,
							entries: [
								{
									type: 'custom_message' as const,
									customType: decision.continueExecution ? 'server_receipt_check' : 'server_wrapup',
									content: decision.continueExecution ? decision.prompt : closingPrompt(decision.prompt),
									display: true,
								},
							],
						};
					});
				}
			: undefined;

    let budgetAnnounced = false;
    let rejectedIntentTurns = 0;
    let consecutiveWorkerToolFailures = 0;
    let outputRecoveryUsed=false;
    const failedCalls = new Map<string,{name:string;count:number}>();
    const worker = opts.platform?.role === 'worker';
    const closeArgumentFailures=(context:{abort():void})=>{
      const argumentExhaustion=argumentRecovery.exhaustedTool;
      if(!argumentExhaustion||closing.control||closing.active)return false;
      const text=`工具 ${argumentExhaustion} 的参数纠正预算已耗尽（同一契约最多 3 次，累计最多 6 次）；其他工具成功不会清零。无效调用均未执行。停止新操作，保存已有观察并说明缺失信息或模型服务的参数约束问题。`;
      activityDelivery.emit(()=>opts.onActivity?.({kind:'host_status',phase:'tool_arguments_exhausted',text}));
      closing.control={reason:'tool_arguments_exhausted',prompt:text,
        limit:turns+compactionHealth.requests+Math.max(1,opts.maxWrapupTurns??2),announced:false,excludedTool:argumentExhaustion};
      if(!worker||!opts.settlementTools){context.abort();return true;}
      enterClosing();return false;
    };
		const budgetExtension: ExtensionFactory = (pi) => {
      enterClosing=()=>{if(!closing.active)clearWorkerQueue();closing.active=true;if(opts.settlementTools)pi.setActiveTools(pi.getAllTools().map(tool=>tool.name)
        .filter(name=>permitted(name) && opts.settlementTools!.includes(name) && name!==closing.control?.excludedTool));};
      pi.on('agent_start', () => { if(!correction.resuming){rejectedIntentTurns = 0; consecutiveWorkerToolFailures = 0; failedCalls.clear();} });
      pi.on('tool_execution_end',event=>{
        if(!event.isError)return;
        // Template expansion and HTTP redirects can be refused inside execute().
        if(event.result?.details?.outcome==='gate_blocked')gateDenials.add(event.toolCallId);
        if(event.parentToolCallId&&gateDenials.has(event.toolCallId))gateDenials.add(event.parentToolCallId);
      });
      pi.on('turn_start',(_event,context)=>{
        gateDenials.clear();
        if(closeArgumentFailures(context))return;
        if(turns+compactionHealth.requests>=requestLimit()){
          if(!closing.control && !tokenClosingPrompt)closing.reason='turn_limit';context.abort();
        }
      });
			pi.on('turn_end', async (_event, context) => {
				turns++;
        if(finalResponse.done){clearWorkerQueue();context.abort();return;}
        if(await opts.stopWhen?.()){domainCompletion.done=true;context.abort();return;}
        if(runner.modelError instanceof ContextLimitError)return;
        // PI already rejects truncated tool arguments and consumes their failure
        // receipts. A reply without tools otherwise settles immediately on length.
        if(_event.message.role==='assistant'&&_event.message.stopReason==='length'
          &&!_event.message.content.some(block=>block.type==='toolCall')
          &&!outputRecoveryUsed&&opts.modelPolicy?.prepareOutputRecovery
          &&!correction.pending&&!opts.signal?.aborted&&!context.signal?.aborted
          &&!hostContextFailure.error&&!compactionHealth.error
          &&turns+compactionHealth.requests<requestLimit()){
          outputRecoveryUsed=true;
          opts.modelPolicy.prepareOutputRecovery();
          const text='上一条模型回复达到输出上限，尚未完整作答。本次暂时关闭思考并生成简短回复，仍遵守原有预算与当前执行阶段。依据已保存消息和工具回执继续，不重复已完成的操作，不把截断文本视为完成结果。';
          activityDelivery.emit(()=>opts.onActivity?.({kind:'host_status',phase:'output_recovery',text:'模型回复被截断，尝试一次关闭思考的简短回复；原输出上限与累计预算继续生效。'}));
          return {continue:true,entries:[{type:'custom_message' as const,customType:'server_output_recovery',content:closing.active?closingPrompt(text):text,display:true}]};
        }
        if(tokenClosingPrompt){
          if(turns+compactionHealth.requests>=requestLimit()){
            if(_event.message.role==='assistant'&&_event.message.content.some(b=>b.type==='toolCall'))context.abort();
            return;
          }
          if(tokenNeedsWrapup){
            tokenNeedsWrapup=false;
            return {continue:true,entries:[{type:'custom_message' as const,customType:'server_token_budget',content:closingPrompt(tokenClosingPrompt),display:true}]};
          }
          return;
        }
        // Cancellation is control input, not a repeated tool failure. Keep prior guards.
        if(correction.pending)return;
        if(closeArgumentFailures(context))return;
        const executionResults=_event.toolResults.filter(result=>!result.isError||!gateDenials.has(result.toolCallId));
        const intentResults = executionResults.filter(result => result.toolName === 'add_intent');
        const intentSucceeded = intentResults.some(result => !result.isError);
        if (intentSucceeded) {
          rejectedIntentTurns = 0;
          for (const [key, failure] of failedCalls) if (failure.name === 'add_intent') failedCalls.delete(key);
        } else if (intentResults.length) rejectedIntentTurns++;
        const calls = _event.message.role === 'assistant'
          ? new Map(_event.message.content.flatMap(b => b.type === 'toolCall' ? [[b.id, b] as const] : []))
          : new Map();
        const newFailures = new Map<string,{name:string;count:number}>();
        let repeatedTool: {name:string; denied:boolean} | undefined;
        for (const result of executionResults) {
          if (worker) {
            consecutiveWorkerToolFailures = result.isError ? consecutiveWorkerToolFailures + 1 : 0;
            if(consecutiveWorkerToolFailures===11)repeatedTool={name:result.toolName,denied:false};
            continue;
          }
          if (result.toolName !== 'add_intent' || intentSucceeded) continue;
          const call = calls.get(result.toolCallId);
          if (!call) continue;
          const signature = operationFingerprint(result.toolName, [call.arguments, call.argumentsError]);
          if (!result.isError) { failedCalls.delete(signature); newFailures.delete(signature); continue; }
          const error = toolResultText(result) ?? '';
          // A role/intent denial persists even when the model varies the inputs.
          const denial = error.match(/^(?:\{"error":")?(当前角色无 [a-zA-Z0-9_]+ 读取或执行权限|工具不在当前意图 allowed_tools 内|工具(?:或规范入口)?已禁用或解除角色绑定)/u)?.[1];
          const key = denial ? operationFingerprint(result.toolName, denial) : signature;
          const count=(newFailures.get(key)?.count??failedCalls.get(key)?.count??0)+1;
          if(count>=(denial?2:toolFailureLimit(result.toolName,call.arguments,error)))repeatedTool ??= {name:result.toolName, denied:!!denial};
          newFailures.set(key,{name:result.toolName,count});
        }
        for (const [key, name] of newFailures) {
          failedCalls.set(key,name);
          if (failedCalls.size > 256) failedCalls.delete(failedCalls.keys().next().value!);
        }
        if (!worker && (repeatedTool?.name === 'add_intent' || rejectedIntentTurns >= 3)) {
          activityDelivery.emit(() => opts.onActivity?.({
            kind: 'host_status', phase: 'tool_retries_exhausted',
            text: 'add_intent 重复失败，已停止本轮派单。请查看工具错误并修正参数或依据。',
          }));
          context.abort();
          return;
        }
        if (worker && repeatedTool && !closing.control && !closing.active) {
          const remaining = Math.max(1, opts.maxWrapupTurns ?? 2);
          const text = `工具已连续失败 11 次，最后失败的工具为 ${repeatedTool.name}。已停止新探测，请保存已有观察并说明阻塞原因。`;
          closing.control = {reason:'tool_retries_exhausted', prompt:text,
            limit:turns+compactionHealth.requests+remaining, announced:false,
            excludedTool:repeatedTool.name};
          activityDelivery.emit(() => opts.onActivity?.({kind:'host_status',phase:'tool_retries_exhausted',text}));
          enterClosing();
        }
        if(closing.active)enterClosing();
        if(closing.control){
          if(turns+compactionHealth.requests>=requestLimit()){
            if(_event.message.role==='assistant'&&_event.message.content.some(b=>b.type==='toolCall'))context.abort();
            return;
          }
          if(!closing.control.announced){
            closing.control.announced=true;
            return {continue:true,entries:[{type:'custom_message' as const,customType:'server_prerequisite_changed',
              content:closingPrompt(closing.control.prompt),display:true}]};
          }
          return;
        }
				if (!opts.maxTurns) return;
        // A natural final response needs no extra budget-closing model turn.
        if (_event.message.role === 'assistant' && !_event.message.content.some(block => block.type === 'toolCall')) return;
				const grace = opts.wrapup ? (opts.maxWrapupTurns ?? 1) : 0;
				if (turns + compactionHealth.requests >= opts.maxTurns + grace) {
					if (_event.message.role === 'assistant' && _event.message.content.some((block) => block.type === 'toolCall')) context.abort();
					return;
				}
				if (turns + compactionHealth.requests >= Math.max(1,opts.maxTurns-(opts.reserveSettlementTurns??0)) && !budgetAnnounced) {
          budgetAnnounced = true;
					const decision = await opts.wrapup?.(wrapupContext('turn_limit'));
          // A role whose required result is already committed needs no budget reminder.
          if (opts.wrapup && !decision) return;
          closing.reason = 'turn_limit';
					enterClosing();
					return { continue: true, entries: [{ type: 'custom_message' as const, customType: 'server_budget',
						content: closingPrompt(decision?.prompt ?? '本轮预算已用尽。停止发起新操作，保存已有结果并简洁总结。'), display: true }] };
				}
			});
		};

		const mcpFactory=opts.mcpEntries?.length?platformMcpExtension(opts,error=>{hostContextFailure.error=error;}):undefined;


		const compactionHealth:CompactionHealth={requests:0,completed:0,failed:0};
		const loader = new DefaultResourceLoader({
			cwd: opts.cwd,
			agentDir: opts.agentDir,
			settingsManager: settings,
			noExtensions: true,
			extensionFactories: [webAccessLifecycle(opts.customTools),activityExtension, diagnosticsExtension, modelPolicyExtension, guardExtension, wrapupExtension, budgetExtension, mcpFactory,
        // Native scripts use the normal nested-tool pipeline, including Fate's
        // authorization, operation journal and activity hooks. Model calls stay
        // in Fate's metered model router, not in the script model catalog.
        opts.mcpEntries?.length&&permitted('codemode')?createCodemodeExtension({models:false,mode:'on'}):undefined,
        ...(opts.extensionFactories??[])].filter(
				(e): e is ExtensionFactory => typeof e === 'function',
			).map(factory=>wrapRegisteredTools(opts.toolAllowlist||opts.platform?.role==='planner'?restrictRegisteredTools(factory,permitted):factory,tool=>{
        const wrapped=opts.wrapExecutionTool?.(tool)??tool;
        return preparedArguments.wrap({...wrapped,exposure:tool.exposure??'direct'});
      })),
			noSkills: true, // Only the explicitly bound platform Skills below; no cwd/global discovery.
			skillsOverride: opts.skillsDir
				? (base) => {
						const loaded = loadBoundSkills(opts.skillsDir!, opts.allowedSkills);
                        return { skills: loaded.skills, diagnostics: [...base.diagnostics, ...loaded.diagnostics] };
					}
				: undefined,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			systemPrompt: opts.systemPrompt ? opts.systemPrompt+mcpAuthorizationInstructions(opts) : opts.systemPrompt,
		});
		await loader.reload();

		if (opts.resumeSessionPath) mkdirSync(path.dirname(opts.resumeSessionPath), { recursive: true });
		const sessionManager = opts.resumeSessionPath
			? SessionManager.open(opts.resumeSessionPath, opts.sessionDir, opts.cwd)
			: opts.inMemory
				? SessionManager.inMemory(opts.cwd)
				: SessionManager.create(opts.cwd, opts.sessionDir);

    const customTools=[...(opts.customTools??[])];
    if(opts.wrapExecutionTool || opts.writeWorkspaceFile)for(const definition of nativeWorkspaceFileTools(opts.cwd, opts.writeWorkspaceFile)){
      const tool=definition as ToolDefinition;
      if(opts.toolAllowlist?.includes(tool.name)&&!customTools.some(t=>t.name===tool.name))customTools.push(tool);
    }
		const { session } = await createAgentSession({
			cwd: opts.cwd,
			agentDir: opts.agentDir,
			model: opts.model,
			thinkingLevel: opts.thinkingLevel,
			modelRuntime: opts.modelRuntime,
			settingsManager: settings,
			sessionManager,
			resourceLoader: loader,
			tools:undefined,
      excludeTools:SDK_NATIVE_TOOLS.filter(name=>nativeToolRejection(opts.platform?.role,name,opts.platform?opts.platform.taskID>0:true)||opts.toolAllowlist&&!permitted(name)),
			customTools:(opts.toolAllowlist?customTools.filter(t=>permitted(t.name)):customTools).map(t=>preparedArguments.wrap(opts.wrapExecutionTool?.(t)??t)),
		});

		const runner = new AgentRunner(session, opts, activityDelivery);
    if(opts.boundedRunHistory??!!opts.onSessionCompacted){
      // A checked public dependency patch only changes the aggregate result;
      // it does not split loops, replace hooks, or truncate native originals.
      if(!sessionManager.getSessionFile() || !('runHistoryMode' in session.agent)){
        session.dispose();
        throw new Error('有界运行汇总需要持久化 PI 会话及仓库锁定的 SDK 补丁');
      }
      session.agent.runHistoryMode='last-turn';
      runner.runHistory.mode='last-turn';
    }
    invalidateNativeEntries=()=>{runner.entryCache=undefined;};
    runner.correction=correction;
    runner.domainCompletion=domainCompletion;
    runner.finalResponse=finalResponse;
    clearWorkerQueue=()=>{
      if(!opts.stopOnFinalResponse)return;
      const queue=session.clearQueue();
      const count=queue.steering.length+queue.followUp.length;
      if(count)activityDelivery.emit(()=>opts.onActivity?.({kind:'host_status',phase:'steering_discarded',text:`Worker 已收尾或完成，取消 ${count} 条待处理消息；不追加执行。`}));
    };
    runner.hostContextFailure=hostContextFailure;
    runner.closing = closing;
    runner.wrapupContext = wrapupContext;
    runner.compactionHealth=compactionHealth;
		try {
      const policy=opts.contextPolicy;
      if(policy||(opts.compactionSettings?.reserveTokens===undefined&&opts.compactionSettings?.keepRecentTokens===undefined)){
        let currentWindow=0,currentOutput=0;
        runner.unbindContextWindow=opts.modelPolicy?.bindContextWindow?.(size=>{
          const output=opts.modelPolicy?.summaryTarget?.().outputLimit??opts.model.maxTokens;
          if(size===currentWindow&&output===currentOutput)return;
          const updated=roleContextPolicy(policy?.mode==='working_set'?policy.role:'worker',size,
            policy?.mode==='working_set'?String(policy.requested):'0',output,opts.compactionSettings?.enabled===false);
          if(updated.mode!=='working_set')throw new Error('模型上下文窗口不可用');
          settings.applyOverrides({compaction:updated.compactionSettings});
          if(policy?.mode==='working_set')opts.contextPolicy=updated;
          currentWindow=size;
          currentOutput=output;
        });
      }
			await session.bindExtensions(opts.humanInput?{mode:'rpc',uiContext:humanInputUI(session.extensionRunner.getUIContext(),opts.humanInput,opts.signal?AbortSignal.any([opts.signal,runner.inputAbort.signal]):runner.inputAbort.signal,waiting=>{runner.humanWaiting=waiting;if(waiting)runner.activeClock?.pause();else runner.activeClock?.resume();},()=>{if(runner.phase!=='running'||runner.durationClosingDue)throw new Error('已进入收尾或完成，不能请求人工输入');},()=>{if(!runner.correction.pending)void runner.abort();})}:{}); // Fires session_start: native MCP connects here.
      if(opts.toolAllowlist){
        // Old sessions may persist an incomplete or settlement-only loadout.
        // Rebuild from current registrations; hidden/revoked tools stay unavailable.
        const active=new Set(session.getActiveToolNames());
        session.setActiveToolsByName(session.getAllTools().filter(tool=>
          (tool.exposure==='direct'||tool.exposure==='model-only')&&permitted(tool.name)&&
          (tool.name!=='codemode'||active.has(tool.name))).map(tool=>tool.name));
      }
			return runner;
		} catch (err) { await runner.dispose(); throw err; }
	}

	// -------------------------------------------------------------------------
	// 事件 → activity 映射（spike T3 顺序：… → tool_execution_start → tool_execution_end
	// → … → agent_end → agent_settled）
	// -------------------------------------------------------------------------

  private nativeActivity(activity:RunnerActivity):RunnerActivity {
    return this.opts.nativeActivityRuntime?withNativeActivity(activity,this.opts.nativeActivityRuntime,this.nativeActivitySequence):activity;
  }
  private emitActivity(activity:RunnerActivity,parentToolCallId?:string):void {
    if(activity.kind==='tool_start')activity={...activity,custom_tool_calls:classifyCustomToolCalls(activity.toolName,activity.args,this.opts.customUsageCatalog??[],this.opts.cwd),resource_call:classifyResourceCall(activity.toolName,activity.args,this.opts,this.opts.resourceOwners??new Map(),this.opts.resourceServers??new Map())};
    this.nativeActivityRevision++;
    const delivered=this.nativeActivity(activity);
    const sequence=this.nativeActivitySequence;
    this.activityDelivery.emit(() => {
      // PI custom entries are host metadata, excluded from model context. Keep
      // the exact registration identity before delivery, so recovery does not
      // guess server names or consult bindings/files that may have changed.
      if(parentToolCallId&&delivered.native_event&&(delivered.kind==='tool_start'||delivered.kind==='tool_end')){
        this.appendSessionEntry(NATIVE_NESTED_TOOL_ACTIVITY,{runtime_id:delivered.native_event.runtime_id,
          sequence,parent_tool_call_id:parentToolCallId,activity:delivered});
      }else if(delivered.kind==='tool_start'&&(delivered.resource_call||delivered.custom_tool_calls?.length)&&delivered.native_event){
        this.appendSessionEntry(NATIVE_RESOURCE_CALL,{runtime_id:delivered.native_event.runtime_id,
          call_key:delivered.native_event.call_key,tool_call_id:delivered.toolCallId,resource_call:delivered.resource_call,custom_tool_calls:delivered.custom_tool_calls});
      }
      return this.opts.onActivity?.(delivered);
    });
  }

  private finishThinkingClock() {
    if (this.thinkingStartedAt === undefined) return;
    const elapsed = Math.round(performance.now() - this.thinkingStartedAt);
    this.thinkingDurationMs = (this.thinkingDurationMs ?? 0) + elapsed;
    this.thinkingStartedAt = undefined;
  }

  private nativeActivitySequence=0;
  private nativeActivityRevision=0;
  private nativeActivityAcknowledgement=-1;
  private nativeToolDurations=new Map<string,number|undefined>();

  /** Host acknowledgement only, after role-specific final projection succeeds.
   * Any subsequent event invalidates it. It never acknowledges a model claim. */
  async acknowledgeNativeActivities(){
    await this.activityDelivery.drain();
    if(this.session.isStreaming)throw new Error('Cannot acknowledge native activities before actual settlement');
    this.nativeActivityAcknowledgement=this.nativeActivityRevision;
  }
  get nativeActivitiesAcknowledged(){return this.nativeActivityAcknowledgement===this.nativeActivityRevision&&!this.activityDelivery.diagnostics.failed;}


  get activityDiagnostics() { return this.activityDelivery.diagnostics; }

	private handleEvent(event: AgentSessionEvent): void {
		this.opts.onRawEvent?.(event);
		switch (event.type) {
      case 'compaction_end':
        if(this.opts.independent){
          if(event.result)this.compactionHealth.completed++;
          else if(event.aborted)this.compactionHealth.cancelled=(this.compactionHealth.cancelled??0)+1;
          else this.compactionHealth.failed++;
        }
        break;
      case 'agent_start':this.runHistory.native_starts++;break;
      case 'agent_end':
        this.runHistory.native_ends++;
        this.runHistory.omitted_messages+=event.runHistory?.omittedMessages??0;
        this.runHistory.last_result_messages=event.messages.length;
        break;
			case 'turn_end':
				this.turns++;
				if (this.opts.maxTurns && this.turns + this.compactionHealth.requests >= this.opts.maxTurns
          && event.message.role === 'assistant' && event.message.content.some(block => block.type === 'toolCall')) {
          this.budgetExceeded = true; this.budgetReason ??= 'turn_limit';
        }
				break;
			case 'message_start':
        if(this.opts.onQueuedInput&&event.message.role==='user'){
          const content=event.message.content;
          const text=typeof content==='string'?content:content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
          if(this.initialUserSeen)this.activityDelivery.emit(()=>this.opts.onQueuedInput!(text));
          this.initialUserSeen=true;
        }
				if (event.message.role === 'assistant') {
          this.nativeActivitySequence++;
          this.thinkingStartedAt = undefined;
          this.thinkingDurationMs = undefined;
          this.streamID=this.opts.nativeActivityRuntime?nativeStreamID(this.opts.nativeActivityRuntime,this.nativeActivitySequence):randomUUID();
        }
				break;
			case 'message_update': {
				const update = event.assistantMessageEvent;
        if (update.type === 'thinking_start' || update.type === 'thinking_delta') {
          this.thinkingStartedAt ??= performance.now();
        }
        if (update.type === 'thinking_end' || update.type === 'text_start' || update.type === 'toolcall_start') {
          this.finishThinkingClock();
        }
				if ((this.opts.modelPolicy?.isStreaming?.() ?? this.opts.streaming) !== false && (update.type === 'text_delta' || update.type === 'thinking_delta')) {
					this.emitActivity({ kind: 'assistant_delta', text: update.delta, streamID: this.streamID, isThinking: update.type === 'thinking_delta' });
				}
				break;
			}
			case 'message_end':
				if (event.message.role === 'assistant') {
          this.modelError=undefined;
          if(event.message.stopReason==='error'||event.message.stopReason==='length'){
            const window=this.opts.modelPolicy?.summaryTarget?.().contextWindow??this.opts.model.contextWindow;
            const raw=event.message.errorMessage??'';
            const detail=diagnosticText(this.opts.modelPolicy?.redactError?.(raw)??raw);
            this.modelError=contextLimitReached(event.message,window)
              ?new ContextLimitError(diagnosticText(contextLimitDiagnostic(event.message,window)+detail))
              :new ModelResponseError(event.message.stopReason==='length'?outputLimitDiagnostic(event.message):detail||'模型调用失败');
          }
					this.finishThinkingClock();
					const thinking = assistantThinking(event.message);
					if (thinking) {
						this.emitActivity({ kind: 'assistant_message_end', text: thinking, streamID: this.streamID, isThinking: true, durationMs: this.thinkingDurationMs });
					}
          const original=this.nativeActivity({kind:'assistant_message_end',text:assistantText(event.message),streamID:this.streamID,
            response:{stop_reason:event.message.stopReason,has_tools:event.message.content.some(b=>b.type==='toolCall'),model:event.message.model,provider:event.message.provider,usage:event.message.usage}});
          this.emitActivity(this.domainCompletion.done&&['aborted','error'].includes(event.message.stopReason)&&!event.message.content.length&&!event.message.usage.totalTokens
            ? {...original,response:undefined} as RunnerActivity:original);
					const u = (event.message as { usage?: { input: number; output: number; cacheRead: number; cacheWrite: number } }).usage;
					if (u) {
						this.emitActivity({ kind: 'usage', input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite });
					}
        }else if(event.message.role==='toolResult'){
          // Native message_end follows result extensions. Hash this authoritative
          // text, not the earlier tool event before extension transformations.
          const m=event.message;
          this.emitActivity({kind:'tool_end',toolCallId:m.toolCallId,toolName:m.toolName,isError:!!m.isError,
            receipt:m.isError?toolReceipt(m):undefined,durationMs:this.nativeToolDurations.get(m.toolCallId),text:toolResultText(m)});
          this.nativeToolDurations.delete(m.toolCallId);
        }
        break;
      case 'tool_execution_start':
				this.emitActivity({
					kind: 'tool_start',
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
				},event.parentToolCallId);
				break;
			case 'tool_execution_end':
        if(!event.parentToolCallId){this.nativeToolDurations.set(event.toolCallId,event.durationMs);break;}
				this.emitActivity({
					kind: 'tool_end',
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					isError: event.isError,
          receipt:event.isError?toolReceipt(event.result):undefined,
					durationMs: event.durationMs,
					text: closingToolError(event.toolName,toolResultText(event.result),this.closing,this.opts.settlementTools),
				},event.parentToolCallId);
				break;
			case 'queue_update':
				this.emitActivity({ kind: 'queue_update', steering: event.steering, followUp: event.followUp });
				break;
			case 'agent_settled':
        if(this.correction.pending&&this.canResumeCorrection())break;
        if(this.correction.pending)this.session.clearQueue();
        this.correction.pending=false;
        this.finishRun(event.aborted);
				break;
			default:
				break;
		}
	}

  private finishRun(aborted:boolean){
				this.emitActivity({ kind: 'settled', aborted: this.domainCompletion.done?false:aborted, stopReason:this.domainCompletion.done?'completed':this.closing.control?.reason??(this.budgetExceeded||this.closing.reason==='turn_limit'||this.closing.reason==='duration_limit'||this.closing.reason==='token_limit'?'budget':aborted?'aborted':'completed') });
				this.settled({ aborted: this.domainCompletion.done?false:aborted, lastAssistantText: this.session.getLastAssistantText(), stopReason: this.domainCompletion.done?"completed":this.budgetExceeded || this.closing.reason==='turn_limit' || this.closing.reason==='duration_limit' || this.closing.reason==='token_limit' ? "budget" : aborted ? "aborted" : "completed", budgetReason:this.domainCompletion.done?undefined:this.budgetReason??(this.closing.reason==='settled'?undefined:this.closing.reason),settlementReason:this.domainCompletion.done?undefined:this.closing.control?.reason });
				this.resetSettled();
  }

  private canResumeCorrection(){
    return this.phase==='running'&&!this.inputAbort.signal.aborted&&!this.opts.signal?.aborted&&!this.budgetExceeded&&!this.hostContextFailure.error;
  }

	// -------------------------------------------------------------------------
	// 对话驱动
	// -------------------------------------------------------------------------

	/** 发送一条用户消息并等待本次 run settle（含 wrapup 续跑轮） */
	async prompt(text: string, images?: import("../evidence/attachments.js").ChatImage[]): Promise<RunResult> {
		if(this.hostContextFailure.error)throw this.hostContextFailure.error;
		this.modelError = undefined;
    this.compactionHealth.error=undefined;
		this.opts.signal?.throwIfAborted();
		const finished = this.settledPromise;
		const abort = () => { void this.abort(); };
		this.opts.signal?.addEventListener('abort', abort, { once: true });
		this.durationClosingDue=false;
    const clock=this.activeClock=new ActiveClock();
    if(this.humanWaiting)clock.pause();
    if(this.opts.maxDurationMs)clock.at(this.opts.maxDurationMs,() => {
			this.budgetExceeded = true;
      this.budgetReason = 'duration_limit';
			void this.abort();
		});
    // Reserve time inside (never beyond) the run deadline for durable writeback.
    let active = true;
    if(this.opts.maxDurationMs && this.opts.settlementTools && this.opts.wrapup)clock.at(this.opts.maxDurationMs-Math.min(30_000,this.opts.maxDurationMs*0.1),() => {
      this.durationClosingDue=true;
      void (async()=>{
        const decision = await this.opts.wrapup?.(this.wrapupContext('duration_limit'));
        if(!active || this.opts.signal?.aborted || this.finalResponse.done || this.closing.active || !decision)return;
        this.closing.active=true;this.closing.reason??='duration_limit';
        if(this.opts.stopOnFinalResponse)this.session.clearQueue();
        await this.session.sendCustomMessage({customType:'server_duration_budget',content:'时间预算即将耗尽。'+CLOSING_RULE+'\n'+decision.prompt,display:true},{deliverAs:'steer'});
      })().catch(()=>{ /* The hard deadline remains authoritative. */ });
    });
		try {
			await this.assertSkillInput(text);
      if(this.session.settingsManager.getCompactionEnabled()){
        const previous=this.session.messages.findLast(m=>m.role==='assistant');
        if(previous?.role==='assistant')await guardRecovery(this.opts,this.session.settingsManager,previous.stopReason);
      }
      try{
        await this.session.prompt(text,{images});
      }catch(error){
        // PI may reject the prompt when a checkpoint cannot be persisted.
        // Retain the specific checkpoint failure unless the host cancelled.
        if(!this.opts.signal?.aborted)this.assertCompactionHealthy();
        throw error;
      }
      while(this.correction.pending){
        // PI must finish cancellation and persist tool receipts before a new request.
        await this.correction.aborting;
        this.correction.pending=false;
        if(!this.canResumeCorrection()){
          this.session.clearQueue();this.finishRun(true);break;
        }
        this.correction.resuming=true;
        this.modelError=undefined;
        try{
          await this.session.sendCustomMessage({customType:'server_immediate_correction',display:false,
            content:'宿主已立即中断上一轮以应用纠偏。根据随后的纠偏消息与已有工具回执继续原任务；已完成操作不要重复，已取消或结果未知的操作先核对状态，不要自动重放。'}, {triggerTurn:true});
        }finally{this.correction.resuming=false;}
      }
			const result = await finished;
      await this.activityDelivery.drain();
      if(this.hostContextFailure.error)throw this.hostContextFailure.error;
      this.assertCompactionHealthy();
			if (this.modelError && !this.domainCompletion.done && !this.opts.signal?.aborted && !result.aborted) throw this.modelError;
			return result;
		} finally {
			active = false;
			clock.close();
      this.activeClock=undefined;
			this.opts.signal?.removeEventListener('abort', abort);
		}
	}

  // Independent chats let PI deliver steering at the next turn boundary.
  // Never enter the task runner's abort-and-resume path for this input.
  private assertConversationInput() {
    if (!this.opts.onQueuedInput || this.opts.platform?.taskID || !this.opts.platform?.conversationID)
      throw Object.assign(new Error('该会话不支持独立对话纠偏'), {statusCode:409});
    if (!this.session.isStreaming || !this.canResumeCorrection())
      throw Object.assign(new Error('当前回复尚未开始或已结束，消息未发送'), {statusCode:409});
  }
  conversationQueue(clear=false) {
    if (clear) {
      this.assertConversationInput();
      if (this.conversationInput) throw Object.assign(new Error('消息提交中，请稍后清空'), {statusCode:409});
      this.session.clearQueue();
    }
    return {steering:this.session.getSteeringMessages(),followUp:this.session.getFollowUpMessages()};
  }

  async queueConversationInput(mode:'steer'|'followUp', text:string) {
    this.assertConversationInput();
    if (this.conversationInput) throw Object.assign(new Error('上一条消息还在提交，请稍后再试'), {statusCode:409});
    const submit = async () => {
      await this.assertSkillInput(text);
      this.assertConversationInput();
      const disposition = await this.session[mode](text);
      if (this.inputAbort.signal.aborted || this.opts.signal?.aborted ||
          (!this.session.isStreaming && this.session.pendingMessageCount)) {
        this.session.clearQueue();
        throw Object.assign(new Error('当前回复已停止，待发消息已清空'), {statusCode:409});
      }
      return disposition;
    };
    const input = submit();
    this.conversationInput = input;
    try { return await input; }
    finally { this.conversationInput = undefined; }
  }

  private async assertSkillInput(text:string){
    const name=/^\/skill:([^\s]+)/.exec(text)?.[1];
    if(name&&this.opts.liveAllowedSkills&&!(await this.opts.liveAllowedSkills()).includes(name))throw new Error('Skill 已禁用或解除角色绑定');
  }

	/** 先经 Pi 原生输入处理，再立即取消当前调用；确认停止后在原会话应用纠偏。 */
	async steer(text: string): Promise<'queued' | 'handled'> {
    this.assertAcceptingInput();
    await this.assertSkillInput(text);
    this.assertAcceptingInput();
    const disposition=await this.session.steer(text);
    // PI input handlers can await. A final response/closing transition may win that race.
    if(this.opts.stopOnFinalResponse && this.phase!=='running'){
      this.session.clearQueue();
      this.assertAcceptingInput();
    }
    if(disposition==='queued'&&!this.correction.pending){
      this.correction.pending=true;
      this.opts.onSteeringInterrupt?.();
      // Do not abort inputAbort: it belongs to the whole Worker, including its continuation.
      this.correction.aborting=this.session.abort();
      this.emitActivity({kind:'host_status',phase:'steering_interrupt',text:'已请求立即纠偏，正在停止当前调用；确认停止后继续。'});
    }
		return disposition as 'queued' | 'handled';
	}

  get phase():'running'|'closing'|'completed'{
    return this.finalResponse.done||this.domainCompletion.done?'completed':this.closing.active?'closing':'running';
  }
  private assertAcceptingInput(){
    if(this.opts.stopOnFinalResponse&&this.phase!=='running')throw Object.assign(new Error('Worker 已进入收尾或完成，不再接受纠偏或追加工作'),{statusCode:409});
  }

	/** 排队 follow-up（本轮彻底结束后再生效） */
	async followUp(text: string): Promise<'queued' | 'handled'> {
    this.assertAcceptingInput();
    await this.assertSkillInput(text);
    this.assertAcceptingInput();
    const disposition=await this.session.followUp(text);
    if(this.opts.stopOnFinalResponse&&this.phase!=='running'){this.session.clearQueue();this.assertAcceptingInput();}
		return disposition as 'queued' | 'handled';
	}

	/** 中止当前运行并等待 idle */
	async abort(): Promise<void> {
    this.inputAbort.abort();
		await this.session.abort();
	}

	// -------------------------------------------------------------------------
	// 会话生命周期
	// -------------------------------------------------------------------------

	/** 当前会话文件路径（内存会话为 undefined；首条用户消息落盘后才存在） */
	get sessionFile(): string | undefined {
		return this.opts.canonicalSessionPath??this.session.sessionFile;
	}

	get sessionId(): string {
		return this.session.sessionId;
	}

	/** 当前完整消息列表（含自定义消息） */
	get messages(): readonly unknown[] {
		return this.session.messages;
	}

  get sessionEntries(): readonly SessionEntry[] {
    const manager=this.session.sessionManager,sessionID=manager.getSessionId(),count=manager.getEntryCount();
    if(this.entryCache?.sessionID!==sessionID||this.entryCache.count!==count)
      this.entryCache={sessionID,count,entries:manager.getEntries()};
    return this.entryCache.entries;
  }

  get sessionLeafId():string|null {return this.session.sessionManager.getLeafId();}

  /** Host metadata stays in the native transcript and never becomes a model instruction. */
  appendSessionEntry(customType:string,data:unknown):string {
    return this.session.sessionManager.appendCustomEntry(customType,data);
  }

  contextKeys(prefix: string): string[] {
    return this.session.sessionManager.getBranch().flatMap(e => {
      if(e.type !== 'custom_message' || e.customType !== 'fate_context') return [];
      const key = (e.details as {key?: string} | undefined)?.key;
      return key?.startsWith(prefix) ? [key] : [];
    });
  }

  /** A single durable custom message is both context and its delivery marker. Branch-aware. */
  async appendContextOnce(key: string, content: string): Promise<boolean> {
    const entries = this.session.sessionManager.getBranch();
    if (entries.some(e => e.type === 'custom_message' && e.customType === 'fate_context' &&
      (e.details as {key?: string} | undefined)?.key === key)) return false;
    await this.session.sendCustomMessage({customType:'fate_context',content,display:false,details:{key}}, {triggerTurn:false});
    return true;
  }

  private assertCompactionHealthy(){if(this.compactionHealth.error)throw new Error(`会话压缩失败：${this.compactionHealth.error.message}`);}

  async compact():Promise<void>{
    if(!await isCompactionAllowed(this.opts))throw Object.assign(new Error('系统设置已取消所有 Agent 的上下文压缩'),{statusCode:409});
    if(this.hostContextFailure.error)throw this.hostContextFailure.error;
    this.compactionHealth.error=undefined;
    this.opts.signal?.throwIfAborted();
    const cancel=()=>this.session.abortCompaction();
    this.opts.signal?.addEventListener('abort',cancel,{once:true});
    try{await this.session.compact();}catch(error){throw this.compactionHealth.error??error;}
    finally{this.opts.signal?.removeEventListener('abort',cancel);}
    this.assertCompactionHealthy();
    if(this.hostContextFailure.error)throw this.hostContextFailure.error;
  }

  get contextPolicy(){return this.opts.contextPolicy;}
  get compactionDiagnostics(){
    const {error: _error,cancelled=0,...counts}=this.compactionHealth;
    return {...counts,cancelled};
  }
  get runHistoryDiagnostics(){return {...this.runHistory};}

  get activeToolNames(){return this.session.getActiveToolNames();}
  get settlementDetail(){return this.closing.control?.prompt;}
  get settlementReason(){return this.closing.control?.reason;}

  get promptDiagnostics() {
    const names = new Set(this.session.getActiveToolNames());
    const tools = this.session.getAllTools().filter(t => names.has(t.name)).map(t => {
      const effective=this.opts.contextLayout?compactToolDeclaration(t):t;
      return {name:effective.name,description:effective.description,parameters:effective.parameters};
    });
    return {...systemPromptSize(this.session.systemPrompt, tools),context_layout:this.opts.contextLayout??'legacy',
      tool_declarations:'all_authorized',
      host_task_context:{...textSize(this.opts.contextLayout?hostTaskContext(this.opts.cwd,this.opts.taskContext):''),source:['stable-prefix-v7','stable-prefix-v8'].includes(this.opts.contextLayout??'')?'host_context_prefix':'host_request_tail'},
      assignment_context:{...textSize(this.opts.assignmentContext??''),source:'after_shared_task_prefix'},
      boundary_mode:this.opts.persistBoundaryContext?'native_snapshot_on_change':'request_tail'};
  }

	/** 在当前 runner 之外按路径恢复一个新 runner（同一 modelRuntime 可复用） */
	async resume(options: Omit<AgentRunnerOptions, 'resumeSessionPath' | 'modelRuntime'> & { modelRuntime?: ModelRuntime }): Promise<AgentRunner> {
		const path = this.sessionFile;
		if (!path) throw new Error('当前会话尚未落盘，无法 resume');
		return AgentRunner.create({
			...options,
      compactionSettings:options.compactionSettings??this.opts.compactionSettings,
      allowCompaction:this.opts.allowCompaction??options.allowCompaction,
			modelRuntime: options.modelRuntime ?? this.opts.modelRuntime,
			resumeSessionPath: path,
		});
	}

	async dispose(): Promise<void> {
    this.inputAbort.abort();
    if (this.conversationInput) await this.conversationInput.catch(()=>{});
    this.activeClock?.close();
    this.unbindContextWindow?.();
    if(this.opts.independent){
      this.unsubscribe();
      await this.opts.independent.detach();
      await this.activityDelivery.drain().catch(()=>{});
      await this.opts.modelPolicy?.finish?.();
      return;
    }
		try { await this.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); }
		finally {
      this.session.dispose();
      this.nativeToolDurations.clear();
      // Cancellation/disposal must release outstanding host writes, too. The
      // prompt already reports projection failures; do not mask its outcome.
      await this.activityDelivery.drain().catch(()=>{});
      await this.opts.modelPolicy?.finish?.();
    }
	}
}

// ---------------------------------------------------------------------------
// 内部辅助
// ---------------------------------------------------------------------------

/** 提取 assistant 消息的 thinking 块文本（pi ThinkingContent）。 */
function assistantThinking(message: unknown): string | undefined {
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === 'object' && block !== null && (block as { type?: string }).type === 'thinking') {
			const t = (block as { thinking?: unknown }).thinking;
			if (typeof t === 'string' && t.trim() !== '') parts.push(t);
		}
	}
	return parts.length > 0 ? parts.join('\n') : undefined;
}

/** 提取工具结果里的 text content（AgentToolResult.content[].text）。 */
// Allowlist diagnostic fields. Tool details may include large or private values.
function toolReceipt(result:unknown){
  const d=(result as {details?:Record<string,unknown>}|null)?.details;
  if(!d)return;
  if(d.outcome==='operation_uncertain'&&Number.isSafeInteger(d.operation_id))
    return {outcome:d.outcome,operation_id:d.operation_id,
      phase:d.phase==='receipt_persistence'||d.phase==='before_execution'||d.phase==='tool_execution'?d.phase:'unknown',
      timeout:d.reason==='tool_timeout'};
  if(d.outcome==='argument_validation'||d.outcome==='timeout'||d.outcome==='edit_precondition_failed'||d.outcome==='steering_cancelled')
    return {outcome:d.outcome};
}

function toolResultText(result: unknown): string | undefined {
	if (typeof result !== "object" || result === null) return undefined;
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return undefined;
	const texts: string[] = [];
	for (const block of content) {
		if (typeof block === "object" && block !== null && (block as { type?: string }).type === "text") {
			const t = (block as { text?: unknown }).text;
			if (typeof t === "string") texts.push(t);
		}
	}
	return texts.length > 0 ? texts.join("\n") : undefined;
}

/** wrapup 已用轮数的 per-runner 计数（通过闭包挂到 opts 上，避免静态状态串会话） */
const wrapupCounters = new WeakMap<AgentRunnerOptions, number>();
function this_wrapupUsed(opts: AgentRunnerOptions): number {
	return wrapupCounters.get(opts) ?? 0;
}
function incWrapup(opts: AgentRunnerOptions): void {
	wrapupCounters.set(opts, this_wrapupUsed(opts) + 1);
}

function assistantText(message: unknown): string {
	if (typeof message !== 'object' || message === null) return '';
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return '';
	return content
		.filter((c): c is { type: 'text'; text: string } => typeof c === 'object' && c !== null && (c as { type: string }).type === 'text')
		.map((c) => c.text)
		.join('');
}
