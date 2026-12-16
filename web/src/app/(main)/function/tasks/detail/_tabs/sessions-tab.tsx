"use client";

import {SystemAuditTimeline} from "./system-audit-timeline";
import {auditKey,auditHistoryQuery,auditSessionKeys,type AuditFilter} from "@/lib/system-audit";

import {tokenUsageDetails} from "@/lib/token-usage";
import {TokenSummary} from "@/components/token-summary";
import {humanInputSession} from '@/lib/human-input';
import {HumanInputsContext,HumanInputInbox,useHumanInputs} from '@/components/human-input';
import {WorkerComposer} from "@/components/worker-composer";
import {notifyTurnSummaries} from '@/lib/turn-summary';

import { preserveTranscriptPosition } from "@/lib/transcript-scroll";
import { openActivityStream } from "@/lib/activity-event-source";
import { withLiveStreams, mergeConversationActivities, type StreamSnapshot } from "@/lib/conversation-turns";
import * as React from "react";
import {useWorkspaceState} from "@/hooks/use-workspace-state";
import { lastMainActivity } from "@/lib/worker-feedback";
import { executionControlLabel } from "@/lib/execution-control";
import { useRouter, useSearchParams } from "next/navigation";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { MessageSearch } from "@/components/message-search";
import { messageSearchPosition } from "@/lib/message-search";
import { SourceTranscript } from "@/components/source-transcript";

import {
  ArrowRightIcon,
  BrainIcon,
  CheckIcon,
  CircleSlashIcon,
  CirclePauseIcon,
  ClockIcon,
  HistoryIcon,
  ListChecksIcon,
  LoaderCircleIcon,
  Loader2Icon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RadioIcon,
  RotateCwIcon,
  ShieldAlertIcon,
  SquareIcon,
  Trash2Icon,
  UserIcon,
  WifiOffIcon,
  XIcon,
  ZapOffIcon,
} from "lucide-react";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { MentionTextarea } from "@/components/mention-textarea";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import { InputGroupButton } from "@/components/ui/input-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { api, sseUrl } from "@/lib/api";
import { shouldSubmitOnKey, useChatSendMode } from "@/lib/chat-send-mode";
import { taskAssetSourceLabel, taskAssetTypeLabel } from "@/lib/task-assets";
import { SessionToolCalls } from "@/components/session-tool-calls";
import { toolCallRevision } from "@/lib/tool-calls";
import type {
  Activity,
  ChatAttachment,
  IntentAsset,
  Session,
  SessionStatus,
  SessionTokenUsage,
  TaskNode,
  TokenTotal,
} from "@/lib/types";
import { cn } from "@/lib/utils";

import { RelatedSessions, RelatedSessionDetail } from "./related-sessions";
import { TaskSessionFooter } from "@/components/task-session-footer";
import { ConversationComposer, ConversationPane } from "@/components/conversation-composer";
import { InputGroupTextarea } from "@/components/ui/input-group";
import { SessionTranscript, SessionWorkspace, type TranscriptPositions } from "./session-workspace";
import { WorkerQueue } from "./worker-queue";
import type { PlannerTodo } from "@/lib/planner-todos";

// fmtBytes renders a human file size for attachment chips (mirrors transcript.tsx).
function fmtBytes(n: number): string {
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(1)} KB`;
  return `${n} B`;
}

// ── Reliability model (see docs/task-session-history-sse-remediation.md) ──────────
// The task's activity is NO LONGER one unbounded `allActivity` array replayed from
// SSE since=0. Instead:
//   • Each UI session (main | plan | intent:<id>) has its own lazily-loaded, reverse-
//     paginated cache (SessionState below). Opening a session loads only its latest
//     page; scrolling up pages older history in.
//   • A single task-level SSE (opened at since=snapshot_cursor from the first history
//     page) tails ALL agents' new activity; frames are dispatched by session_key.
//   • History + SSE meet gap-free at snapshot_cursor and are merged by seq (dedup),
//     so refresh / tab-switch / sleep / reconnect never drop the newest records.

const PAGE = 200; // history page size
const MAX_KEEP = 4000; // per-session in-memory cap; older pages re-fetched on scroll-up
const STREAM_WINDOW_MS = 5000; // "live" = activity seen within this window
// One session's lazily-loaded, reverse-paginated cache. `lastTs`/`unread` are kept
// live even for sessions that were never opened, so the list shows liveness + unread
// without holding their full history.
type SessionState = {
  items: Activity[];
  loaded: boolean;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean; // older history remains above the loaded window
  earliestSeq: number; // earliest loaded id — reverse-pagination anchor
  unread: number;
  lastTs: string; // most-recent activity time (drives live badge; updated even when unloaded)
  error?: string;
};
type SessionStore = Record<string, SessionState>;

function emptyState(): SessionState {
  return {
    items: [],
    loaded: false,
    loading: false,
    loadingMore: false,
    hasMore: false,
    earliestSeq: 0,
    unread: 0,
    lastTs: "",
  };
}

// sessionKeyOf routes an activity to its stable session key. worker="planner" covers
// BOTH the Goal Agent's round-0 decomposition and the Planner (single Plan session).
function sessionKeyOf(a: Activity): string {
  if (a.worker === "system" || a.kind === "llm_switch" || a.kind === "llm_failover") return "system";
  if (a.worker === "mainagent" || a.worker === "main") return `main:${a.main_seg ?? 0}`; // one key per conversation segment
  if (a.worker === "planner" || a.worker === "goals") return "plan";
  if (a.intent_id) return `intent:${a.intent_id}`;
  return "unknown";
}

// mergeBySeq unions two activity lists by seq (dedup) in ascending seq order. Every
// data source — latest page, older page, SSE compensation, live tail — goes through
// this, so history responses can never clobber live records received meanwhile.
const mergeBySeq = mergeConversationActivities;

const sessionStatusIcons = {
  running: { label: "执行中", icon: LoaderCircleIcon, color: "bg-sky-500/10 text-sky-700 dark:text-sky-300" },
  paused: { label: "已暂停", icon: CirclePauseIcon, color: "bg-[color-mix(in_oklch,var(--status-warning)_10%,transparent)] text-[var(--status-warning)]" },
  pending: { label: "待领取", icon: ClockIcon, color: "bg-muted text-muted-foreground" },
  done: { label: "已完成", icon: CheckIcon, color: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" },
  stopped: { label: "已停止", icon: CirclePauseIcon, color: "bg-[color-mix(in_oklch,var(--status-warning)_10%,transparent)] text-[var(--status-warning)]" },
  blocked: { label: "执行失败", icon: XIcon, color: "bg-red-500/10 text-red-700 dark:text-red-300" },
  exhausted: { label: "预算耗尽", icon: ZapOffIcon, color: "bg-violet-500/10 text-violet-700 dark:text-violet-300" },
} satisfies Record<SessionStatus, { label: string; icon: typeof CheckIcon; color: string }>;

function statusIcon(status: SessionStatus, executionCancelled = false, stopReason?: string) {
  const controlLabel = executionControlLabel(stopReason, status);
  const { label, icon: Icon, color } = executionCancelled
    ? { label: "已取消执行", icon: CircleSlashIcon, color: "bg-violet-500/10 text-violet-700 dark:text-violet-300" }
    : controlLabel ? { ...sessionStatusIcons.paused, label: controlLabel }
    : sessionStatusIcons[status];
  return (
    <span className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-full", color)}
      role="img" aria-label={label} title={label}>
      <Icon className={cn("size-3.5", status === "running" && !executionCancelled && "animate-spin")} strokeWidth={2.25} />
    </span>
  );
}

// fmtDuration renders an elapsed milliseconds span compactly (90s → 1m30s).
function fmtDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

const roleMeta = {
  mainagent: { label: "主 Agent", icon: UserIcon },
  planner: { label: "目标与规划", icon: BrainIcon },
  worker: { label: "Workers", icon: RadioIcon },
  system: { label: "系统审计", icon: HistoryIcon },
} as const;

// The main-agent session is the interactive entry point of this tab and has no
// dedicated backend "sessions" endpoint — it is a fixed UI affordance whose
// transcript is the main-agent activity stream (worker="mainagent") for the task.
// A main-agent session is one resettable conversation segment. Segment 0 is the
// original session; "新建会话" creates further segments (seq 1,2,…) so the agent
// starts on a clean transcript while the task's graph/assets/goal stay shared. Each
// segment is a switchable UI session; only the current (highest) one is writable.
const mainSessionId = (seg: number) => `s-main-${seg}`;
const mainSessionKey = (seg: number) => `main:${seg}`;
const mainSessionTitle = (seg: number) => `主 Agent · 会话 #${seg + 1}`;
const MAIN_ID = mainSessionId(0);
const MAIN_SESSION: Session = {
  id: MAIN_ID,
  role: "mainagent",
  title: mainSessionTitle(0),
  status: "running",
  live: true,
  last_activity: "",
  seg: 0,
};

// The planner session is, like the main-agent session, a fixed UI affordance with
// no dedicated backend "sessions" endpoint — its transcript is every activity step
// the planner emits (worker === "planner", which also carries the Goal Agent's
// round-0 decomposition; the planner carries no intent_id since it generates intents).
const PLANNER_ID = "s-planner";
const PLANNER_SESSION: Session = {
  id: PLANNER_ID,
  role: "planner",
  title: "目标与规划 · Goals / Planner",
  status: "running",
  live: true,
  last_activity: "",
};

// Curated audit history is paginated on the server and shares the task SSE.
const SYSTEM_ID = "s-system";
const SYSTEM_SESSION: Session = {
  id: SYSTEM_ID,
  role: "system",
  title: "系统事件",
  status: "done",
  live: false,
  last_activity: "",
};

// keyForSession maps a UI Session → its stable store key (main:<seg> | plan | intent:<id>).
function keyForSession(s: Session): string {
  if (s.role === "mainagent") return `main:${s.seg ?? 0}`;
  if (s.role === "planner") return "plan";
  if (s.role === "system") return "system";
  return `intent:${s.intent_id}`;
}

// Map an exploration intent (TaskNode) state → a session status the UI renders.
function intentStatus(state: string): SessionStatus {
  switch (state) {
    case "done":
      return "done";
    case "blocked":
      return "blocked";
    case "exhausted":
      return "exhausted";
    case "stopped":
      return "stopped";
    case "paused":
      return "paused";
    case "open": // 待领取，区别于执行中
      return "pending";
    default: // running
      return "running";
  }
}

// Intent state survives executor loss. Only the fenced worker slot proves live execution.
function intentToSession(n: TaskNode, pausePending: boolean): Session {
  const label = (n.payload ?? "").trim();
  const state = intentStatus(n.state === "running" && n.executor_active === false ? "open" : n.state);
  return {
    id: n.id,
    role: "worker",
    title: label || `Intent ${n.id}`,
    status: state,
    live: !n.inherited && n.executor_active === true,
    stopping: !n.inherited && n.executor_active === true && (pausePending || state === "paused" || state === "stopped"),
    last_activity: n.ts,
    intent_id: n.id,
    source_task_id: n.source_task_id,
    inherited: n.inherited,
  };
}

function SessionItem({
  s,
  active,
  displayTitle,
  stopTitle,
  stopReason,
  unread,
  onClick,
  onCancel,
  onResume,
  onDelete,
  selected,
  onSelect,
  controlling,
  executionCancelled,
}: {
  s: Session;
  active: boolean;
  displayTitle: string;
  stopTitle?: string;
  stopReason?: string;
  unread?: number;
  onClick: () => void;
  onCancel?: () => void;
  onResume?: () => void;
  onDelete?: () => void;
  selected?: boolean;
  onSelect?: (selected: boolean) => void;
  controlling?: boolean;
  executionCancelled?: boolean;
}) {
  const exiting = s.stopping;
  const icon = exiting ? (
    <Spinner role="img" aria-label="等待执行器退出" />
  ) : executionCancelled ? (
    statusIcon(s.status, true)
  ) : s.role === "worker" ? (
    statusIcon(s.status, false, stopReason)
  ) : s.live ? (
    statusIcon("running")
  ) : null;

  const cancellable =
    s.role === "worker" &&
    !s.inherited &&
    !executionCancelled && !exiting &&
    (s.status === "pending" || s.status === "running" || s.status === "paused");
  return (
    <div
      className={cn(
        "group/session flex w-full items-center rounded-md transition-colors",
        active ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
      )}
    >
      {onSelect && (
        <Checkbox
          className="ml-2 shrink-0"
          checked={selected}
          disabled={controlling}
          onCheckedChange={(value) => onSelect(value === true)}
          aria-label={`选择 Worker #${s.intent_id}`}
        />
      )}
      <Tooltip><TooltipTrigger asChild>
      <Button variant="ghost"
        type="button"
        onClick={onClick}
        size="sm"
        className="h-auto min-w-0 flex-1 justify-start gap-1 px-2 py-1.5 text-left"
      >
        {icon ?? <span className="size-5 shrink-0" />}
        {s.intent_id && (
          <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
            #{s.intent_id}
          </span>
        )}
        {s.inherited && s.source_task_id && (
          <Badge variant="outline" className="shrink-0">
            来源 #{s.source_task_id}
          </Badge>
        )}
        <span
          className={cn("min-w-0 flex-1 truncate text-sm font-medium", executionCancelled && "text-muted-foreground")}
        >
          {displayTitle}
        </span>
        {(exiting || executionCancelled) && (
          <Badge variant="outline" className="shrink-0">
            {exiting ? "正在停止" : "已取消执行"}
          </Badge>
        )}
        {!active && unread ? (
          <span className="inline-flex min-w-4 items-center justify-center rounded-md bg-blue-500/15 px-1 text-[10px] font-medium tabular-nums text-blue-600 dark:text-blue-400">
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
        {s.live && !exiting && (
          <span className="inline-flex items-center gap-1 rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
            <span className="size-1 animate-pulse rounded-full bg-blue-500" />
            实时
          </span>
        )}
      </Button>
      </TooltipTrigger><TooltipContent side="right" collisionPadding={12} className="max-h-[70dvh] max-w-[min(48rem,calc(100vw-2rem))] overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed">{s.intent_id && `#${s.intent_id} · `}{displayTitle}
        {stopTitle && <p className="mt-1">结束原因 · {stopTitle}</p>}
      </TooltipContent></Tooltip>
      {onDelete && (
        <Button
          variant="ghost"
          size="icon-xs"
          title="删除 Worker"
          aria-label="删除 Worker"
          disabled={controlling}
          onClick={onDelete}
        >
          <Trash2Icon />
        </Button>
      )}
      {cancellable && (
        <div className="flex shrink-0 items-center gap-0.5 pr-1 opacity-100 sm:opacity-0 sm:transition-opacity sm:group-hover/session:opacity-100 sm:group-focus-within/session:opacity-100">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onCancel}
            disabled={controlling}
            title="取消 Worker 执行"
            aria-label="取消 Worker 执行"
          >
            <CircleSlashIcon />
          </Button>
        </div>
      )}
    </div>
  );
}

function truncateWorkerAssetLabel(value: string, maxChars = 30): string {
  const chars = Array.from(value.trim());
  if (chars.length <= maxChars) return chars.join("");
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

function WorkerAssetBadge({ assets }: { assets: IntentAsset[] }) {
  const displayAssets = assets.filter(
    (asset) => asset.type === "root_domain" || asset.type === "subdomain" || asset.type === "ip",
  );
  if (displayAssets.length === 0) return null;

  const first = displayAssets[0];
  const firstRawLabel = first.label.trim() || `#${first.asset_id}`;
  const firstLabel = truncateWorkerAssetLabel(firstRawLabel);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="outline" className="max-w-60 shrink-0 font-normal" title={firstRawLabel}>
          <span className="truncate">当前资产：{firstLabel}</span>
          {displayAssets.length > 1 && <span className="shrink-0 tabular-nums">+{displayAssets.length - 1}</span>}
        </Badge>
      </TooltipTrigger>
      <TooltipContent side="right" align="start" className="max-w-sm">
        <div className="flex flex-col gap-2">
          {displayAssets.map((asset) => (
            <div key={`${asset.intent_id}-${asset.asset_id}`} className="min-w-0">
              <div className="break-all font-mono text-xs">{asset.label.trim() || `#${asset.asset_id}`}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {taskAssetTypeLabel(asset.type)} · {taskAssetSourceLabel(asset.source)}
                {asset.inherited ? ` · 来源任务 #${asset.source_task_id}` : ""}
              </div>
              <div className="mt-0.5 [overflow-wrap:anywhere] text-xs">{asset.source_summary}</div>
            </div>
          ))}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

export function SessionsTab({
  taskId,
  visible = true,
  processOpen, onProcessOpenChange,
  onPlannerStateChange,
  workerExecutionAllowed = true,
  pausePending = false,
}: {
  taskId: string;
  visible?: boolean;
  processOpen: boolean;
  onProcessOpenChange: (open: boolean) => void;
  workerExecutionAllowed?: boolean;
  pausePending?: boolean;
  onPlannerStateChange?: (state:{taskId:string;todos:PlannerTodo[]|null;connected:boolean})=>void;
}) {
  const humanInputs=useHumanInputs(taskId);
  const [auditFilter,setAuditFilter]=React.useState<AuditFilter>("all");
  const [completedCount, setCompletedCount] = React.useState<number | null>(null);
  const [relatedSession,setRelatedSession]=React.useState<import("@/lib/types").Conversation|null>(null);
  const [selectedSessionId, setActiveId] = React.useState(PLANNER_ID);
  const [sourceIntent, setSourceIntent] = React.useState<TaskNode | null>(null);
  const [sourceSession, setSourceSession] = React.useState<Session | null>(null);
  const route = useRouter();
  const params = useSearchParams();
  const focusSession = params.get("session") || "";
  const focusSeq = Number(params.get("activity"));
  const focused =
    Number.isSafeInteger(focusSeq) && focusSeq > 0 && /^(main:\d+|plan|intent:[1-9]\d*)$/.test(focusSession);
  const invalidFocus = (params.has("session") || params.has("activity")) && !focused;
  const clearFocus = () => {
    const next = new URLSearchParams(params);
    next.delete("session");
    next.delete("activity");
    next.delete("message_query");
    next.delete("message_field");
    next.delete("message_offset");
    route.replace(`/function/tasks/detail?${next}`, { scroll: false });
  };
  const activeId = selectedSessionId;
  // Main-agent conversation segments (newest-first); currentSeg is the writable one.
  const [mainSegs, setMainSegs] = React.useState<{ seq: number; created_at: string }[]>([{ seq: 0, created_at: "" }]);
  const [currentSeg, setCurrentSeg] = React.useState(0);
  const [creatingMain, setCreatingMain] = React.useState(false);
  const [confirmNewMain, setConfirmNewMain] = React.useState(false);
  // Per-session lazily-loaded caches, keyed by session_key (main | plan | intent:<id>).
  const [store, setStore] = React.useState<SessionStore>({});
  const [plannerTodos, setPlannerTodos] = React.useState<PlannerTodo[] | null>(null);
  // Worker sessions derived from exploration intents (paged past the old 300 cap).
  const [intents, setIntents] = React.useState<TaskNode[]>([]);
  const [intentAssets, setIntentAssets] = React.useState<IntentAsset[]>([]);
  const [olderIntentAssets, setOlderIntentAssets] = React.useState<IntentAsset[]>([]);
  const [olderIntents, setOlderIntents] = React.useState<TaskNode[]>([]);
  const [firstIntentsHasMore, setFirstIntentsHasMore] = React.useState(false);
  const [olderIntentsHasMore, setOlderIntentsHasMore] = React.useState(false);
  const [hasLoadedOlderIntentsPage, setHasLoadedOlderIntentsPage] = React.useState(false);
  const [loadingOlderIntents, setLoadingOlderIntents] = React.useState(false);
  const [input, setInput] = useWorkspaceState(`task:${taskId}`,"main-draft","");
  const [sending, setSending] = React.useState(false);
  const [steering, setSteering] = React.useState(false);
  const [stopping, setStopping] = React.useState(false);
  const [mainChatRunning, setMainChatRunning] = React.useState<boolean | null>(null);
  const [controllingIntent, setControllingIntent] = React.useState<string | null>(null);
  const [workerSelectionMode, setWorkerSelectionMode] = React.useState(false);
  React.useEffect(() => {
    void taskId; // Task changes reset the selection scope.
    setWorkerSelectionMode(false);
    setSelectedWorkers(new Set());
    setDeleteWorkers([]);
    deletedWorkerIds.current.clear();
  }, [taskId]);
  const [selectedWorkers, setSelectedWorkers] = React.useState<Set<string>>(new Set());
  const [deleteWorkers, setDeleteWorkers] = React.useState<Session[]>([]);
  const deletedWorkerIds = React.useRef(new Set<string>());
  const [batchCancelIds, setBatchCancelIds] = React.useState<string[]>([]);
  const [cancelIntent, setCancelIntent] = React.useState<Session | null>(null);
  const [cancelReason, setCancelReason] = React.useState("");
  // 方式1 文件上传:选好的附件(已落到任务工作目录 uploads/),随下条消息一起发。
  const [attachments, setAttachments] = React.useState<ChatAttachment[]>([]);
  const [uploading, setUploading] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  async function pickFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const r = await api.chatUpload("task", taskId, Array.from(files));
      setAttachments((prev) => [...prev, ...r.attachments]);
    } catch (e) {
      toast.error(`上传失败：${(e as Error).message}`);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  // Start a fresh main-agent session: only the segment counter advances — the task's
  // graph/assets/goal are untouched, so the agent continues over the same task with a
  // clean context. The old segment stays as read-only history you can switch back to.
  async function createMainSession() {
    if (creatingMain) return;
    setCreatingMain(true);
    try {
      const r = await api.newMainSession(taskId);
      setMainSegs((prev) => [{ seq: r.seq, created_at: r.created_at }, ...prev.filter((m) => m.seq !== r.seq)]);
      setCurrentSeg(r.current ?? r.seq);
      // Seed an empty, loaded state so the new (empty) session renders immediately.
      setStore((prev) => ({ ...prev, [mainSessionKey(r.seq)]: { ...emptyState(), loaded: true } }));
      setActiveId(mainSessionId(r.seq));
      setRelatedSession(null);
      clearFocus();
      setInput("");
    } catch (e) {
      toast.error(`新建会话失败：${(e as Error).message}`);
    } finally {
      setCreatingMain(false);
      setConfirmNewMain(false);
    }
  }

  const patchIntentState = React.useCallback(
    (intentId: string, state?: string, cancelled?: boolean, reason?: string, executorActive?: boolean, resumePending?: boolean) => {
      const patch = (rows: TaskNode[]) =>
        state
          ? rows.map((row) => {
              if (row.id !== intentId) return row;
              let payload = row.payload;
              if (cancelled !== undefined) {
                try {
                  const p = JSON.parse(payload || "{}");
                  payload = JSON.stringify({
                    ...p,
                    cancelled_by_user: cancelled,
                    ...(reason ? { cancel_reason: reason } : {}),
                  });
                } catch {
                  /* Refreshed server rows will reconcile malformed legacy payloads. */
                }
              }
              return { ...row, state, payload, ...(executorActive === undefined ? {} : { executor_active: executorActive }), ...(resumePending === undefined ? {} : { resume_pending: resumePending }) };
            })
          : rows.filter((row) => row.id !== intentId);
      setIntents(patch);
      setOlderIntents(patch);
    },
    [],
  );

  const [pausingIntent, setPausingIntent] = React.useState<string | null>(null);

  const controlWorker = React.useCallback(
    async (session: Session, action: "pause" | "resume" | "cancel", reason?: string) => {
      if (!session.intent_id || session.inherited || controllingIntent) return;
      setControllingIntent(session.intent_id);
      if (action === "pause") setPausingIntent(session.intent_id);
      // Keep notifications clear of the pause/resume controls at the pane foot.
      const notice = { position: "top-right" as const };
      try {
        const result = await api.controlIntent(taskId, session.intent_id, action, reason);
        patchIntentState(session.intent_id, result.state, result.cancelled_by_user, result.cancel_reason, result.state === "running" || result.status === "waiting_for_executor", result.status === "resume_requested");
        if (action === "pause") {
          if(result.execution_confirmed===false)toast.info(`Worker #${session.intent_id} 正在停止，等待执行器退出`, notice);
          else toast.success(`Worker #${session.intent_id} 已暂停`, notice);
        } else if (action === "resume") {
          if(result.status === "resume_requested")toast.info(`Worker #${session.intent_id} 正在恢复，等待执行器领取`, notice);
          else if(result.state === "running")toast.success(`Worker #${session.intent_id} 已恢复执行`, notice);
          else toast.info(`Worker #${session.intent_id} 状态已更新`, notice);
        } else {
          // 取消 = 停止意图并附原因（不销毁意图与产出）；保留会话，状态置为 stopped。
          if (result.execution_confirmed === false) toast.info(`Worker #${session.intent_id} 正在停止，等待执行器退出`, notice);
          else toast.success(`Worker #${session.intent_id} 已取消执行`, notice);
          setCancelReason("");
        }
      } catch (error) {
        toast.error(`Worker 操作失败：${(error as Error).message}`, notice);
      } finally {
        setControllingIntent(null);
        setPausingIntent(null);
        setCancelIntent(null);
      }
    },
    [controllingIntent, patchIntentState, taskId],
  );

  const controlWorkerBatch = async (ids: string[], action: "cancel" | "resume", reason?: string) => {
    if (controllingIntent || ids.length === 0) return;
    setControllingIntent("batch");
    const succeeded = new Set<string>();
    const failures: string[] = [];
    try {
      for (const id of ids) {
        try {
          const result = await api.controlIntent(taskId, id, action, reason);
          patchIntentState(id, result.state, result.cancelled_by_user, result.cancel_reason, result.state === "running" || result.status === "waiting_for_executor", result.status === "resume_requested");
          succeeded.add(id);
        } catch (error) {
          failures.push(`#${id}：${(error as Error).message}`);
        }
      }
      setSelectedWorkers((previous) => new Set([...previous].filter((id) => !succeeded.has(id))));
      const label = action === "cancel" ? "提交取消请求" : "提交恢复请求";
      if (succeeded.size) toast.success(`${succeeded.size} 个 Worker 已${label}`);
      if (failures.length)
        toast.error(`${failures.length} 个 Worker 操作失败，已保留选择`, { description: failures.join("；") });
    } finally {
      setControllingIntent(null);
      setBatchCancelIds([]);
      setCancelReason("");
    }
  };

  // SSE connection state — surfaced so a dropped realtime link is visible, never
  // silently shown as "no messages".
  const [sseLive, setSseLive] = React.useState(false);
  // Whole-task token total (all agents), polled from the backend aggregate.
  const [taskTokens, setTaskTokens] = React.useState<TokenTotal | null>(null);
  const [sessionTokens, setSessionTokens] = React.useState<Record<string, SessionTokenUsage>>({});
  // Refs backing SSE/loading without re-render churn.
  const snapshotRef = React.useRef(0); // task-level snapshot cursor → SSE since=
  const lastStreamCursorRef = React.useRef<number | null>(null);
  const bootTaskRef = React.useRef<string | null>(null);
  const esRef = React.useRef<ReturnType<typeof openActivityStream> | null>(null);
  // Transient provider text is separate from the durable, sequence-numbered transcript.
  const [streaming, setStreaming] = React.useState<StreamSnapshot[]>([]);
  const activeKeyRef = React.useRef("plan");
  const [transcriptPositions] = React.useState<TranscriptPositions>(() => new Map());
  const [olderLoads] = React.useState(() => new Set<string>());
  const llmToastSeqRef = React.useRef<Set<number>>(new Set());
  const chatStatusRequestRef = React.useRef(0);
  const firstIntentsRef = React.useRef<TaskNode[]>([]);
  // Per-key request token: a stale response for a key is ignored (guards fast
  // latest/older interleaving). Writes are ALWAYS keyed, so a late response can only
  // touch its own session cache — never the currently-viewed one (see §7.5).
  const reqTokenRef = React.useRef<Record<string, number>>({});
  // Keys with a latest-page load in flight — dedups the double trigger where the
  // first-load effect and the active-session effect both want "main" on mount (the
  // former also opens the SSE, so it must not be pre-empted).
  const loadingKeysRef = React.useRef<Set<string>>(new Set());

  // ── store helpers ──────────────────────────────────────────────────────────────
  const patchStore = React.useCallback((key: string, fn: (s: SessionState) => SessionState) => {
    setStore((prev) => ({ ...prev, [key]: fn(prev[key] ?? emptyState()) }));
  }, []);

  // Load a session's LATEST page (before=0) on first open. Keyed + request-token
  // guarded so a switch away can't corrupt the view.
  const loadSession = React.useCallback(
    (key: string) => {
      if (loadingKeysRef.current.has(key)) return; // already in flight (e.g. main on mount)
      loadingKeysRef.current.add(key);
      const token = (reqTokenRef.current[key] ?? 0) + 1;
      reqTokenRef.current[key] = token;
      patchStore(key, (s) => ({ ...s, loading: true, error: undefined }));

      api
        .activityHistory(taskId, auditHistoryQuery(key).session, 0, PAGE, {auditType:auditHistoryQuery(key).auditType})
        .then((r) => {
          if (reqTokenRef.current[key] !== token) return; // superseded
          if (r.snapshotCursor > snapshotRef.current) snapshotRef.current = r.snapshotCursor;
          patchStore(key, (s) => {
            const items = mergeBySeq(r.items, s.items); // keep any live frames arrived meanwhile
            return {
              ...s,
              items,
              loaded: true,
              loading: false,
              hasMore: r.hasMore,
              earliestSeq: items.length ? items[0].seq : 0,
              unread: 0,
              error: undefined,
            };
          });
        })
        .catch((e) => {
          if (reqTokenRef.current[key] !== token) return;
          patchStore(key, (s) => ({ ...s, loading: false, error: (e as Error).message || "加载失败" }));
        })
        .finally(() => loadingKeysRef.current.delete(key));
    },
    [taskId, patchStore],
  );

  // Load one older page (scroll-up) for a session, preserving scroll position.
  const loadEarlier = React.useCallback(
    (key: string, viewport: () => HTMLElement | null) => {
      const st = store[key];
      if (!st || st.loadingMore || !st.hasMore || !st.earliestSeq || olderLoads.has(key)) return;
      olderLoads.add(key);
      const restore = preserveTranscriptPosition(viewport());
      patchStore(key, (s) => ({ ...s, loadingMore: true }));
      api
        .activityHistory(taskId, auditHistoryQuery(key).session, st.earliestSeq, PAGE, {auditType:auditHistoryQuery(key).auditType})
        .then((r) => {
          patchStore(key, (s) => {
            const items = mergeBySeq(r.items, s.items);
            return {
              ...s,
              items,
              loadingMore: false,
              hasMore: r.hasMore,
              earliestSeq: items.length ? items[0].seq : s.earliestSeq,
            };
          });

        })
        .catch(() => {
          patchStore(key, (s) => ({ ...s, loadingMore: false }));
        }).finally(() => { olderLoads.delete(key); restore(); });
    },
    [taskId, store, patchStore, olderLoads],
  );

  // ── task token total (whole task, all agents) ───────────────────────────────────
  React.useEffect(() => {
    if (!visible) return;
    let alive = true;
    const load = () =>
      api
        .tokenStats(taskId)
        .then((r) => {
          if (!alive) return;
          setTaskTokens(r.total);
          setSessionTokens(Object.fromEntries(r.sessions.map((item) => [item.session, item])));
        })
        .catch(() => {
          // Polling is best-effort; the next interval retries automatically.
        });
    void load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [taskId, visible]);

  React.useEffect(() => {
    if (!visible) return;
    let alive = true;
    setMainChatRunning(null);
    const load = () => {
      const request = ++chatStatusRequestRef.current;
      return api
        .chatStatus(taskId)
        .then(({ running }) => {
          if (alive && chatStatusRequestRef.current === request) setMainChatRunning(running);
        })
        .catch(() => {
          // Keep the last authoritative value. Before the first success, recent
          // activity remains a conservative fallback.
        });
    };
    void load();
    const timer = setInterval(load, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [taskId, visible]);

  // Re-render on a timer so "streaming" liveness recomputes as activity goes stale.
  const [tick, setTick] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!visible) return;
    const id = setInterval(() => setTick(Date.now()), 1500);
    return () => clearInterval(id);
  }, [visible]);

  // ── first load + single task SSE ────────────────────────────────────────────────
  // On task open: load Main's latest page, take the task-level snapshot cursor from
  // it, THEN open ONE task SSE at since=snapshot_cursor. History covers id≤cursor and
  // the SSE covers id>cursor with no gap. The SSE tails ALL agents; frames are routed
  // by session_key. EventSource auto-reconnects and (via our `id:` lines → Last-Event-
  // ID) resumes from the DB, so a dropped realtime link self-heals; seq-merge dedups.
  React.useEffect(() => {
    if (!visible) return;
    const resumeCursor = bootTaskRef.current === taskId ? lastStreamCursorRef.current : null;
    if (bootTaskRef.current !== taskId) {
      bootTaskRef.current = taskId;
      setStore({});
      setPlannerTodos(null);
      setIntents([]);
      setIntentAssets([]);
      setOlderIntentAssets([]);
      setOlderIntents([]);
      setFirstIntentsHasMore(false);
      setOlderIntentsHasMore(false);
      setHasLoadedOlderIntentsPage(false);
      setCompletedCount(null);
      setTaskTokens(null);
      setSessionTokens({});
      firstIntentsRef.current = [];
      setActiveId(PLANNER_ID); // a stale worker id from the previous task must not leak in
      setMainSegs([{ seq: 0, created_at: "" }]);
      setCurrentSeg(0);
      snapshotRef.current = 0;
      lastStreamCursorRef.current = null;
      llmToastSeqRef.current = new Set();
      reqTokenRef.current = {};
    }
    setSseLive(false);
    // Reserve the initial main key so the active-session effect (which fires for main on
    // mount) won't double-load it and pre-empt the SSE opened here.
    loadingKeysRef.current = new Set([mainSessionKey(0)]);
    let alive = true;
    let pending: Activity[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flushActivities = () => {
      flushTimer = undefined;
      if (!alive || !pending.length) return;
      lastStreamCursorRef.current = pending.reduce((cursor,item)=>Math.max(cursor,item.seq),lastStreamCursorRef.current ?? 0);
      const batches = new Map<string, Activity[]>();
      for (const activity of pending) {
        for(const key of auditSessionKeys(activity,sessionKeyOf(activity))){
          const batch = batches.get(key) ?? [];
          batch.push(activity);
          batches.set(key, batch);
        }
      }
      pending = [];
      const activeK = activeKeyRef.current;

      setStore((prev) => {
        const next = { ...prev };
        for (const [key, batch] of batches) {
          const cur = prev[key] ?? emptyState();
          const lastTs = lastMainActivity(batch)?.ts ?? cur.lastTs;
          if (!cur.loaded && !cur.loading && key !== activeK) {
            const accounting = batch.filter((item) => item.kind === "usage" || item.kind === "result");
            next[key] = {
              ...cur,
              items: mergeBySeq(cur.items, accounting).slice(-4),
              lastTs,
              unread: cur.unread + batch.length,
            };
            continue;
          }
          let items = mergeBySeq(cur.items, batch);
          let hasMore = cur.hasMore;
          let earliestSeq = cur.earliestSeq;
          // Preserve scrolled-up history; trimmed rows remain available via pagination.
          const reading = (key === "plan" || key === activeK) && transcriptPositions.get(key)?.pinned === false;
          if (!reading && items.length > MAX_KEEP) {
            items = items.slice(-MAX_KEEP);
            hasMore = true;
            earliestSeq = items[0].seq;
          }
          next[key] = {
            ...cur,
            items,
            lastTs,
            hasMore,
            earliestSeq,
            unread: key === activeK || key === "plan" ? 0 : cur.unread + batch.length,
          };
        }
        return next;
      });
    };

    const token = (reqTokenRef.current.mainboot ?? 0) + 1;
    reqTokenRef.current.mainboot = token;
    let bootKey = mainSessionKey(0);
    // Resolve the main-agent segments first, then load the CURRENT segment's history and
    // open the SSE from its snapshot cursor. The SSE tails all segments and routes each
    // frame by session_key (main:<seg>), so switching segments needs no new stream.
    api
      .mainSessions(taskId)
      .then((ms) => {
        if (!alive || reqTokenRef.current.mainboot !== token) throw new Error("superseded");
        const segs = ms.sessions.length ? ms.sessions : [{ seq: 0, created_at: "" }];
        setMainSegs(segs);
        setCurrentSeg(ms.current);
        bootKey = mainSessionKey(ms.current);
        if (bootKey !== mainSessionKey(0)) loadingKeysRef.current.delete(mainSessionKey(0));
        loadingKeysRef.current.add(bootKey);
        // A late bootstrap response must not undo a user selection.
        setActiveId(selected => selected === MAIN_ID ? mainSessionId(ms.current) : selected);
        patchStore(bootKey, (s) => ({ ...s, loading: true }));
        return api.activityHistory(taskId, bootKey, 0, PAGE);
      })
      .then((r) => {
        if (!alive || reqTokenRef.current.mainboot !== token) return;
        if (resumeCursor === null) {
          snapshotRef.current = r.snapshotCursor;
          lastStreamCursorRef.current = r.snapshotCursor;
        }
        patchStore(bootKey, (s) => {
          const items = mergeBySeq(r.items, s.items);
          return {
            ...s,
            items,
            loaded: true,
            loading: false,
            hasMore: r.hasMore,
            earliestSeq: items.length ? items[0].seq : 0,
            unread: 0,
          };
        });
        // Open the single task SSE from the snapshot cursor.
        let streamCursor=resumeCursor ?? r.snapshotCursor;
        esRef.current = openActivityStream(
          ()=>sseUrl(`/api/exploration/activity/stream?task=${encodeURIComponent(taskId)}&since=${streamCursor}`), es=>{
        es.addEventListener("planner_todos", event => {
          if (!alive) return;
          try {
            const { items } = JSON.parse((event as MessageEvent).data);
            if (Array.isArray(items)) setPlannerTodos(items);
          } catch { /* The next snapshot on reconnect repairs malformed frames. */ }
        });
        es.addEventListener("human_inputs",event=>{if(alive){try{humanInputs.receive(JSON.parse((event as MessageEvent).data).items,'snapshot');}catch{/* snapshot reconnect repairs */}}});
        es.addEventListener("open",()=>{if(alive)void humanInputs.refresh();});
        es.addEventListener("turn_summary",event=>{if(alive){try{notifyTurnSummaries(`task:${taskId}`,JSON.parse((event as MessageEvent).data));}catch{/* history repairs */}}});
        es.addEventListener("streams", event => {
          if(!alive)return;
          try {
            const items = JSON.parse((event as MessageEvent).data).items;
            // Durable rows precede their snapshot removal in the same SSE batch.
            // Commit both state updates together, bypassing the replay throttle.
            if (flushTimer !== undefined) clearTimeout(flushTimer);
            flushActivities();
            setStreaming(items);
          } catch {setSseLive(false);}
        });
        es.addEventListener("access_revoked",()=>{if(alive){setStore({});setStreaming([]);setPlannerTodos(null);esRef.current?.close();toast.error("任务已删除或授权已撤销");}});
        es.onmessage = (e) => {
          if (!alive) return;
          let a: Activity;
          try {
            a = JSON.parse(e.data) as Activity;
          } catch {
            return; // ignore malformed frame
          }
          if ((a.kind === "llm_switch" || a.kind === "llm_failover") && !llmToastSeqRef.current.has(a.seq)) {
            llmToastSeqRef.current.add(a.seq);
            const transition = a.metadata?.llm_transition;
            if (transition?.mode === "exhausted" || a.is_error) {
              toast.error(a.summary, { id: `task-${taskId}-llm-${a.seq}` });
            } else if (transition?.mode === "automatic") {
              toast.success(a.summary, { id: `task-${taskId}-llm-${a.seq}` });
            } else {
              toast.info(a.summary, { id: `task-${taskId}-llm-${a.seq}` });
            }
          }
          streamCursor=Math.max(streamCursor,a.seq);
          pending.push(a);
          // Replay can arrive in hundreds of frames. Merge once per session per
          // batch instead of repeatedly sorting its entire history for every frame.
          if (flushTimer === undefined) flushTimer = setTimeout(flushActivities, 50);
        };
        },value=>{if(alive)setSseLive(value);});
      })
      .catch((err) => {
        if (!alive || reqTokenRef.current.mainboot !== token) return;
        if ((err as Error).message === "superseded") return;
        patchStore(bootKey, (s) => ({ ...s, loading: false, error: (err as Error).message || "加载失败" }));
      })
      .finally(() => loadingKeysRef.current.delete(bootKey));

    return () => {
      alive = false;
      if (flushTimer !== undefined) clearTimeout(flushTimer);
      pending = [];
      esRef.current?.close();
      setStreaming([]);
      esRef.current = null;
    };
  }, [taskId, visible, patchStore, transcriptPositions]);

  React.useEffect(() => {
    if (!visible) return;
    let active = true;
    let inFlight = false;
    const controller = new AbortController();
    const load = () => {
      if (inFlight) return;
      inFlight = true;
      return api
        .taskIntentAssets(taskId, 0, 300, controller.signal)
        .then((assets) => {
          if (active) setIntentAssets(assets);
        })
        .catch(() => {
          // The next poll retries; Worker controls and transcripts remain available.
        })
        .finally(() => {
          inFlight = false;
        });
    };
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      active = false;
      controller.abort();
      clearInterval(timer);
    };
  }, [taskId, visible]);

  // ── worker (intent) session list — paged, poll first page lightly ───────────────
  React.useEffect(() => {
    if (!visible) return;
    let active = true;
    let inFlight = false;
    const load = () => {
      if (inFlight) return;
      inFlight = true;
      return api
        .intentsPage(taskId, 0, 300)
        .then((r) => {
          if (!active) return;
          r.items = r.items.filter((item) => !deletedWorkerIds.current.has(item.id));
          const freshIds = new Set(r.items.map((item) => item.id));
          const oldestFreshId = r.items.reduce((minimum, item) => Math.min(minimum, Number(item.id)), Infinity);
          const displaced = r.hasMore
            ? firstIntentsRef.current.filter((item) => !freshIds.has(item.id) && Number(item.id) < oldestFreshId)
            : [];
          if (displaced.length > 0) {
            setOlderIntents((previous) => {
              const byId = new Map(previous.map((item) => [item.id, item]));
              for (const item of displaced) byId.set(item.id, item);
              return [...byId.values()];
            });
          }
          firstIntentsRef.current = r.items;
          setIntents(r.items);
          setFirstIntentsHasMore(r.hasMore);
          setCompletedCount(r.completedCount);
        })
        .catch(() => {
          if (active) setCompletedCount(null);
          // Polling is best-effort; the next interval retries automatically.
        })
        .finally(() => {
          inFlight = false;
        });
    };
    void load();
    const t = setInterval(load, 5000);
    return () => {
      active = false;
      clearInterval(t);
    };
  }, [taskId, visible]);

  const loadOlderIntents = React.useCallback(() => {
    if (loadingOlderIntents) return;
    const all = [...intents, ...olderIntents];
    const minId = all.reduce((m, n) => Math.min(m, Number(n.id)), Infinity);
    if (!Number.isFinite(minId)) return;
    setLoadingOlderIntents(true);
    Promise.all([api.intentsPage(taskId, minId, 300), api.taskIntentAssets(taskId, minId, 300)])
      .then(([r, assets]) => {
        setOlderIntents((prev) => {
          const seen = new Set([...intents, ...prev].map((n) => n.id));
          return [...prev, ...r.items.filter((n) => !seen.has(n.id))];
        });
        setOlderIntentAssets((previous) => {
          const seen = new Set(previous.map((asset) => `${asset.intent_id}:${asset.asset_id}:${asset.source_task_id}`));
          return [
            ...previous,
            ...assets.filter((asset) => !seen.has(`${asset.intent_id}:${asset.asset_id}:${asset.source_task_id}`)),
          ];
        });
        setOlderIntentsHasMore(r.hasMore);
        setHasLoadedOlderIntentsPage(true);
      })
      .catch(() => {
        // A later manual retry can fetch this page again.
      })
      .finally(() => setLoadingOlderIntents(false));
  }, [taskId, intents, olderIntents, loadingOlderIntents]);

  React.useEffect(() => {
    if (!focused || !focusSession.startsWith("intent:")) return;
    let alive = true;
    const id = focusSession.slice(7);
    void api
      .intentsPage(taskId, Number(id) + 1, 1)
      .then((page) => {
        if (alive) setSourceIntent(page.items.find((n) => n.id === id) ?? null);
      })
      .catch(() => {
        /* The history endpoint reports an unavailable source. */
      });
    return () => {
      alive = false;
    };
  }, [taskId, focused, focusSession]);

  // Combined, de-duplicated worker list (newest first page + older loaded pages).
  const allIntents = React.useMemo(() => {
    const byId = new Map<string, TaskNode>();
    if (sourceIntent) byId.set(sourceIntent.id, sourceIntent);
    for (const n of olderIntents) byId.set(n.id, n);
    for (const n of intents) byId.set(n.id, n); // fresh poll wins over older snapshot
    return [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id));
  }, [intents, olderIntents, sourceIntent]);
  const intentAssetsByID = React.useMemo(() => {
    const grouped = new Map<string, IntentAsset[]>();
    for (const asset of [...intentAssets, ...olderIntentAssets]) {
      const key = String(asset.intent_id);
      const current = grouped.get(key);
      if (current) current.push(asset);
      else grouped.set(key, [asset]);
    }
    return grouped;
  }, [intentAssets, olderIntentAssets]);

  const workerSessions = React.useMemo(
    () => allIntents.filter((item) => !deletedWorkerIds.current.has(item.id)).map(item => intentToSession(item, pausePending)),
    [allIntents, pausePending],
  );
  const intentsHasMore = hasLoadedOlderIntentsPage ? olderIntentsHasMore : firstIntentsHasMore;

  // For each worker session (intent), derive the display title from the intent
  // payload summary. Also store the full TaskNode for the hover-JSON tooltip.
  const sessionMeta = React.useMemo(() => {
    const map = new Map<
      string,
      { title: string; json: unknown; stopTitle?: string; stopReason?: string; executionCancelled: boolean; executionCancelReason: string }
    >();
    for (const node of allIntents) {
      let title = `Intent ${node.id}`;
      let parsedPayload: unknown = node.payload;
      let executionCancelled = false;
      let stopTitle: string | undefined;
      let stopReason: string | undefined;
      let executionCancelReason = "";
      if (node.payload) {
        try {
          const p = JSON.parse(node.payload);
          parsedPayload = p;
          if (typeof p?.execution_stop?.reason === "string") stopReason = p.execution_stop.reason;
          const diagnostic = p?.execution_stop?.diagnostic;
          if (typeof diagnostic?.title === "string" && ["blocked", "paused", "stopped", "exhausted"].includes(node.state)) {
            stopTitle = diagnostic.title;
          }
          if (p?.summary) title = String(p.summary);
          if (p?.cancelled_by_user) {
            executionCancelled = true;
            executionCancelReason = String(p.cancel_reason ?? "");
          }
        } catch {
          title = node.payload.trim() || title;
        }
      }
      const json = { ...node, payload: parsedPayload };
      map.set(node.id, { title, json, stopTitle, stopReason, executionCancelled, executionCancelReason });
    }
    return map;
  }, [allIntents]);

  // Liveness from each session's last-seen activity time (kept fresh by the 1.5s tick).
  const recentLive = React.useCallback(
    (key: string) => {
      const ts = store[key]?.lastTs;
      if (!ts) return false;
      const t = Date.parse(ts);
      return t > 0 && Date.now() - t < STREAM_WINDOW_MS;
    },
    [store],
  );
  const currentMainKey = mainSessionKey(currentSeg);
  const plannerLive = recentLive("plan");

  // Which main segment is streaming RIGHT NOW. A main turn is serialized per task, so at
  // most one segment is live. Gate on the real running flag (sending / mainChatRunning)
  // rather than "recent activity", and drop it the moment the turn's terminal record
  // (kind='result', or an error) lands — otherwise the badge lingers for STREAM_WINDOW_MS
  // after the agent already finished. null = nothing running.
  const liveMainSeg = React.useMemo<number | null>(() => {
    if (!(sending || mainChatRunning)) return null;
    // the streaming segment is the one with the freshest activity (incl. the just-sent turn)
    let seg = currentSeg;
    let bestTs = -1;
    for (const m of mainSegs) {
      const raw = store[mainSessionKey(m.seq)]?.lastTs;
      const ts = raw ? Date.parse(raw) : -1;
      if (ts > bestTs) {
        bestTs = ts;
        seg = m.seq;
      }
    }
    const items = store[mainSessionKey(seg)]?.items ?? [];
    const last = lastMainActivity(items);
    if (last && (last.kind === "result" || (last.kind === "text" && last.is_error))) return null;
    return seg;
  }, [sending, mainChatRunning, mainSegs, store, currentSeg]);

  // Every main-agent segment is an independent, interactive session (like the top-level
  // chat conversations) — you can talk in any of them, newest-first.
  const selectableWorkers = workerSessions.filter(
    (worker) =>
      !worker.inherited && !worker.stopping &&
      worker.intent_id &&
      (["pending", "running", "paused"].includes(worker.status) || sessionMeta.get(worker.id)?.executionCancelled),
  );
  const selectedVisibleWorkers = selectableWorkers.filter((worker) => selectedWorkers.has(worker.intent_id!));
  const batchCancellable = selectedVisibleWorkers.filter((worker) =>
    ["pending", "running", "paused"].includes(worker.status),
  );
  const batchResumable = selectedVisibleWorkers.filter(
    (worker) => worker.status === "paused" && workerExecutionAllowed && !allIntents.some(n => n.id === worker.intent_id && (n.executor_active || n.resume_pending)),
  );
  const batchDeletable = selectedVisibleWorkers.filter(
    (worker) => worker.status === "pending" || sessionMeta.get(worker.id)?.executionCancelled,
  );
  const deletionBusy = React.useRef(false);
  const performWorkerDelete = async () => {
    if (controllingIntent || deletionBusy.current || !deleteWorkers.length) return;
    deletionBusy.current = true;
    setControllingIntent("delete");
    const removed = new Set<string>();
    const failures: string[] = [];
    try {
      for (const worker of deleteWorkers) {
        const id = worker.intent_id!;
        try {
          await api.deleteWorker(taskId, id);
          removed.add(id);
          deletedWorkerIds.current.add(id);
          setIntents((items) => items.filter((item) => item.id !== id));
          setOlderIntents((items) => items.filter((item) => item.id !== id));
          firstIntentsRef.current = firstIntentsRef.current.filter((item) => item.id !== id);
          setStore((previous) => {
            const next = { ...previous };
            delete next[keyForSession(worker)];
            return next;
          });
          setActiveId((current) => (current === worker.id ? MAIN_ID : current));
        } catch (e) {
          failures.push(`#${id}：${(e as Error).message}`);
        }
      }
      setSelectedWorkers((previous) => new Set([...previous].filter((id) => !removed.has(id))));
      if (removed.size) toast.success(`已删除 ${removed.size} 个 Worker，已有产出保留`);
      if (failures.length) toast.error("部分 Worker 未删除，已保留选择", { description: failures.join("；") });
      const fresh = await api.intentsPage(taskId, 0, 300);
      setIntents(fresh.items.filter((item) => !deletedWorkerIds.current.has(item.id)));
      setCompletedCount(fresh.completedCount);
    } catch (e) {
      toast.error(`刷新失败：${(e as Error).message}`);
    } finally {
      setControllingIntent(null);
      setDeleteWorkers([]);
      deletionBusy.current = false;
    }
  };
  const allWorkersSelected = selectableWorkers.length > 0 && selectedVisibleWorkers.length === selectableWorkers.length;
  const toggleWorkerSelection = (id: string, checked: boolean) => {
    setSelectedWorkers((previous) => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const mainSessions = React.useMemo<Session[]>(
    () =>
      mainSegs.map((m) => ({
        id: mainSessionId(m.seq),
        role: "mainagent",
        title: mainSessionTitle(m.seq),
        status: "running",
        live: m.seq === liveMainSeg,
        last_activity: m.created_at,
        seg: m.seq,
      })),
    [mainSegs, liveMainSeg],
  );

  const sessions = React.useMemo(() => {
    const items = [...mainSessions, { ...PLANNER_SESSION, live: plannerLive }, ...workerSessions, SYSTEM_SESSION];
    return items;
  }, [mainSessions, workerSessions, plannerLive]);

  const grouped = {
    mainagent: sessions.filter((s) => s.role === "mainagent"),
    planner: sessions.filter((s) => s.role === "planner"),
    worker: sessions.filter((s) => s.role === "worker"),
    system: sessions.filter((s) => s.role === "system"),
  };

  const focusedSession: Session | undefined = focused
    ? sessions.find((s) => keyForSession(s) === focusSession) ||
      (focusSession === "plan" ? PLANNER_SESSION : focusSession.startsWith("main:")
          ? {
              ...MAIN_SESSION,
              id: mainSessionId(Number(focusSession.split(":")[1])),
              seg: Number(focusSession.split(":")[1]),
              title: mainSessionTitle(Number(focusSession.split(":")[1])),
            }
          : {
              id: focusSession.split(":")[1],
              role: "worker",
              intent_id: focusSession.split(":")[1],
              title: `Worker · 意图 #${focusSession.split(":")[1]}`,
              status: "done",
              live: false,
              last_activity: "",
            })
    : undefined;
  const active =
    focusedSession ??
    sessions.find((s) => s.id === activeId) ??
    (sourceSession?.id === activeId ? sourceSession : MAIN_SESSION);
  const isMain = active.role === "mainagent";
  const isPlanner = active.role === "planner";
  const isSystem = active.role === "system";
  const activeKey = isSystem ? auditKey(auditFilter) : keyForSession(active);
  const activeState = store[activeKey];
  // A main turn is serialized per task (chat lock), so "busy" is task-wide: while any
  // main segment is mid-turn the active composer is disabled. Clear it the moment the
  // active session's terminal record (kind='result', or an error) lands, so the input
  // re-enables immediately instead of waiting for the next chat-status poll.
  const mainBusy = sending || (mainChatRunning ?? recentLive(currentMainKey));
  const mainSeg = isMain ? active.seg ?? currentSeg : currentSeg;
  const mainKey = mainSessionKey(mainSeg);
  const mainState = store[mainKey];
  const visibleKey = relatedSession ? currentMainKey : activeKey;
  // The task stream remains mounted. Open only the selected history and clear
  // unread counts for the currently visible detail.
  // biome-ignore lint/correctness/useExhaustiveDependencies: cache updates must not reactivate a session.
  React.useEffect(() => {
    activeKeyRef.current = visibleKey;
    if (!visible) return;
    const state = store[visibleKey];
    if (!state || (!state.loaded && !state.loading)) loadSession(visibleKey);
    else if (state.unread) patchStore(visibleKey, (s) => ({ ...s, unread: 0 }));
  }, [visibleKey, currentSeg, visible]);

  // Main agent is the human↔orchestrator CONSOLE: only the conversation (user msgs +
  // the main agent's own replies/steps). Planner session shows planner steps; a
  // worker session shows only its intent's activity, led by the intent objective.
  const activity = React.useMemo(() => {
    const items = activeState?.items ?? [];
    // Optimistic user rows reconcile with durable records by request/turn ID.
    if (isMain) return items;
    if (isPlanner || isSystem) return items;
    // Worker session: the intent leads the transcript as a right-aligned "user"-style
    // message (the task handed to this worker), followed by its execution steps.
    const intentTitle = sessionMeta.get(active.id)?.title ?? active.title;
    const intentMsg: Activity = {
      seq: -1, // sorts/leads before any real step (real seq ≥ 0)
      worker: items[0]?.worker ?? active.id, // reuse the lane so no worker chips appear
      ts: active.last_activity || "",
      kind: "intent", // LLM-generated objective — rendered as a distinct (non-human) bubble
      summary: intentTitle,
      source_task_id: active.source_task_id,
      inherited: active.inherited,
    };
    return [intentMsg, ...items];
  }, [
    isMain,
    isPlanner,
    isSystem,
    activeState,
    active.id,
    active.title,
    active.last_activity,
    active.source_task_id,
    active.inherited,
    sessionMeta,
  ]);

  // Ledger snapshots already include completed requests from a live execution.
  // Never add the cumulative native usage frame on top of a server snapshot.
  const tokenForSession = React.useCallback((key:string):TokenTotal=>sessionTokens[key]??{
    input_tokens:0,output_tokens:0,cache_read_tokens:0,cache_write_tokens:0,usage_complete:false,
  },[sessionTokens]);

  const activeTokens = tokenForSession(activeKey);

  const workerExiting = active.stopping === true;
  // Cache the loaded record span, but keep elapsed time moving until actual exit.
  const runSpan = React.useMemo(() => {
    let min = Infinity,
      max = 0;
    for (const a of activity) {
      const t = Date.parse(a.ts);
      if (!Number.isFinite(t)) continue;
      if (t < min) min = t;
      if (t > max) max = t;
    }
    if (!Number.isFinite(min) || max === 0) return null;
    return { min, max };
  }, [activity]);
  const runDuration = runSpan ? Math.max(0, (active.live || workerExiting ? tick : runSpan.max) - runSpan.min) : null;

  function stop() {
    if (stopping) return;
    setStopping(true);
    void api.stopChat(taskId).then(result=>{if(result.status!=="waiting_for_executor")setStopping(false);}).catch(()=>{setStopping(false);toast.error("停止请求失败，请重试");});
  }

  React.useEffect(()=>{if(mainChatRunning===false&&!sending)setStopping(false);},[mainChatRunning,sending]);

  function send() {
    const text = input.trim();
    const atts = attachments;
    if(mainBusy){
      if(!text||atts.length||steering||Array.from(text).length>4000)return;
      setSteering(true);
      void api.steerMainChat(taskId,currentSeg,text).then(({status})=>{
        setInput("");
        toast.success(status==='handled'?"纠偏已处理":"已提交纠偏，正在应用到当前回复");
      }).catch(e=>toast.error(`纠偏失败：${(e as Error).message}`)).finally(()=>setSteering(false));
      return;
    }
    if ((!text && atts.length === 0) || !mainLoaded || sending) return;
    // LAN HTTP origins can use getRandomValues even when randomUUID is unavailable.
    const requestID = crypto.randomUUID?.() ?? Array.from(
      crypto.getRandomValues(new Uint8Array(16)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const sentKey=currentMainKey;
    if (focused || invalidFocus) clearFocus();
    setRelatedSession(null);
    setActiveId(mainSessionId(currentSeg));
    patchStore(sentKey,s=>({...s,items:mergeBySeq(s.items,[{seq:-Date.now(),worker:"mainagent",main_seg:currentSeg,kind:"user",summary:text,detail:text,ts:new Date().toISOString(),turn_id:requestID,metadata:{turn_id:requestID,attachments:atts}}])}));
    setInput("");
    setAttachments([]);
    setSending(true);
    chatStatusRequestRef.current++;
    api
      .chat(text, taskId, atts.length > 0 ? atts : undefined, currentSeg,requestID)
      .then(({ mode }) => {
        chatStatusRequestRef.current++;
        setMainChatRunning(mode === "llm");
      })
      .catch(async (e) => {
        try {
          const history=await api.activityHistory(taskId,sentKey,0,PAGE);
          patchStore(sentKey,s=>({...s,items:mergeBySeq(s.items,history.items)}));
          if(history.items.some(a=>(a.turn_id??a.metadata?.turn_id)===requestID)) {toast.info("消息已接收，正在同步执行状态");return;}
          patchStore(sentKey,s=>({...s,items:s.items.filter(a=>a.turn_id!==requestID)}));
          setInput(current=>current?`${text}\n${current}`:text);setAttachments(atts);
          toast.error(`发送失败：${(e as Error).message}`);
        } catch {toast.error("发送状态待确认，恢复连接后核对记录，请勿重复发送");}
      })
      .finally(() => setSending(false));
  }

  const workerResuming=allIntents.some(n=>n.id===active.intent_id&&n.resume_pending===true);
  const mainLoaded = !!store[currentMainKey]?.loaded;
  // 发送键位由系统设置决定（localStorage），默认 Enter 发送。
  const sendMode = useChatSendMode();
  // What the transcript pane should show for the active session.
  const showLoader = !activeState || (activeState.loading && !activeState.loaded);
  const activeAssets =
    active.role === "worker" && active.intent_id ? intentAssetsByID.get(active.intent_id) : undefined;

  React.useEffect(()=>{onPlannerStateChange?.({taskId,todos:plannerTodos,connected:sseLive});},[taskId,plannerTodos,sseLive,onPlannerStateChange]);
  const composer=(
    <ConversationComposer
      attachments={<>
                {attachments.length > 0 && (
                  <div className="mb-2 flex flex-wrap gap-1.5">
                    {attachments.map((a) => (
                      <div
                        key={a.path}
                        className="flex items-center gap-1.5 rounded-md border bg-muted/50 px-2 py-1 text-xs"
                        title={a.path}
                      >
                        <PaperclipIcon className="size-3 shrink-0 text-primary" />
                        <span className="max-w-[160px] truncate">{a.name}</span>
                        <span className="text-muted-foreground">{fmtBytes(a.size)}</span>
                        <Button variant="ghost"
                          type="button"
                          size="icon-xs"
                          className="ml-0.5"
                          aria-label={`移除附件 ${a.name}`}
                          onClick={() => setAttachments((p) => p.filter((x) => x.path !== a.path))}
                          title="移除"
                        >
                          <XIcon className="size-3" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => void pickFiles(e.target.files)}
                />
      </>}
      editor={
                  <MentionTextarea
                    taskId={taskId}
                    inputGroup
                    rows={1}
                    aria-label="给主 Agent 当前会话发消息"
                    placeholder={
                      mainBusy ? "补充纠偏，直接调整当前回复…" : "给主 Agent 当前会话发消息，@ 引用漏洞、资产等…"
                    }
                    value={input}
                    disabled={steering}
                    onValueChange={setInput}
                    onKeyDown={(e) => {
                      if (!shouldSubmitOnKey(e, sendMode)) return;
                      e.preventDefault();
                      send();
                    }}
                    className="max-h-36 min-h-9 overflow-y-auto"
                  />
      }
      leading={<>


                    <InputGroupButton
                      size="icon-xs"
                      variant="ghost"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={mainBusy || uploading}
                      title="上传文件"
                      aria-label="上传文件"
                    >
                      {uploading ? <Loader2Icon className="animate-spin" /> : <PaperclipIcon />}
                    </InputGroupButton>
      </>}
      actions={<>
                    {mainBusy && (
                      <InputGroupButton
                        className="ml-auto"
                        size="icon-sm"
                        variant="destructive"
                        onClick={stop}
                        disabled={stopping}
                        title="停止当前执行"
                        aria-label="停止当前执行"
                      >
                        {stopping ? <Loader2Icon className="animate-spin" /> : <SquareIcon />}
                      </InputGroupButton>
                    )}
                      <InputGroupButton
                        className="composer-send"
                        size="sm"
                        variant="secondary"
                        onClick={send}
                        disabled={mainBusy?steering||!input.trim()||attachments.length>0||Array.from(input.trim()).length>4000:(!input.trim()&&attachments.length===0)||!mainLoaded||sending}
                        title={mainBusy?"纠偏当前回复":"发送消息"}
                        aria-label={mainBusy?"纠偏当前回复":"发送消息"}
                      >
                        {steering||!mainBusy&&sending ? <Loader2Icon className="animate-spin" /> : <ArrowRightIcon />}{mainBusy?"纠偏":"发送"}
                      </InputGroupButton>
      </>}
      footer={<TaskSessionFooter key={`${taskId}:${mainKey}`} taskId={taskId} session={mainKey}
        running={mainSeg===currentSeg && !!mainBusy} readOnly={mainSeg!==currentSeg} />}
    />
  );
  const agentList=(

        <div className="flex h-full min-h-0 flex-col overflow-hidden bg-card">
          <div className="border-b px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">会话列表</span>
              {completedCount !== null && (
                <span className="text-xs text-muted-foreground">{completedCount.toLocaleString()} 个 Worker 已完成</span>
              )}
              <span
                className={cn(
                  "inline-flex items-center gap-1 text-[10px]",
                  sseLive ? "text-emerald-500" : "text-amber-500",
                )}
                title={sseLive ? "实时连接正常" : "实时连接中断，正在自动重连（历史仍可见）"}
              >
                {sseLive ? (
                  <>
                    <span className="size-1 animate-pulse rounded-full bg-emerald-500" />
                    实时
                  </>
                ) : (
                  <>
                    <WifiOffIcon className="size-3" />
                    重连中
                  </>
                )}
              </span>
            </div>
            {taskTokens && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <div tabIndex={0} className="mt-2 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
                    <span>任务总计</span>
                    <span>·</span>
                    <TokenSummary usage={taskTokens} />
                  </div>
                </TooltipTrigger>
                <TooltipContent>
                  {tokenUsageDetails(taskTokens)}
                </TooltipContent>
              </Tooltip>
            )}
          </div>
          <ScrollArea
            id="session-list-panel"
            type="auto"
            className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block!"
          >
            <div className="flex w-full flex-col gap-3 p-2">
              {(["mainagent", "planner", "system", "worker"] as const).map((role) => {
                const items = grouped[role];
                if (!items.length) return null;
                const Meta = roleMeta[role];
                return (
                  <div key={role} className="flex flex-col gap-0.5">
                    <div className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground">
                      <Meta.icon className="size-3.5" />
                      {Meta.label}
                      {role === "mainagent" && (
                        <Button variant="ghost"
                          type="button"
                          onClick={() => setConfirmNewMain(true)}
                          disabled={creatingMain}
                          title="新建主 Agent 会话（清空上下文，任务状态保留）"
                          aria-label="新建主 Agent 会话"
                          size="xs"
                          className="ml-auto"
                        >
                          {creatingMain ? (
                            <Loader2Icon className="size-3.5 animate-spin" />
                          ) : (
                            <PlusIcon className="size-3.5" />
                          )}
                          新建
                        </Button>
                      )}
                      {role === "worker" && (
                        <div className="ml-auto flex shrink-0 items-center gap-1">
                          {visible && processOpen && <WorkerQueue key={taskId} taskId={taskId} disabled={controllingIntent !== null} />}
                          {selectableWorkers.length > 0 && !workerSelectionMode && (
                            <Button
                              size="icon-sm"
                              variant="ghost"
                              title="多选 Worker"
                              aria-label="多选 Worker"
                              disabled={controllingIntent !== null}
                              onClick={() => setWorkerSelectionMode(true)}
                            >
                              <ListChecksIcon />
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                    {role === "worker" && workerSelectionMode && (
                      <div className="flex flex-wrap items-center gap-2 border-b px-2 py-2">
                        <label htmlFor="worker-select-all" className="flex items-center gap-1 text-xs">
                          <Checkbox
                            id="worker-select-all"
                            aria-label="全选当前已加载的可操作 Worker"
                            checked={
                              allWorkersSelected ? true : selectedVisibleWorkers.length ? "indeterminate" : false
                            }
                            disabled={controllingIntent !== null}
                            onCheckedChange={(checked) =>
                              setSelectedWorkers(
                                checked === true
                                  ? new Set(selectableWorkers.map((worker) => worker.intent_id!))
                                  : new Set(),
                              )
                            }
                          />
                          全选已加载
                        </label>
                        <span className="text-xs text-muted-foreground">已选 {selectedVisibleWorkers.length}</span>
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={controllingIntent !== null || !batchDeletable.length}
                          onClick={() =>
                            setDeleteWorkers(
                              batchDeletable.map((worker) => ({
                                ...worker,
                                title: sessionMeta.get(worker.id)?.title ?? worker.title,
                              })),
                            )
                          }
                        >
                          <Trash2Icon data-icon="inline-start" />
                          删除 ({batchDeletable.length})
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={controllingIntent !== null}
                          onClick={() => {
                            setWorkerSelectionMode(false);
                            setSelectedWorkers(new Set());
                          }}
                        >
                          完成
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={controllingIntent !== null || !batchCancellable.length}
                          onClick={() => {
                            setCancelReason("");
                            setBatchCancelIds(batchCancellable.map((worker) => worker.intent_id!));
                          }}
                        >
                          <CircleSlashIcon data-icon="inline-start" />
                          取消执行 ({batchCancellable.length})
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="outline"
                          title={`批量开启执行（${batchResumable.length} 个 Worker）`}
                          aria-label={`批量开启执行（${batchResumable.length} 个 Worker）`}
                          disabled={controllingIntent !== null || !batchResumable.length}
                          onClick={() =>
                            void controlWorkerBatch(
                              batchResumable.map((worker) => worker.intent_id!),
                              "resume",
                            )
                          }
                        >
                          <PlayIcon />
                        </Button>
                      </div>
                    )}
                    {items.map((s) => {
                      const meta = s.role === "worker" ? sessionMeta.get(s.id) : undefined;
                      return (
                        <SessionItem
                          key={s.id}
                          s={s}
                          active={!relatedSession && s.id === active.id}
                          displayTitle={meta?.title ?? s.title}
                          stopTitle={meta?.stopTitle}
                          stopReason={meta?.stopReason}
                          unread={store[keyForSession(s)]?.unread}
                          onClick={() => {
                            if (focused || invalidFocus) clearFocus();
                            setRelatedSession(null);
                            setActiveId(s.id);
                            if (!window.matchMedia("(min-width:1280px)").matches) onProcessOpenChange(false);
                          }}
                          controlling={controllingIntent !== null}
                          selected={selectedWorkers.has(s.intent_id ?? "")}
                          onSelect={
                            workerSelectionMode &&
                            s.role === "worker" &&
                            !s.inherited && !s.stopping &&
                            s.intent_id &&
                            (["pending", "running", "paused"].includes(s.status) || meta?.executionCancelled)
                              ? (checked) => toggleWorkerSelection(s.intent_id!, checked)
                              : undefined
                          }
                          executionCancelled={meta?.executionCancelled}
                          onDelete={
                            !s.inherited && !s.stopping && s.intent_id && (s.status === "pending" || meta?.executionCancelled)
                              ? () => setDeleteWorkers([{ ...s, title: meta?.title ?? s.title }])
                              : undefined
                          }
                          onResume={() => void controlWorker(s, "resume")}
                          onCancel={() => {
                            setCancelIntent(s);
                          }}
                        />
                      );
                    })}
                    {role === "worker" && intentsHasMore && (
                      <Button variant="ghost"
                        type="button"
                        onClick={loadOlderIntents}
                        disabled={loadingOlderIntents}
                        size="xs"
                        className="mt-0.5"
                      >
                        {loadingOlderIntents ? (
                          <Loader2Icon className="size-3.5 animate-spin" />
                        ) : (
                          <RotateCwIcon className="size-3.5" />
                        )}
                        加载更早的 Worker
                      </Button>
                    )}
                  </div>
                );
              })}
              <RelatedSessions taskId={taskId} visible={visible && processOpen} onSelect={(row) => {
                if (focused || invalidFocus) clearFocus();
                setRelatedSession(row);
                if (!window.matchMedia("(min-width:1280px)").matches) onProcessOpenChange(false);
              }} />
              {mainLoaded && !workerSessions.length && (
                <div className="px-2 py-1 text-xs text-muted-foreground">暂无运行中的 Worker 会话。</div>
              )}
            </div>
          </ScrollArea>
        </div>


  );
  const activityWithStreams = (key:string, items:Activity[]) =>
    withLiveStreams(items,streaming.filter(s=>sessionKeyOf({...s,seq:-1,kind:s.channel,summary:s.text})===key));
  const workerControl = (active.role === "worker" &&
              !active.inherited && !focused && !invalidFocus &&
              (active.status === "running" || active.status === "paused") && (
              <div className="ml-auto flex items-center gap-3">
                <span className="text-sm text-muted-foreground" role="status">
                  {workerExiting || pausingIntent === active.intent_id ? "正在暂停 Worker…" : controllingIntent === active.intent_id || workerResuming ? "正在恢复 Worker…" : active.status === "paused" ? "Worker 已暂停" : "Worker 正在执行"}
                </span>
                <Button size="sm" variant="outline"
                  disabled={controllingIntent !== null || workerExiting || workerResuming || (active.status === "paused" && !workerExecutionAllowed)}
                  onClick={() => void controlWorker(active, active.status === "running" ? "pause" : "resume")}
                  aria-label={active.status === "running" ? "暂停当前 Worker" : "恢复当前 Worker"}>
                  {controllingIntent === active.intent_id || workerExiting || workerResuming ? <Spinner data-icon="inline-start" /> : active.status === "running" ? <SquareIcon data-icon="inline-start" /> : <PlayIcon data-icon="inline-start" />}
                  {workerExiting || pausingIntent === active.intent_id ? "正在暂停" : workerResuming ? "正在恢复" : active.status === "running" ? "暂停" : "恢复"}
                </Button>
              </div>
            ));
  const processDetail=(
    <ConversationPane label={active.title} header={<>
      {!isMain && <Button variant="ghost" size="sm" onClick={()=>{setActiveId(mainSessionId(currentSeg));setRelatedSession(null);if(focused||invalidFocus)clearFocus();}}>主对话</Button>}
              {(() => {
                const isWorker = active.role === "worker";
                const meta = isWorker ? sessionMeta.get(active.id) : undefined;
                // Worker: the intent moved into the transcript as a message, so the
                // header shows a stable generic label (intent JSON stays on hover).
                const title = isWorker ? "Worker 执行会话" : active.title;
                const titleEl = <span className="min-w-0 truncate text-sm font-medium">{title}</span>;
                return meta?.json ? (
                  <Tooltip>
                    <TooltipTrigger asChild>{titleEl}</TooltipTrigger>
                    <TooltipContent side="bottom" align="start" className="max-h-80 max-w-sm overflow-auto p-0">
                      <pre className="p-2 text-[10px] leading-relaxed">{JSON.stringify(meta.json, null, 2)}</pre>
                    </TooltipContent>
                  </Tooltip>
                ) : (
                  titleEl
                );
              })()}
              {activeAssets && activeAssets.length > 0 && <WorkerAssetBadge assets={activeAssets} />}
              {active.inherited && active.source_task_id && (
                <Badge variant="outline">来源任务 #{active.source_task_id} · 只读历史</Badge>
              )}
              {active.live && !workerExiting && (
                <span className="inline-flex items-center gap-1 rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                  <span className="size-1 animate-pulse rounded-full bg-blue-500" />
                  实时
                </span>
              )}
              {activeState?.hasMore && (
                <span className="text-[10px] text-muted-foreground" title="向上滚动加载更早历史">
                  ↑ 更早历史
                </span>
              )}
              <div className="ml-auto flex min-w-0 max-w-full items-center justify-end gap-x-3 gap-y-1 text-xs text-muted-foreground max-sm:w-full max-sm:flex-wrap">
                {!isSystem && sessionTokens[activeKey] && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <TokenSummary usage={activeTokens} tabIndex={0} />
                    </TooltipTrigger>
                    <TooltipContent>{tokenUsageDetails(activeTokens)}</TooltipContent>
                  </Tooltip>
                )}
                {!isSystem && runDuration != null && (
                  <span className="inline-flex items-center gap-1" title="运行时长（首步 → 末步）">
                    <ClockIcon className="size-3" />
                    {fmtDuration(runDuration)}
                  </span>
                )}
                {isMain && <span>{active.seg === currentSeg ? "当前会话" : "历史会话 · 只读"}</span>}
              </div>
      {!isSystem && !isMain && <MessageSearch current={{task: active.source_task_id || taskId, session: activeKey}} />}
      {workerControl}
    </>}>
      <SessionToolCalls key={`${taskId}:${activeKey}:${focused?focusSeq:''}`} target={{taskId,session:activeKey}}
        revision={toolCallRevision(activity,active.live)} enabled={!isSystem&&!isMain}>
            {(() => {
              const dm = active.role === "worker" ? sessionMeta.get(active.id) : undefined;
              if (!dm?.executionCancelled) return null;
              return (
                <div className="flex items-start gap-2 border-b bg-muted/30 px-4 py-2.5 text-xs">
                  <CircleSlashIcon className="mt-0.5 size-3.5 shrink-0 text-violet-400 dark:text-violet-300" />
                  <div className="min-w-0">
                    <span className="font-medium">{workerExiting ? "已请求停止，等待执行器退出" : "Worker 已取消执行"}</span>
                    <span className="text-muted-foreground">
                      （意图与产出保留）
                    </span>
                    {dm.executionCancelReason && (
                      <p className="mt-1 break-words text-foreground">
                        <span className="text-muted-foreground">取消原因：</span>
                        {dm.executionCancelReason}
                      </p>
                    )}
                  </div>
                </div>
              );
            })()}
            {/* Force Radix's internal viewport wrapper (display:table, sizes to content)
            to block so wide/unbreakable steps (long commands, code, URLs) can't blow
            out the width and defeat the truncation below — the transcript wraps to
            the panel instead of overflowing horizontally. */}
              {invalidFocus ? (
                <Alert variant="destructive">
                  <AlertDescription>来源定位参数无效，请返回资产页重新打开来源。</AlertDescription>
                  <Button variant="outline" onClick={clearFocus}>
                    返回会话
                  </Button>
                </Alert>
              ) : focused ? (
                <SourceTranscript
                  key={`${taskId}:${focusSession}:${focusSeq}`}
                  taskId={taskId}
                  session={focusSession}
                  anchor={focusSeq}
                  searchQuery={params.get("message_query") || ""}
                  searchMode={params.has("message_query")}
                  searchPosition={params.has("message_query") ? messageSearchPosition(params, focusSeq) : undefined}
                  intro={activity.find((step) => step.seq === -1 && step.kind === "intent")}
                  onLatest={() => {
                    setSourceSession(active);
                    setActiveId(active.id);
                    clearFocus();
                    loadSession(activeKey);
                  }}
                />
              ) : isSystem ? (
                <SystemAuditTimeline key={activeKey} taskId={taskId} sessionKey={activeKey} positions={transcriptPositions}
                  filter={auditFilter} onFilter={setAuditFilter} items={activity} live={sseLive}
                  loading={showLoader} loadingMore={activeState?.loadingMore} error={activeState?.error}
                  hasMore={activeState?.hasMore} onEarlier={node=>loadEarlier(activeKey,()=>node)}
                  onRetry={()=>loadSession(activeKey)} />
              ) : (
                <SessionTranscript key={activeKey} sessionKey={activeKey} positions={transcriptPositions}
                  taskId={taskId} items={activityWithStreams(activeKey,activity)} live={active.live}
                  chat={!isSystem} stopping={isMain && active.seg === currentSeg && stopping}
                  loading={showLoader} loadingMore={activeState?.loadingMore} error={activeState?.error}
                  hasMore={activeState?.hasMore} onEarlier={node=>loadEarlier(activeKey,()=>node)}
                  onRetry={()=>loadSession(activeKey)} />
              )}
            {active.role === "worker" && active.intent_id && !active.inherited && !focused && !invalidFocus && (
              <WorkerComposer key={`${taskId}:${active.intent_id}`} taskId={taskId} intentId={active.intent_id}
                disabledReason={!workerExecutionAllowed ? "任务未运行，暂不能发送。" : workerExiting || workerResuming || controllingIntent === active.intent_id ? "Worker 状态变更中，请稍后发送。" : active.status === "paused" ? "Worker 已暂停，请先恢复后发送。" : active.status !== "running" ? "Worker 已结束或尚未开始，当前会话只读。" : undefined}
                onSent={()=>loadSession(activeKey)}
                footer={()=><TaskSessionFooter key={`${taskId}:${activeKey}`} taskId={taskId} session={activeKey} running={active.live} />} />
            )}
            {isPlanner && !focused && !invalidFocus && <ConversationComposer
              editor={<InputGroupTextarea disabled aria-label="Planner 对话" placeholder="Planner 按任务目标自动规划，调整要求请与主 Agent 对话。" rows={2} />}
              footer={<TaskSessionFooter key={`${taskId}:${activeKey}`} taskId={taskId} session="plan" running={active.live} readOnly={active.inherited} />}
            />}

      </SessionToolCalls>
</ConversationPane>

  );
  const detail = !visible ? undefined : relatedSession && !focused
    ? <RelatedSessionDetail key={relatedSession.id} row={relatedSession} />
    : !isMain ? processDetail : undefined;
  return <HumanInputsContext.Provider value={humanInputs}><TooltipProvider delayDuration={300}>
    <div className="flex h-full min-h-0 flex-col">
      <HumanInputInbox onLocate={r=>{setRelatedSession(null);setActiveId(r.role==='worker'?r.intent_id!:r.role==='planner'?PLANNER_ID:mainSessionId(r.main_seg));onProcessOpenChange(false);
            if(r.activity_id){const next=new URLSearchParams(params);next.set('session',humanInputSession(r));next.set('activity',String(r.activity_id));route.replace(`/function/tasks/detail?${next}`,{scroll:false});}else if(focused||invalidFocus)clearFocus();}}/>
      <div className="min-h-0 flex-1">
    <SessionWorkspace open={processOpen} onOpenChange={onProcessOpenChange}
      list={agentList} primaryDetail={detail}
      sessionKey={relatedSession ? `related:${relatedSession.id}` : activeKey}
      primaryDetailLabel={relatedSession ? "执行会话" : isPlanner ? "Planner 会话" : isSystem ? "系统事件时间线" : "Worker 会话"}
      main={
        <ConversationPane label="主 Agent 对话" header={<><span className="min-w-0 flex-1">{mainSeg === currentSeg ? "主 Agent · 当前会话" : `主 Agent · 历史会话 ${mainSeg + 1}`}</span><MessageSearch current={{task: taskId, session: mainKey}} /></>}>
          <SessionToolCalls key={`${taskId}:${mainKey}:${isMain&&focused?focusSeq:''}`} target={{taskId,session:mainKey}}
            revision={toolCallRevision(mainState?.items??[],mainSeg===currentSeg&&!!mainBusy)}>
          {isMain && (focused || invalidFocus) ? processDetail : (
            <SessionTranscript key={mainKey} sessionKey={mainKey} positions={transcriptPositions} taskId={taskId}
              items={activityWithStreams(mainKey,mainState?.items ?? [])} live={mainSeg === currentSeg && !!mainBusy}
              chat stopping={mainSeg === currentSeg && stopping}
              loading={!mainState?.loaded && !mainState?.error} loadingMore={mainState?.loadingMore}
              error={mainState?.error} hasMore={mainState?.hasMore}
              onEarlier={node=>loadEarlier(mainKey,()=>node)} onRetry={()=>loadSession(mainKey)} />
          )}
          {composer}
          </SessionToolCalls>
        </ConversationPane>
      }
      onBack={() => {
        if (focused || invalidFocus) clearFocus();
        setRelatedSession(null);
        setActiveId(mainSessionId(currentSeg));
      }} />
      </div>
    </div>
        <AlertDialog
          open={deleteWorkers.length > 0}
          onOpenChange={(open) => {
            if (!open && !deletionBusy.current) setDeleteWorkers([]);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除 {deleteWorkers.length} 个 Worker？</AlertDialogTitle>
              <AlertDialogDescription>
                Worker 和执行会话、旁路会话将永久删除，无法恢复。已有漏洞、资产、事实和 Token 计量保留。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <ul className="max-h-48 overflow-y-auto text-sm">
              {deleteWorkers.map((worker) => (
                <li key={worker.id} className="break-words">
                  #{worker.intent_id} · {worker.title}
                </li>
              ))}
            </ul>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={controllingIntent !== null}>返回</AlertDialogCancel>
              <Button
                variant="destructive"
                disabled={controllingIntent !== null}
                onClick={() => void performWorkerDelete()}
              >
                {controllingIntent ? "删除中…" : "永久删除"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <AlertDialog
          open={cancelIntent !== null || batchCancelIds.length > 0}
          onOpenChange={(open) => {
            if (!open) {
              setCancelIntent(null);
              setBatchCancelIds([]);
              setCancelReason("");
            }
          }}
        >
          <AlertDialogContent className="max-w-[min(32rem,calc(100vw-2rem))]">
            <AlertDialogHeader>
              <AlertDialogTitle>
                {batchCancelIds.length
                  ? `取消 ${batchCancelIds.length} 个 Worker 的执行？`
                  : `取消 Worker #${cancelIntent?.intent_id} 的执行？`}
              </AlertDialogTitle>
              <AlertDialogDescription className="break-words whitespace-normal">
                取消后，该 Worker 将停止执行或退出等待队列。Worker、会话和已有产出均保留。 Planner
                会收到通知；你可以随时点击“开启执行”，让该 Worker 重新等待运行。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <Field className="py-1">
              <FieldLabel htmlFor="cancel-reason">取消原因（可选）</FieldLabel>
              <Textarea
                id="cancel-reason"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="可补充原因，例如：方向判断错误 / 目标已失效 / 与其他意图重复…"
                rows={3}
                autoFocus
              />
            </Field>
            <AlertDialogFooter>
              <AlertDialogCancel>返回</AlertDialogCancel>
              <AlertDialogAction
                disabled={(!cancelIntent && !batchCancelIds.length) || controllingIntent !== null}
                onClick={() =>
                  batchCancelIds.length
                    ? void controlWorkerBatch(batchCancelIds, "cancel", cancelReason)
                    : cancelIntent && void controlWorker(cancelIntent, "cancel", cancelReason)
                }
              >
                {controllingIntent ? <Loader2Icon className="animate-spin" /> : <CircleSlashIcon />}
                取消执行
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog open={confirmNewMain} onOpenChange={(open) => !open && setConfirmNewMain(false)}>
          <AlertDialogContent className="max-w-[min(32rem,calc(100vw-2rem))]">
            <AlertDialogHeader>
              <AlertDialogTitle>开启新会话？</AlertDialogTitle>
              <AlertDialogDescription className="break-words whitespace-normal">
                当前会话会被归档（可随时切回），主 Agent 将以干净的上下文继续。任务的图谱、资产、目标不受影响。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={creatingMain}>取消</AlertDialogCancel>
              <AlertDialogAction disabled={creatingMain} onClick={() => void createMainSession()}>
                {creatingMain ? "开启中…" : "开启新会话"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

  </TooltipProvider></HumanInputsContext.Provider>;
}
