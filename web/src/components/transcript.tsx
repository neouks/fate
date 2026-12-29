"use client";
import { agentNameForRole, agentNames } from "@/lib/agent-names";

import { TOKEN_USAGE_NOTE } from "@/lib/token-usage";

import { hasRejectedToolArguments, toolCallState, toolFailureLabel } from "@/lib/terminal-diagnostic";
import * as React from "react";
import { ActivityBody, ActivityContentProvider } from "@/components/activity-body";
import { CircleXIcon, InfoIcon, CopyIcon, CheckIcon, Lightbulb, ChevronDown, ChevronRight, PaperclipIcon } from "lucide-react";
import { executionControl } from "@/lib/execution-control";
import { plannerRoundView, isPlannerBoundary } from "@/lib/planner-round";
import { PlannerRoundMarker } from "@/components/planner-round-marker";
import { PlannerReport } from "@/components/planner-report";
import { HumanInputCard, HumanInputsContext } from "@/components/human-input";
import { SteeringNotice } from "@/components/steering-notice";
import { isSteering } from "@/lib/steering";
import { useTurnSummaries } from "@/hooks/use-turn-summaries";
import { TurnModels } from "./turn-models";
import { TurnFileChanges } from "./turn-file-changes";
import { turnParts, durationLabel, type TurnSummary } from "@/lib/turn-summary";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverDescription,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Markdown } from "@/components/markdown";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { conversationTurns, isLifecycle, legacyReceiptStatus, streamKey, turnID } from "@/lib/conversation-turns";
import { Message, MessageContent, MessageFooter } from "@/components/ui/message";
import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from "@/components/ui/attachment";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { MessageScrollerItem, useMessageScroller } from "@/components/ui/message-scroller";
import type { Activity } from "@/lib/types";
import { compactNumber } from "@/lib/session-usage";

function WorkingIndicator({ label }: { label: string }) {
  return (
    <div className="conversation-phase" role="status">
      {label}
    </div>
  );
}

// useInView latches true when the ref'd element first comes within `rootMargin` of
// the enclosing scroll viewport. Blocks that always show their full body (user
// bubbles, answers) use it to defer fetching that body until they're about to be
// seen — so opening a long thread doesn't fire a detail request for every off-
// screen step. Observes the ScrollArea viewport (falls back to eager load when
// IntersectionObserver is unavailable, e.g. SSR).
function useInView(rootMargin = "400px"): [React.RefObject<HTMLDivElement | null>, boolean] {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = React.useState(false);
  React.useEffect(() => {
    if (inView) return; // latch: once seen, stop observing
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const root = el.closest(
      '[data-slot="scroll-area-viewport"], [data-slot="message-scroller-viewport"]',
    ) as HTMLElement | null;
    const ob = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setInView(true);
      },
      { root, rootMargin },
    );
    ob.observe(el);
    return () => ob.disconnect();
  }, [inView, rootMargin]);
  return [ref, inView];
}

// A tool group pairs a tool_use with its matching tool_result (by tool_use_id);
// a run of consecutive conversational steps (text/thinking/result) from the same
// agent is one "message".
type Group =
  | { type: "human_input"; key: number; step: Activity }
  | { type: "steering"; key: number; step: Activity }
  | { type: "user"; key: number; step: Activity }
  | { type: "answer"; key: number; step: Activity }
  | { type: "round"; key: number; step: Activity }
  | { type: "tool"; key: number; use?: Activity; result?: Activity }
  | { type: "block"; key: number; step: Activity };

function groupSteps(steps: Activity[]): Group[] {
  const out: Group[] = [];
  const byToolId = new Map<string, Extract<Group, { type: "tool" }>>();
  for (const s of steps) {
    const callKey = `${s.worker}:${s.intent_id ?? ""}:${s.main_seg ?? 0}:${s.tool_use_id}`;
    if (s.kind === "usage" || isLifecycle(s)) continue; // live token-usage marker — not a rendered step
    if (s.metadata?.human_input_id) {
      out.push({ type: "human_input", key: s.seq, step: s });
      continue;
    }
    if (isSteering(s)) {
      out.push({ type: "steering", key: s.seq, step: s });
      continue;
    }
    if (s.kind === "round") {
      out.push({ type: "round", key: s.seq, step: s }); // planner round boundary
      continue;
    }
    if (s.kind === "user" || s.kind === "intent") {
      out.push({ type: "user", key: s.seq, step: s });
      continue;
    }
    if (s.kind === "result" || s.kind === "text" || s.kind === "assistant") {
      out.push({ type: "answer", key: s.seq, step: s });
      continue;
    }
    if (s.kind === "tool_use") {
      const g: Extract<Group, { type: "tool" }> = { type: "tool", key: s.seq, use: s };
      if (s.tool_use_id) byToolId.set(callKey, g);
      out.push(g);
      continue;
    }
    if (s.kind === "tool_result") {
      // bind to its tool_use by id (NOT adjacency — tools can run in parallel)
      const g = s.tool_use_id ? byToolId.get(callKey) : undefined;
      if (g && !g.result) g.result = s;
      else out.push({ type: "tool", key: s.seq, result: s }); // orphan result
      continue;
    }
    out.push({ type: "block", key: s.seq, step: s });
  }
  return out;
}

function groupActivities(group: Group): Activity[] {
  if (group.type === "tool") return [group.use, group.result].filter((a): a is Activity => !!a);
  return "step" in group ? [group.step] : [];
}

function groupKey(group: Group): string {
  const step = groupActivities(group)[0];
  const stream = step && streamKey(step);
  // A persisted block replaces its live snapshot without losing disclosure state.
  return `${stream ?? (group.type === "tool" ? step?.tool_use_id : undefined) ?? group.key}`;
}

function compactDuration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

function ActivityClock({
  start,
  end,
  recorded,
  live,
  minimum = 0,
  precision = 0,
}: {
  start?: string;
  end?: string;
  recorded?: number;
  live?: boolean;
  minimum?: number;
  precision?: number;
}) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 300);
    return () => clearInterval(timer);
  }, [live]);
  const duration = recorded ?? (live ? now : Date.parse(end ?? "")) - Date.parse(start ?? "");
  return Number.isFinite(duration) && duration >= minimum ? (
    <span className="conversation-clock">
      {precision && duration < 60000 ? `${(duration / 1000).toFixed(precision)}s` : compactDuration(duration)}
    </span>
  ) : null;
}

function ActivityTime({ ts }: { ts: string }) {
  const date = new Date(ts);
  if (!ts || Number.isNaN(date.getTime())) return null;
  return (
    <time
      dateTime={date.toISOString()}
      title={date.toLocaleString("zh-CN")}
      className="conversation-time"
      suppressHydrationWarning
    >
      {date.toLocaleString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })}
    </time>
  );
}

// toolInputText renders a tool_use input for display. For Bash it pulls the shell
// command out of the raw input JSON ({"command":…,"description":…}) so the UI shows
// the command itself instead of JSON; other tools fall back to the raw text.
function toolInputText(tool: string, raw: string): string {
  if (tool.toLowerCase() !== "bash") return raw;
  // full input (expanded detail): parse and pull the command out.
  try {
    const o = JSON.parse(raw);
    if (o && typeof o.command === "string") return o.command;
  } catch {
    // Preserve malformed or truncated input verbatim, including when copied.
  }
  return raw;
}

function toolPreview(use: Activity | undefined, toolName: string) {
  const raw = use?.detail?.length ? use.detail : (use?.summary ?? "");
  if (!raw || raw === toolName) return "";
  if (raw.startsWith(`${toolName} `)) return raw.slice(toolName.length + 1);
  try {
    const args = JSON.parse(raw) as Record<string, unknown> | null;
    if (!args || typeof args !== "object") return raw;
    const ordered = [args.command, args.path, args.file_path, args.pattern, args.query, ...Object.values(args)];
    const value = ordered.find((arg) => ["string", "number", "boolean"].includes(typeof arg));
    return value == null ? "" : String(value);
  } catch {
    return raw;
  }
}

function ToolBlock({
  group,
  live,
  focused,
  onLocated,
  focusLabel = "来源调用",
}: {
  group: Extract<Group, { type: "tool" }>;
  live?: boolean;
  focused?: boolean;
  onLocated?: (el: HTMLElement, explicit?: boolean) => void;
  focusLabel?: string;
}) {
  const [open, setOpen] = React.useState(!!focused);
  const root = React.useRef<HTMLDivElement>(null);
  const { use, result } = group;
  const toolName = use?.tool ?? result?.tool ?? "工具";
  const isTerminal = toolName.toLowerCase() === "bash" || toolName.startsWith("shell_");
  const receiptState = toolCallState(use, result);
  let state = receiptState;
  if (live && use && !result && state === "unknown") state = "running";
  if (!live && state === "running") state = "unknown";
  const running = state === "running" && live;
  const status = {
    running: "执行中",
    unknown: "结果未记录",
    completed: "已完成",
    failed: toolFailureLabel(result, toolName) ?? "工具返回错误",
    stopped: "已停止",
  }[state];
  const preview = toolPreview(use, toolName);
  const invalidArguments = hasRejectedToolArguments(result, toolName);
  const parts = [
    ...(invalidArguments && result
      ? [{ step: result, label: "工具回报的原始参数", field: "arguments" as const }]
      : use
        ? [{ step: use, label: isTerminal ? "命令" : "调用参数", field: "detail" as const }]
        : []),
    ...(result
      ? [{ step: result, field: "detail" as const, label: state === "stopped" ? "输出（已停止）" : result.is_error ? status : "输出" }]
      : []),
  ];
  React.useEffect(() => {
    if (focused) setOpen(true);
  }, [focused]);
  const located = React.useCallback(() => {
    if (focused)
      requestAnimationFrame(() => {
        if (root.current) onLocated?.(root.current);
      });
  }, [focused, onLocated]);

  return (
    <Collapsible
      ref={root}
      open={open}
      onOpenChange={setOpen}
      data-source-call={focused}
      data-activity-id={use?.seq ?? result?.seq}
      data-tool-status={state}
      className="conversation-tool"
    >
      {focused && <Badge variant="outline">{focusLabel}</Badge>}
      <CollapsibleTrigger className="conversation-tool-trigger" aria-busy={running} title={`${toolName} · ${status}`}>
        <span className="conversation-tool-name">{toolName}</span>
        <span className="conversation-tool-preview">{preview}</span>
        {(state === "failed" || state === "stopped") && <span className="max-w-[55%] whitespace-normal">{status}</span>}
        <ActivityClock
          start={use?.ts}
          recorded={result?.metadata?.duration_ms}
          live={running}
          minimum={running ? 0 : 100}
          precision={1}
        />
        <ChevronDown aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent className="conversation-tool-output">
        {open &&
          parts.map(({ step, label, field }) => (
            <section key={`${step.seq}:${field}`} data-search-body data-search-activity={step.seq} aria-label={label}>
              <div className="conversation-tool-label">{label}</div>
              <ActivityBody
                step={step}
                field={field}
                onReady={located}
                copy
                copyText={(body, complete) =>
                  complete && step === use && focusLabel !== "搜索结果" ? toolInputText(toolName, body) : body
                }
                render={(body, complete) => (
                  <pre>
                    {complete && step === use && focusLabel !== "搜索结果" ? toolInputText(toolName, body) : body}
                  </pre>
                )}
              />
            </section>
          ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function ThinkingBlock({
  step,
  nextText,
  live,
  focused,
  onLocated,
}: {
  step: Activity;
  nextText?: Activity;
  live?: boolean;
  focused?: boolean;
  onLocated?: (el: HTMLElement, explicit?: boolean) => void;
}) {
  const [open, setOpen] = React.useState(!!focused);
  const root = React.useRef<HTMLDivElement>(null);
  const preview = (step.detail?.length ? step.detail : step.summary)
    .trimStart()
    .split(/\r?\n/, 1)[0]
    ?.slice(0, 240)
    .replace(/^(?:#{1,6}\s+|>\s*)/, "")
    .replace(/[*_`]+/g, "")
    .trim();
  const active = !!(live && step.streaming && !nextText);
  const until = nextText && Date.parse(nextText.ts) > Date.parse(step.ts) ? nextText.ts : undefined;
  React.useEffect(() => {
    if (focused) setOpen(true);
  }, [focused]);
  const located = React.useCallback(() => {
    if (focused)
      requestAnimationFrame(() => {
        if (root.current) onLocated?.(root.current);
      });
  }, [focused, onLocated]);

  return (
    <Collapsible
      ref={root}
      open={open}
      onOpenChange={setOpen}
      className="conversation-thinking"
      data-activity-id={step.seq}
      data-thinking-active={active}
      data-source-call={focused}
    >
      <div className="conversation-thinking-row">
        <CollapsibleTrigger
          className="conversation-thinking-trigger"
          aria-label={open ? "收起思考过程" : "展开思考过程"}
          title={preview || "思考过程"}
        >
          <Lightbulb aria-hidden="true" />
          {!open && <span className="conversation-thinking-preview truncate">{preview || "…"}</span>}
          <span className="conversation-thinking-action">{open ? "收起" : "展开"}</span>
          <ChevronDown className="conversation-thinking-chevron" aria-hidden="true" />
        </CollapsibleTrigger>
        <ActivityClock start={step.ts} end={until} recorded={step.metadata?.duration_ms} live={active} />
      </div>
      <CollapsibleContent className="conversation-thinking-content">
        {open && (
          <div data-search-body>
            <ActivityBody step={step} onReady={located} />
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

function fmtBytes(n: number): string {
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(1)} KB`;
  return `${n} B`;
}

type MsgAttachment = { name: string; path: string; size: number };

// parseUserBody splits a user turn's body into text + attachments. The backend stores
// Detail as JSON {text, attachments} when files were uploaded, else plain text — so we
// parse defensively and fall back to treating the whole body as text.
function parseUserBody(body: string): { text: string; attachments: MsgAttachment[] } {
  if (body.startsWith("{")) {
    try {
      const p = JSON.parse(body);
      if (p && Array.isArray(p.attachments)) {
        return { text: typeof p.text === "string" ? p.text : "", attachments: p.attachments };
      }
    } catch {
      /* plain text that merely starts with "{" */
    }
  }
  return { text: body, attachments: [] };
}

function UserRow({
  step,
  getDetail,
  focused,
  onLocated,
}: {
  step: Activity;
  getDetail: (seq: number) => Promise<string>;
  focused?: boolean;
  onLocated?: (el: HTMLElement, explicit?: boolean) => void;
}) {
  const [ref, inView] = useInView();
  const located = React.useCallback(() => {
    if (focused)
      requestAnimationFrame(() => {
        if (ref.current) onLocated?.(ref.current);
      });
  }, [focused, onLocated, ref]);
  return (
    <Message ref={ref} data-activity-id={step.seq} data-source-call={focused} align="end" className="conversation-user">
      <MessageContent className="conversation-user-content">
        <ActivityBody
          step={step}
          enabled={inView || focused}
          onReady={located}
          render={(body, complete) => {
            const parsed = complete ? parseUserBody(body) : { text: body, attachments: [] };
            const attachments = step.metadata?.attachments ?? parsed.attachments;
            return (
              <>
                {attachments.length > 0 && (
                  <div className="flex min-w-0 max-w-full flex-wrap justify-end gap-1.5">
                    {attachments.map((a) => (
                      <Attachment key={a.path} state="done" size="xs" title={a.path}>
                        <AttachmentMedia>
                          <PaperclipIcon />
                        </AttachmentMedia>
                        <AttachmentContent>
                          <AttachmentTitle>{a.name}</AttachmentTitle>
                          <AttachmentDescription>{fmtBytes(a.size)}</AttachmentDescription>
                        </AttachmentContent>
                      </Attachment>
                    ))}
                  </div>
                )}
                {parsed.text && (
                  <Bubble variant="outline" align="end" className="conversation-user-bubble max-w-full">
                    <BubbleContent>
                      <Markdown text={parsed.text} preserveLineBreaks />
                    </BubbleContent>
                  </Bubble>
                )}
              </>
            );
          }}
        />
        <MessageFooter className="conversation-message-footer">
          <CopyMessage
            label="复制消息"
            load={async () => {
              const body = step.detail ?? step.summary;
              if (step.seq > 0 && (step.detail === undefined || step.detail_truncated)) {
                return parseUserBody(await getDetail(step.seq)).text;
              }
              return parseUserBody(body).text;
            }}
          />
          <ActivityTime ts={step.ts} />
        </MessageFooter>
      </MessageContent>
    </Message>
  );
}

function AnswerBlock({ step }: { step: Activity }) {
  const [ref, inView] = useInView();
  const stop = step.metadata?.execution_stop;
  const diagnostic = stop?.diagnostic;
  const control = executionControl(stop?.reason, step.metadata?.status);
  if (stop && diagnostic?.title && step.metadata?.event_type === "outcome" &&
      (step.is_error || ["blocked", "paused", "stopped", "exhausted"].includes(step.metadata.status ?? ""))) {
    const detail = diagnostic.detail;
    return (
      <div ref={ref} data-activity-id={step.seq} className="min-w-0">
        <Alert variant={control?.variant ?? (step.is_error ? "destructive" : "notice")} role="status">
          {control ? <control.icon data-slot="marker" /> : step.is_error ? <CircleXIcon /> : <InfoIcon />}
          <AlertTitle>结束原因 · {diagnostic.title}</AlertTitle>
          <AlertDescription>
            {detail && detail !== diagnostic.title && (
              <p className="whitespace-pre-wrap">{detail.length > 280 ? detail.slice(0, 280) + "…" : detail}</p>
            )}
            {diagnostic.advice && <p>{diagnostic.advice}</p>}
          </AlertDescription>
        </Alert>
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm" className="conversation-process-trigger">
              <ChevronRight data-icon="inline-start" />
              查看完整结束记录
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ActivityBody step={step} enabled={inView} copy />
          </CollapsibleContent>
        </Collapsible>
      </div>
    );
  }
  return (
    <div ref={ref} data-activity-id={step.seq} className="conversation-prose">
      <ActivityBody
        step={step}
        enabled={inView}
        render={(text) =>
          step.is_error && !step.metadata?.worker_feedback ? (
            <span className={cn("whitespace-pre-wrap", control?.text ?? "text-destructive")}>{text}</span>
          ) : (
            <Markdown text={text} streaming={step.streaming === true} />
          )
        }
      />
    </div>
  );
}
function LocatedActivity({
  step,
  onLocated,
}: {
  step: Activity;
  onLocated?: (el: HTMLElement, explicit?: boolean) => void;
}) {
  const root = React.useRef<HTMLDivElement>(null);
  const located = React.useCallback(() => {
    requestAnimationFrame(() => {
      if (root.current) onLocated?.(root.current);
    });
  }, [onLocated]);
  return (
    <div
      ref={root}
      data-activity-id={step.seq}
      className="min-w-0 rounded-md border border-primary p-2"
      data-search-body
    >
      <ActivityBody step={step} onReady={located} render={(text) => <Markdown text={text} />} />
    </div>
  );
}

type ExecutionProps = {
  activity: Activity[];
  taskId?: string;
  chat?: boolean;
  fetchDetail?: (seq: number) => Promise<string>;
  focusActivity?: number;
  onLocated?: (el: HTMLElement, explicit?: boolean) => void;
  focusLabel?: string;
  live?: boolean;
  scrollItems?: boolean;
  pendingStatus?: string;
  conversationId?: number;
  model?: string;
  onProcessInteraction?: React.MouseEventHandler<HTMLDivElement>;
};

type AssistantMessage = {
  key: string;
  blocks: Group[];
  receipt?: Activity;
};
type TranscriptRow = { message: AssistantMessage } | { group: Group };

function isAssistantBlock(group: Group) {
  return (
    group.type === "tool" ||
    group.type === "answer" ||
    (group.type === "block" && (group.step.kind === "thinking" || group.step.metadata?.response !== undefined))
  );
}

function assistantRows(groups: Group[], focused?: number): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  const streams = new Map<string, AssistantMessage>();
  let current: AssistantMessage | undefined;
  for (const group of groups) {
    if (!isAssistantBlock(group)) {
      rows.push({ group });
      current = undefined;
      continue;
    }
    const step = "step" in group ? group.step : undefined;
    const stream = step?.stream_id ?? step?.metadata?.stream_id;
    let existing = group.type === "tool" ? current : undefined;
    if (stream) existing = streams.get(stream);
    const message = existing ?? { key: stream ?? groupKey(group), blocks: [] };
    if (!existing) {
      rows.push({ message });
      if (stream) streams.set(stream, message);
    }
    current = message;
    if (step?.metadata?.response) message.receipt = step;
    if (step?.metadata?.response && !step.summary && !step.detail && !step.detail_total_chars && step.seq !== focused)
      continue;
    // The persisted thinking row can arrive while its live text row still
    // carries the earlier stream timestamp. Keep the blocks in response order.
    if (stream && step?.kind === "thinking") message.blocks.unshift(group);
    else message.blocks.push(group);
  }
  return rows.filter((row) => "group" in row || row.message.blocks.length > 0);
}

function usageValues(receipt: Activity | undefined) {
  const response = receipt?.metadata?.response as { usage?: Record<string, unknown> } | undefined;
  const usage = response?.usage;
  return [
    { symbol: "↑", label: "输入", value: usage?.input ?? receipt?.input_tokens },
    { symbol: "↓", label: "输出", value: usage?.output ?? receipt?.output_tokens },
    { symbol: "R", label: "缓存读取", value: usage?.cacheRead ?? receipt?.cache_read_tokens },
    { symbol: "W", label: "缓存写入", value: usage?.cacheWrite ?? receipt?.cache_write_tokens },
  ].filter(
    (part): part is { symbol: string; label: string; value: number } =>
      typeof part.value === "number" && Number.isFinite(part.value) && part.value > 0,
  );
}

function responseModel(receipt?: Activity) {
  const response = receipt?.metadata?.response as { model?: unknown } | undefined;
  return typeof response?.model === "string" ? response.model : undefined;
}

function CopyMessage({ load, label }: { load: () => Promise<string>; label: string }) {
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="conversation-copy"
      aria-label={label}
      title={copied ? "已复制" : label}
      onClick={async () => {
        try {
          const value = await load();
          if (!value) return;
          await navigator.clipboard.writeText(value);
          setCopied(true);
        } catch {
          toast.error("复制失败");
        }
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}

function AssistantHeader({ model, streamed }: { model?: string; streamed: Activity[] }) {
  const [now, setNow] = React.useState(Date.now);
  const start = React.useRef<{ time: number; tokens: number } | null>(null);
  const measuring = streamed.some((step) => step.streaming);
  React.useEffect(() => {
    if (!measuring) return;
    const timer = setInterval(() => setNow(Date.now()), 300);
    return () => {
      clearInterval(timer);
      start.current = null;
    };
  }, [measuring]);
  const tokens = measuring
    ? streamed.reduce((sum, step) => {
        const body = step.detail || step.summary;
        const cjk = body.match(/[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af]/g)?.length ?? 0;
        return (
          sum +
          cjk +
          Math.ceil((body.length - cjk) / 4) +
          Math.ceil(Math.max(0, (step.detail_total_chars ?? 0) - body.length) / 4)
        );
      }, 0)
    : 0;
  React.useEffect(() => {
    if (tokens > 0 && !start.current) start.current = { time: Date.now(), tokens };
  }, [tokens]);
  const elapsed = start.current ? (now - start.current.time) / 1000 : 0;
  const speed = start.current && elapsed > 0.5 ? Math.max(0, (tokens - start.current.tokens) / elapsed) : null;
  if (!model && !tokens) return null;
  return (
    <header className="conversation-assistant-header">
      {model && (
        <span className="truncate" title={model}>
          {model}
        </span>
      )}
      {tokens > 0 && <span title="估算输出量">↓{compactNumber(tokens).toLowerCase()}</span>}
      {speed !== null && (
        <span
          className="conversation-stream-rate"
          data-speed={speed >= 50 ? "fastest" : speed >= 30 ? "fast" : speed >= 15 ? "medium" : "slow"}
        >
          {speed.toFixed(1)} t/s
        </span>
      )}
    </header>
  );
}

function ActivitySteps({
  rows,
  receipts,
  model,
  live,
  final,
  fallbackTimestamp,
  finalStream,
  focusActivity,
  onLocated,
  focusLabel,
  getDetail,
  steeringExpanded,
  onSteeringExpanded,
}: {
  rows: TranscriptRow[];
  receipts: Map<string, Activity>;
  model?: string;
  live?: boolean;
  final?: boolean;
  fallbackTimestamp?: string;
  finalStream?: string;
  focusActivity?: number;
  onLocated?: (el: HTMLElement, explicit?: boolean) => void;
  focusLabel?: string;
  getDetail: (seq: number) => Promise<string>;
  steeringExpanded: Record<number, boolean>;
  onSteeringExpanded: (seq: number, open: boolean) => void;
}) {
  function renderGroup(group: Group, nextText?: Activity) {
    const focused = focusActivity !== undefined && groupActivities(group).some((s) => s.seq === focusActivity);
    if (group.type === "tool")
      return <ToolBlock group={group} live={live} focused={focused} onLocated={onLocated} focusLabel={focusLabel} />;
    if (group.type === "round")
      return focused ? (
        <LocatedActivity step={group.step} onLocated={onLocated} />
      ) : (
        <div className="conversation-notice" data-activity-id={group.step.seq}>
          {group.step.summary || "新一轮"}
        </div>
      );
    const step = group.step;
    if (group.type === "human_input")
      return (
        <HumanInputCard
          id={step.metadata!.human_input_id!}
          question={step.summary}
          readOnly={step.inherited}
          activityId={step.seq}
          focused={focused}
          onLocated={onLocated}
        />
      );
    if (group.type === "steering")
      return (
        <SteeringNotice
          step={step}
          getDetail={getDetail}
          expanded={steeringExpanded[step.seq] ?? false}
          onExpandedChange={onSteeringExpanded}
          focused={focused}
          onLocated={onLocated}
        />
      );
    if (group.type === "user")
      return <UserRow step={step} getDetail={getDetail} focused={focused} onLocated={onLocated} />;
    if (step.kind === "thinking")
      return <ThinkingBlock step={step} live={live} nextText={nextText} focused={focused} onLocated={onLocated} />;
    if (focused) return <LocatedActivity step={step} onLocated={onLocated} />;
    if (group.type === "answer") return <AnswerBlock step={step} />;
    return (
      <div className="conversation-notice" data-activity-id={step.seq}>
        <ActivityBody step={step} />
      </div>
    );
  }

  return (
    <div className="conversation-rows">
      {rows.map((row) => {
        if ("group" in row) return <React.Fragment key={groupKey(row.group)}>{renderGroup(row.group)}</React.Fragment>;
        const { message } = row;
        const receipt = message.receipt ?? receipts.get(message.key);
        const streaming = message.blocks.some((block) => groupActivities(block).some((step) => step.streaming));
        const usage = !streaming && (final || message.key !== finalStream) ? usageValues(receipt) : [];
        const textBlocks = message.blocks.flatMap((block) => (block.type === "answer" ? [block.step] : []));
        const nextText = textBlocks[0];
        const streamed = live
          ? message.blocks.flatMap(groupActivities).filter((step) => step.kind === "thinking" || step.kind === "text")
          : [];
        const time = final ? (fallbackTimestamp ?? textBlocks.at(-1)?.ts) : undefined;
        const name = responseModel(receipt) ?? model;
        return (
          <section className="conversation-assistant" key={`reply:${message.key}`} data-message-role="assistant">
            <AssistantHeader model={name} streamed={streamed} />
            <div className="conversation-assistant-blocks">
              {message.blocks.map((block) => (
                <React.Fragment key={groupKey(block)}>{renderGroup(block, nextText)}</React.Fragment>
              ))}
            </div>
            {!streaming && (usage.length > 0 || time || textBlocks.length > 0) && (
              <MessageFooter className="conversation-message-footer conversation-assistant-footer">
                {usage.map((part) => (
                  <span key={part.symbol} title={`${part.label} ${part.value.toLocaleString("zh-CN")}`}>
                    {part.symbol}
                    {compactNumber(part.value).toLowerCase()}
                  </span>
                ))}
                {textBlocks.length > 0 && (
                  <CopyMessage
                    label="复制答复"
                    load={async () => {
                      const bodies = await Promise.all(
                        textBlocks.map((step) =>
                          step.seq > 0 && (step.detail === undefined || step.detail_truncated)
                            ? getDetail(step.seq)
                            : (step.detail ?? step.summary),
                        ),
                      );
                      return bodies.join("\n\n");
                    }}
                  />
                )}
                {time && <ActivityTime ts={time} />}
              </MessageFooter>
            )}
          </section>
        );
      })}
    </div>
  );
}

function TurnDetails({
  summary,
  label,
  elapsed,
  conversationId,
  taskId,
}: {
  summary?: TurnSummary;
  label: string;
  elapsed: string;
  conversationId?: number;
  taskId?: string;
}) {
  const unknown = "未记录",
    usage = summary?.usage;
  const values: [string, React.ReactNode][] = [
    ["开始时间", summary?.started_at ? new Date(summary.started_at).toLocaleString("zh-CN") : unknown],
    ["耗时", elapsed],
    [
      "模式",
      ({ managed: "托管", manual: "手动", conversation: "独立会话" } as Record<string, string>)[summary?.mode ?? ""] ??
        unknown,
    ],
    ["角色", agentNameForRole(summary?.role ?? "") ?? summary?.role ?? unknown],
    ...(conversationId
      ? ([["会话", `#${conversationId}`]] as [string, React.ReactNode][])
      : summary?.role === "mainagent" && summary.main_seg != null
        ? ([["会话", `${agentNames.mainagent} · #${summary.main_seg + 1}`]] as [string, React.ReactNode][])
        : []),
    [
      "模型",
      summary ? (
        <TurnModels
          key={`${summary.turn_id}:${summary.data_revision ?? summary.updated_at}`}
          summary={summary}
          taskId={taskId}
          conversationId={conversationId}
        />
      ) : (
        unknown
      ),
    ],
    ["步骤", summary?.steps ?? unknown],
    ["工具调用", summary?.tool_calls ?? unknown],
    ["失败调用", summary?.failed_tool_calls ?? unknown],
    ["总量", usage ? `${usage.total.toLocaleString()}${usage.incomplete ? "（部分用量未知）" : ""}` : unknown],
    ...(usage
      ? ([
          ["非缓存输入", usage.uncached_input?.toLocaleString("zh-CN") ?? "未知"],
          ["缓存读取", usage.cache_read.toLocaleString("zh-CN")],
          ["缓存写入", usage.cache_write.toLocaleString("zh-CN")],
          ["输出", usage.output.toLocaleString("zh-CN")],
          [
            "压缩请求 / Token",
            usage.compaction_requests === null ? unknown : `${usage.compaction_requests} / ${usage.compaction_tokens}`,
          ],
          [
            "失败或中断请求 / Token",
            usage.failed_requests === null ? unknown : `${usage.failed_requests} / ${usage.failed_request_tokens}`,
          ],
        ] as [string, React.ReactNode][])
      : []),
    ...(summary?.queue_ms != null
      ? ([["执行前等待", `${(summary.queue_ms / 1000).toFixed(1)} 秒`]] as [string, React.ReactNode][])
      : []),
    ...(summary?.intent_id ? ([["意图", `#${summary.intent_id}`]] as [string, React.ReactNode][]) : []),
  ];
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="执行详情">
          <InfoIcon />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={12}
        className="w-80 max-w-[calc(100vw-24px)] max-h-[var(--radix-popover-content-available-height)] overflow-hidden p-4"
      >
        <PopoverHeader>
          <PopoverTitle>执行详情</PopoverTitle>
          <PopoverDescription>{label} · 仅统计本轮执行</PopoverDescription>
        </PopoverHeader>
        <Separator />
        <dl className="flex min-h-0 max-h-[60vh] flex-col gap-3 overflow-y-auto">
          {values.map(([name, value]) => (
            <div key={name} className="flex items-start justify-between gap-6">
              <dt className="shrink-0 text-muted-foreground">{name}</dt>
              <dd className="min-w-0 text-right break-words">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-muted-foreground">
          {TOKEN_USAGE_NOTE} 一步为一次模型响应。压缩和失败请求的已知用量已包含在总量中。
        </p>
      </PopoverContent>
    </Popover>
  );
}
function ExecutionTurn({
  turn,
  summary,
  latest,
  promptTime,
  onProcessInteraction,
  ...props
}: Omit<ExecutionProps, "activity"> & {
  turn: ReturnType<typeof conversationTurns>[number];
  summary?: TurnSummary;
  latest: boolean;
  promptTime?: string;
}) {
  const inputs = React.useContext(HumanInputsContext);
  const getDetail = React.useCallback(
    (seq: number) =>
      props.fetchDetail ? props.fetchDetail(seq) : api.activityDetail(seq, props.taskId).then((r) => r.detail ?? ""),
    [props.fetchDetail, props.taskId],
  );
  const last = turn.steps.at(-1)!;
  const terminal = turn.steps.findLast((s) => isLifecycle(s) || s.metadata?.event_type === "outcome");
  const dispatchUpdate = turn.steps.findLast((s) => ["planner_forced_dispatch", "planner_dispatch_stalled"].includes(s.metadata?.event_type ?? ""));
  // A durable terminal activity may arrive before its summary in the same SSE batch.
  const receiptStatus = terminal && (terminal.metadata?.status ?? legacyReceiptStatus(terminal));
  const status =
    summary?.revision && summary.revision >= (terminal?.seq ?? 0) && summary.status !== "unknown"
      ? summary.status
      : (receiptStatus ?? summary?.status);
  const ended = !!terminal || (!!status && !["running", "unknown", "awaiting_confirmation"].includes(status));
  const streaming = turn.steps.some((s) => s.streaming);
  const waiting =
    !ended &&
    props.pendingStatus !== "stopping" &&
    ((props.pendingStatus === "human_input" && latest) ||
      inputs?.items.some((r) => r.status === "pending" && turn.steps.some((s) => s.metadata?.human_input_id === r.id)));
  const live = !ended && (waiting || streaming || (props.live && latest) || status === "running");
  const interrupted = status === "interrupted";
  const control = executionControl((terminal ?? summary?.final_activity)?.metadata?.execution_stop?.reason, status);
  const failed = !control && (terminal?.is_error || status === "failed" || status === "blocked");
  const label = control?.label ?? (waiting
    ? "等待人工输入"
    : status === "awaiting_confirmation"
      ? "等待宿主确认"
      : !ended && props.pendingStatus && latest
        ? "等待停止确认"
        : status === "paused"
          ? "已暂停"
          : status === "timeout"
            ? "超时"
            : status === "exhausted"
              ? "预算耗尽"
              : ["stopped", "cancelled", "canceled", "aborted"].includes(status ?? "")
                ? "已停止"
                : interrupted
                  ? "执行已中断"
                  : failed
                    ? "失败"
                    : status === "completed" || status === "done"
                      ? "已完成"
                      : ended
                        ? "已结束"
                        : live
                          ? "运行中"
                          : "历史记录");
  const started = promptTime ?? summary?.started_at ?? (turn.steps.length > 1 ? turn.steps[0]?.ts : null);
  const finished = summary?.finished_at ?? terminal?.ts ?? (!live ? last.ts : null);
  const elapsed = durationLabel(started, finished, Date.now());
  const turnDuration = started && finished ? Date.parse(finished) - Date.parse(started) : NaN;
  const { final: projectedFinal, process: rawProcess } = turnParts(turn.steps, summary);
  const planning = plannerRoundView(turn.steps, summary, live, ended);
  const showPlanningReport = !!(
    ended &&
    planning &&
    props.taskId &&
    !props.conversationId &&
    !last.inherited &&
    !last.source_task_id
  );
  const reportTurn = summary?.turn_id ?? turn.steps.map(turnID).find(Boolean);
  const process = planning ? rawProcess.filter((a) => !isPlannerBoundary(a)) : rawProcess;
  const bodyPresent = (step: Activity) => [step.detail, step.summary, step.detail_total_chars].some(Boolean);
  const lastAnswer = process.findLast((step) =>
    ["text", "assistant", "result", "tool_use", "tool_result"].includes(step.kind),
  );
  const lastResponse = lastAnswer?.metadata?.response as { stop_reason?: unknown; has_tools?: unknown } | undefined;
  const fallbackFinal =
    !live &&
    !failed &&
    !planning &&
    lastAnswer &&
    ["text", "assistant", "result"].includes(lastAnswer.kind) &&
    bodyPresent(lastAnswer) &&
    !lastAnswer.metadata?.raw_source_only &&
    !lastAnswer.is_error &&
    lastResponse?.has_tools !== true &&
    (!lastResponse?.stop_reason || lastResponse.stop_reason === "stop")
      ? lastAnswer
      : undefined;
  const final = live ? undefined : (projectedFinal ?? fallbackFinal);
  const [steeringExpanded, setSteeringExpanded] = React.useState<Record<number, boolean>>({});
  const onSteeringExpanded = React.useCallback(
    (seq: number, open: boolean) => setSteeringExpanded((old) => ({ ...old, [seq]: open })),
    [],
  );
  const focus = props.focusActivity;
  React.useEffect(() => {
    if (focus !== undefined) onSteeringExpanded(focus, true);
  }, [focus, onSteeringExpanded]);

  const visible = live
    ? turn.steps.filter(
        (step) => !isLifecycle(step) && !["turn_start", "runner_settled"].includes(step.metadata?.event_type ?? ""),
      )
    : process.filter((step) => step.seq !== final?.seq);
  const focusedOriginal = turn.steps.find((step) => step.seq === focus && !(planning && isPlannerBoundary(step)));
  const processSteps =
    focusedOriginal && focusedOriginal.seq !== final?.seq && !visible.some((step) => step.seq === focus)
      ? [...visible, focusedOriginal].sort((a, b) => a.seq - b.seq)
      : visible;
  const receipts = new Map<string, Activity>();
  for (const step of turn.steps) {
    const stream = step.stream_id ?? step.metadata?.stream_id;
    if (stream && step.metadata?.response) receipts.set(stream, step);
  }
  const model = live
    ? (props.model ?? summary?.models.at(-1))
    : summary?.models.length === 1
      ? summary.models[0]
      : undefined;
  const stepProps = {
    receipts,
    finalStream: final?.stream_id ?? final?.metadata?.stream_id,
    model,
    live,
    focusActivity: focus,
    onLocated: props.onLocated,
    focusLabel: props.focusLabel,
    getDetail,
    steeringExpanded,
    onSteeringExpanded,
  };
  const rows = assistantRows(groupSteps(processSteps), focus);
  const finalRows = final ? assistantRows(groupSteps([final]), focus) : [];
  const callCount = rows.reduce(
    (count, row) => count + ("message" in row ? row.message.blocks.filter((block) => block.type === "tool").length : 0),
    0,
  );
  const hasProse =
    !!final || processSteps.some((s) => ["text", "assistant", "result"].includes(s.kind) && bodyPresent(s));
  const errorText = summary?.error ?? (failed || control ? terminal?.detail || terminal?.summary : undefined);
  const runningTool = rows.some(
    (row) =>
      "message" in row && row.message.blocks.some((block) => block.type === "tool" && block.use && !block.result),
  );
  const phase = waiting
    ? "等待人工输入"
    : props.pendingStatus === "stopping"
      ? "正在停止…"
      : runningTool
        ? "正在运行工具…"
        : processSteps.length && !streaming
          ? "正在等待模型…"
          : "正在思考…";
  const details =
    ended || summary ? (
      <TurnDetails
        summary={summary}
        label={label}
        elapsed={elapsed}
        conversationId={props.conversationId}
        taskId={props.taskId}
      />
    ) : null;

  if (turn.steps.every(isSteering)) return <ActivitySteps {...stepProps} rows={rows} />;
  if (turn.user)
    return (
      <>
        <UserRow step={last} getDetail={getDetail} focused={last.seq === focus} onLocated={props.onLocated} />
        {props.live && latest && (
          <WorkingIndicator label={props.pendingStatus === "stopping" ? "正在停止…" : "正在思考…"} />
        )}
      </>
    );
  if (last.metadata?.worker_feedback || last.worker === "system") {
    return (
      <Message align="start">
        <MessageContent>
          <Bubble variant="muted">
            <BubbleContent>
              <ActivitySteps {...stepProps} rows={assistantRows(groupSteps(turn.steps), focus)} />
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    );
  }

  return (
    <Message
      className="conversation-turn"
      data-turn-id={turn.key}
      data-run-status={label}
      align="start"
      onClickCapture={onProcessInteraction}
    >
      <MessageContent>
        {planning && <PlannerRoundMarker round={planning} focusActivity={focus} onLocated={props.onLocated} />}
        {rows.length > 0 &&
          (live ? (
            <ActivitySteps {...stepProps} rows={rows} />
          ) : (
            <TurnProcess
              count={rows.length}
              calls={callCount}
              elapsed={turnDuration}
              defaultOpen={!final}
              focused={focus !== undefined && processSteps.some((step) => step.seq === focus) ? focus : undefined}
              details={details}
            >
              <ActivitySteps {...stepProps} rows={rows} />
            </TurnProcess>
          ))}
        {errorText && !final && (
          <Collapsible className="min-w-0">
            <CollapsibleTrigger asChild>
              <Button variant="ghost" className={cn("conversation-process-trigger", control?.text ?? "text-destructive")}>
                <ChevronRight />
                {control ? "查看结束详情" : "查看错误详情"}
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <Alert variant={control?.variant ?? (failed || status === "exhausted" ? "destructive" : "default")}>
                {control && <control.icon data-slot="marker" />}
                <AlertDescription>
                  {/getaddrinfo (ENOTFOUND|EAI_AGAIN)\b/i.test(errorText) && (
                    <p>域名解析失败，请检查 Fate 服务端的 DNS、模型地址和代理设置。</p>
                  )}
                  {errorText}
                </AlertDescription>
              </Alert>
            </CollapsibleContent>
          </Collapsible>
        )}
        {showPlanningReport && (
          <PlannerReport
            key={reportTurn ?? turn.key}
            task={props.taskId!}
            turn={reportTurn}
            revision={`${summary?.data_revision ?? summary?.revision ?? terminal?.seq ?? ""}:${dispatchUpdate?.seq ?? ""}`}
          />
        )}
        {final &&
          (showPlanningReport ? (
            <Collapsible key={focus === final.seq ? "focused-receipt" : "receipt"} defaultOpen={focus === final.seq}>
              <CollapsibleTrigger asChild>
                <Button variant="ghost" className="conversation-process-trigger">
                  <ChevronRight />
                  原始规划回执
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent data-final-answer="true">
                <ActivitySteps {...stepProps} rows={finalRows} final fallbackTimestamp={finished ?? undefined} />
              </CollapsibleContent>
            </Collapsible>
          ) : (
            <div data-final-answer="true">
              <ActivitySteps {...stepProps} rows={finalRows} final fallbackTimestamp={finished ?? undefined} />
            </div>
          ))}
        {ended && summary?.file_changes && (
          <TurnFileChanges
            key={summary.turn_id}
            summary={summary.file_changes}
            turn={summary.turn_id}
            taskId={props.taskId}
            conversationId={props.conversationId}
          />
        )}
        {!live &&
          (!hasProse || rows.length === 0 || last.inherited || (label !== "已完成" && label !== "历史记录")) && (
            <div className="conversation-turn-meta">
              {label !== "已完成" && label !== "历史记录" && (
                <span role="status" className={control ? cn("inline-flex items-center gap-1", control.text) : failed ? "text-destructive" : undefined}>
                  {control && <control.icon className="size-3.5" />}
                  {label}
                </span>
              )}
              {!hasProse && <span>本轮未记录文字回复</span>}
              {rows.length === 0 && (
                <>
                  {Number.isFinite(turnDuration) && <span>耗时 {compactDuration(turnDuration)}</span>}
                  {details}
                </>
              )}
              {last.inherited && <Badge variant="outline">来源任务 · 只读</Badge>}
            </div>
          )}
        {live && (!streaming || waiting || props.pendingStatus === "stopping") && <WorkingIndicator label={phase} />}
      </MessageContent>
    </Message>
  );
}

function TurnProcess({
  count,
  calls,
  elapsed,
  defaultOpen,
  focused,
  details,
  children,
}: {
  count: number;
  calls: number;
  elapsed: number;
  defaultOpen: boolean;
  focused?: number;
  details: React.ReactNode;
  children: React.ReactNode;
}) {
  const [choice, setChoice] = React.useState<{ open: boolean; focus?: number }>();
  const open = (focused !== undefined && choice?.focus !== focused) || (choice?.open ?? defaultOpen);
  const description = [
    `${count} 条消息`,
    calls > 0 && `${calls} 次工具调用`,
    Number.isFinite(elapsed) && `耗时 ${compactDuration(elapsed)}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Collapsible
      open={open}
      onOpenChange={(value) => setChoice({ open: value, focus: focused })}
      data-process-segment
      className="conversation-process"
    >
      <div className="conversation-process-header">
        <CollapsibleTrigger className="conversation-process-trigger" aria-label={`执行过程 · ${description}`}>
          <ChevronRight aria-hidden="true" />
          <span>{description}</span>
        </CollapsibleTrigger>
        <span className="conversation-process-details">{details}</span>
      </div>
      <CollapsibleContent className="conversation-process-content">{open && children}</CollapsibleContent>
    </Collapsible>
  );
}

// Native scroller owns the jump and disables follow-to-bottom for this explicit
// navigation. The negative margin locates the control within its enclosing turn.
function ScrollingExecutionTurn(props: React.ComponentProps<typeof ExecutionTurn>) {
  const { scrollToMessage } = useMessageScroller();
  const inspect = React.useCallback<React.MouseEventHandler<HTMLDivElement>>(
    (event) => {
      if (
        !(event.target instanceof Element) ||
        !event.target.closest(
          ".conversation-process-trigger, .conversation-thinking-trigger, .conversation-tool-trigger",
        )
      )
        return;
      const item = event.currentTarget.closest<HTMLElement>('[data-slot="message-scroller-item"]');
      const viewport = item?.closest<HTMLElement>('[data-slot="message-scroller-viewport"]');
      // Enter the native scroller's manual-reading mode before a disclosure changes
      // height. Preserve the current position instead of following its new bottom.
      if (item && viewport)
        scrollToMessage(props.turn.key, {
          align: "start",
          behavior: "instant",
          scrollMargin: item.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
        });
    },
    [props.turn.key, scrollToMessage],
  );
  const locate = React.useCallback(
    (el: HTMLElement, explicit?: boolean) => {
      if (props.onLocated) {
        props.onLocated(el, explicit);
        return;
      }
      const item = el.closest<HTMLElement>('[data-slot="message-scroller-item"]');
      if (item)
        scrollToMessage(props.turn.key, {
          align: "start",
          scrollMargin: 16 - (el.getBoundingClientRect().top - item.getBoundingClientRect().top),
        });
    },
    [props.onLocated, props.turn.key, scrollToMessage],
  );
  return <ExecutionTurn {...props} onLocated={locate} onProcessInteraction={inspect} />;
}
function ExecView(props: ExecutionProps) {
  const { activity, ...turnProps } = props;
  const turns = conversationTurns(activity);
  const prompts = new Map(
    activity.filter((step) => step.kind === "user" && !isSteering(step)).map((step) => [turnID(step), step.ts]),
  );
  const {
    items: summaries,
    error: summaryError,
    retry: retrySummaries,
  } = useTurnSummaries(
    props.taskId,
    props.conversationId,
    props.activity.map(turnID).filter((id): id is string => !!id),
  );
  return (
    <>
      {summaryError && (
        <Alert>
          <AlertDescription>
            执行摘要及文件改动暂时读取失败，不能据此判断没有文件。
            <Button variant="outline" size="sm" onClick={retrySummaries}>
              重试
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {turns.map((turn, index) => {
        const id = turn.steps.map(turnID).find(Boolean);
        const Turn = props.scrollItems ? ScrollingExecutionTurn : ExecutionTurn;
        const body = (
          <Turn
            key={turn.key}
            {...turnProps}
            turn={turn}
            summary={id ? summaries[id] : undefined}
            promptTime={id ? prompts.get(id) : undefined}
            latest={index === turns.length - 1}
          />
        );
        return props.scrollItems ? (
          <MessageScrollerItem key={turn.key} messageId={turn.key} className="conversation-item">
            {body}
          </MessageScrollerItem>
        ) : (
          <div key={turn.key} className="conversation-item">
            {body}
          </div>
        );
      })}
    </>
  );
}

// Transcript renders a session's activity as a compact grouped execution replay:
// human turns, thinking, tool calls (command+result paired), and messages — for
// the main agent (interactive) and worker/planner (read-only) alike.
export function Transcript({
  activity,
  live,
  taskId,
  chat,
  fetchDetail,
  focusActivity,
  focusedSeq,
  onLocated,
  focusLabel = "来源调用",
  scrollItems,
  pendingStatus,
  conversationId,
  model,
}: {
  conversationId?: number;
  model?: string;
  pendingStatus?: string;
  activity: Activity[];
  scrollItems?: boolean;
  live?: boolean;
  taskId?: string;
  chat?: boolean;
  fetchDetail?: (seq: number) => Promise<string>;
  focusActivity?: number;
  focusedSeq?: number;
  onLocated?: (el: HTMLElement, explicit?: boolean) => void;
  focusLabel?: string;
}) {
  const detailFetcher = React.useRef(fetchDetail);
  detailFetcher.current = fetchDetail;
  const stableDetail = React.useCallback(
    (seq: number) =>
      detailFetcher.current ? detailFetcher.current(seq) : api.activityDetail(seq, taskId).then((r) => r.detail ?? ""),
    [taskId],
  );
  const transcriptRef = React.useRef<HTMLDivElement>(null);
  const [focusPadding, setFocusPadding] = React.useState(0);
  React.useLayoutEffect(() => {
    if (focusedSeq == null) {
      setFocusPadding(0);
      return;
    }
    const viewport = transcriptRef.current?.closest(
      '[data-slot="scroll-area-viewport"], [data-slot="message-scroller-viewport"]',
    );
    if (!viewport) return;
    const measure = () => setFocusPadding(viewport.clientHeight / 2);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [focusedSeq]);
  const content = (
    <ExecView
      conversationId={conversationId}
      activity={activity}
      live={live}
      scrollItems={scrollItems}
      pendingStatus={pendingStatus}
      model={model}
      taskId={taskId}
      chat={chat}
      fetchDetail={stableDetail}
      focusActivity={focusActivity ?? focusedSeq}
      onLocated={onLocated}
      focusLabel={focusLabel}
    />
  );
  // The native scroller measures its direct DOM children. A wrapper (even with
  // display:contents) hides the message geometry and breaks manual scrolling.
  if (scrollItems)
    return (
      <ActivityContentProvider taskId={taskId} conversationId={conversationId}>
        {content}
      </ActivityContentProvider>
    );
  return (
    <div
      ref={transcriptRef}
      className="conversation-transcript"
      style={focusPadding ? { paddingBlock: focusPadding } : undefined}
    >
      <ActivityContentProvider taskId={taskId} conversationId={conversationId}>
        {content}
      </ActivityContentProvider>
    </div>
  );
}
