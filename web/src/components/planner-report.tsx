"use client";

import * as React from "react";
import { ArrowUpRight, ChevronDown, ClipboardList } from "lucide-react";
import { GraphNodeReader } from "@/components/graph-node-reader";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";

type ReportItem = { intent_id: number | null; activity?: string; status: string; summary?: string };
type Section = { items: ReportItem[]; total: number; partial: boolean; next_offset: number | null };
export type PlannerReportData = {
  status: string;
  dispatch: Section & { created_total: number; rounds_without_intent?: number };
  steering: Section;
  actions: {
    items: { name: string; total: number; succeeded: number; failed: number; unknown: number; activity: string }[];
    partial: boolean;
  };
};

const resultBadges = {
  created: ["已提交", "success"],
  automatic: ["自动下发", "success"],
  submitted: ["已提交", "info"],
  delivered: ["已交付", "success"],
  duplicate: ["去重命中", "secondary"],
  replayed: ["历史回执重放", "secondary"],
  failed: ["失败", "destructive"],
  unknown: ["无法核对", "warning"],
  stopped: ["已停止", "secondary"],
  interrupted: ["已中断", "warning"],
  exhausted: ["预算耗尽", "warning"],
  paused: ["已暂停", "secondary"],
  blocked: ["受阻", "warning"],
  timeout: ["超时", "warning"],
} as const satisfies Record<string, [string, React.ComponentProps<typeof Badge>["variant"]]>;

const abnormalStatuses = new Set(["failed", "stopped", "interrupted", "exhausted", "paused", "blocked", "timeout"]);
const decimal = /^[1-9]\d*$/;

function ReportStatus({ status }: { status: string }) {
  const [label, variant] = Object.hasOwn(resultBadges, status)
    ? resultBadges[status as keyof typeof resultBadges]
    : resultBadges.unknown;
  return <Badge variant={variant}>{label}</Badge>;
}

function ActivityLink({ task, activity }: { task: string; activity?: string }) {
  if (!activity || !decimal.test(activity)) return null;
  const query = new URLSearchParams({ id: task, tab: "sessions", section: "chat", session: "plan", activity });
  return (
    <Button asChild size="xs" variant="ghost" className="planner-report-source">
      <a href={`/function/tasks/detail?${query}`} target="_blank" rel="noreferrer">
        查看活动 <ArrowUpRight data-icon="inline-end" />
      </a>
    </Button>
  );
}

function DirectionSummary({ summary }: { summary: string }) {
  const [open, setOpen] = React.useState(false);
  const characters = Array.from(summary.replace(/\s+/gu, " ").trim());
  if (characters.length <= 104) return <p className="planner-report-summary">{summary}</p>;
  const preview = characters.slice(0, 104).join("").trimEnd();

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      {!open && <p className="planner-report-summary planner-report-summary-preview">{preview}…</p>}
      <CollapsibleContent>
        <p className="planner-report-summary">{summary}</p>
      </CollapsibleContent>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="xs" className="planner-report-summary-toggle">
          {open ? "收起摘要" : "展开摘要"} <ChevronDown data-icon="inline-end" />
        </Button>
      </CollapsibleTrigger>
    </Collapsible>
  );
}

function ReportSection({
  title,
  count,
  total,
  partial,
  next,
  busy,
  loading,
  onMore,
  children,
}: {
  title: string;
  count: number;
  total?: number;
  partial: boolean;
  next?: number | null;
  busy?: boolean;
  loading?: boolean;
  onMore?: () => void;
  children: React.ReactNode;
}) {
  const heading = React.useId();
  return (
    <section className="planner-report-section" aria-labelledby={heading}>
      <div className="planner-report-section-header">
        <h4 id={heading}>{title}</h4>
        {count > 0 && <span>{total !== undefined && total !== count ? `${count} / ${total} 条` : `${count} 条`}</span>}
      </div>
      {count > 0 && <ul className="planner-report-list">{children}</ul>}
      {count === 0 && !partial && <p className="planner-report-note">本轮无记录</p>}
      {partial && <p className="planner-report-note">部分记录不足，无法核对。</p>}
      {next != null && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="self-start"
          aria-label={`查看更多${title}`}
          aria-busy={loading}
          disabled={busy}
          onClick={onMore}
        >
          {loading ? "读取中…" : "查看更多"}
        </Button>
      )}
    </section>
  );
}

function IntentRows({
  items,
  task,
  kind,
  onIntent,
}: {
  items: ReportItem[];
  task: string;
  kind: "派单" | "纠偏";
  onIntent: (id: number, button: HTMLButtonElement) => void;
}) {
  return items.map((row, index) => {
    const id = row.intent_id;
    const hasIntent = id !== null && Number.isSafeInteger(id) && id > 0;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: One activity can return identical receipts and pagination appends them in order.
      <li key={`${row.activity}:${row.intent_id}:${index}`} className="planner-report-row">
        <div className="planner-report-row-header">
          <div className="planner-report-row-heading">
            {hasIntent ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="planner-report-intent"
                aria-label={`查看意图 #${id}`}
                onClick={(event) => onIntent(id, event.currentTarget)}
              >
                #{id}
              </Button>
            ) : (
              <span>{kind}记录</span>
            )}
            <ReportStatus status={row.status} />
          </div>
          <ActivityLink task={task} activity={row.activity} />
        </div>
        {row.summary?.trim() && <DirectionSummary summary={row.summary} />}
      </li>
    );
  });
}

export function PlannerReport({ task, turn, revision }: { task: string; turn?: string; revision?: string | number }) {
  const [data, setData] = React.useState<PlannerReportData | null>(null);
  const [error, setError] = React.useState("");
  const [retry, setRetry] = React.useState(0);
  const [more, setMore] = React.useState<"dispatch" | "steering" | null>(null);
  const [nodeID, setNodeID] = React.useState<string | null>(null);
  const [visible, setVisible] = React.useState(false);
  const root = React.useRef<HTMLDivElement>(null);
  const heading = React.useId();
  const paging = React.useRef<AbortController | null>(null);
  const opener = React.useRef<HTMLButtonElement | null>(null);

  React.useEffect(() => {
    if (!turn || visible || !root.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
      },
      { rootMargin: "160px" },
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [turn, visible]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry and report revision trigger a fresh read.
  React.useEffect(() => {
    if (!turn || !visible) return;
    const controller = new AbortController();
    setError("");
    setMore(null);
    void api
      .plannerReport(task, turn, {}, controller.signal)
      .then((report) => {
        if (!controller.signal.aborted) setData(report);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("规划报告暂不可读取。");
      });
    return () => {
      controller.abort();
      paging.current?.abort();
    };
  }, [task, turn, revision, retry, visible]);

  async function loadMore(section: "dispatch" | "steering") {
    const offset = data?.[section].next_offset;
    if (!turn || more || offset == null) return;
    const controller = new AbortController();
    paging.current = controller;
    setMore(section);
    setError("");
    try {
      const report = await api.plannerReport(task, turn, { [section]: offset }, controller.signal);
      if (controller.signal.aborted) return;
      setData((current) => {
        if (!current || current[section].next_offset !== offset) return current;
        return {
          ...current,
          [section]: { ...report[section], items: [...current[section].items, ...report[section].items] },
        };
      });
    } catch {
      if (!controller.signal.aborted) setError("续读失败，可再次点击查看更多。");
    } finally {
      if (!controller.signal.aborted) setMore(null);
    }
  }

  function openIntent(id: number, button: HTMLButtonElement) {
    opener.current = button;
    setNodeID(String(id));
  }

  return (
    <Card ref={root} role="region" aria-labelledby={heading} className="planner-report" size="sm">
      <CardHeader>
        <CardTitle className="planner-report-title">
          <ClipboardList aria-hidden="true" />
          <h3 id={heading}>本轮规划报告</h3>
        </CardTitle>
        {data && data.dispatch.total > 0 && (
          <CardDescription>已确认新增 {data.dispatch.created_total} 条意图</CardDescription>
        )}
        {data?.dispatch.rounds_without_intent && (
          <CardDescription>连续 {data.dispatch.rounds_without_intent} 轮未新增意图</CardDescription>
        )}
        {data && abnormalStatuses.has(data.status) && (
          <CardAction>
            <ReportStatus status={data.status} />
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="planner-report-content">
        {!turn && <p className="planner-report-note">历史轮次缺少标识，无法核对。可展开原始回执查看。</p>}
        {turn && !data && !error && (
          <p role="status" className="planner-report-note">
            正在读取规划报告…
          </p>
        )}
        {error && (
          <Alert>
            <AlertDescription className="flex flex-wrap items-center gap-x-2">
              {error}
              {!data && (
                <Button type="button" variant="link" size="xs" onClick={() => setRetry((value) => value + 1)}>
                  重试
                </Button>
              )}
            </AlertDescription>
          </Alert>
        )}
        {data && (
          <>
            <ReportSection
              title="新增意图"
              count={data.dispatch.items.length}
              total={data.dispatch.total}
              partial={data.dispatch.partial}
              next={data.dispatch.next_offset}
              busy={more !== null}
              loading={more === "dispatch"}
              onMore={() => void loadMore("dispatch")}
            >
              <IntentRows items={data.dispatch.items} task={task} kind="派单" onIntent={openIntent} />
            </ReportSection>
            <ReportSection
              title="意图纠偏"
              count={data.steering.items.length}
              total={data.steering.total}
              partial={data.steering.partial}
              next={data.steering.next_offset}
              busy={more !== null}
              loading={more === "steering"}
              onMore={() => void loadMore("steering")}
            >
              <IntentRows items={data.steering.items} task={task} kind="纠偏" onIntent={openIntent} />
            </ReportSection>
            <ReportSection title="本轮操作" count={data.actions.items.length} partial={data.actions.partial}>
              {data.actions.items.map((row) => (
                <li key={`${row.name}:${row.activity}`} className="planner-report-row">
                  <div className="planner-report-row-header">
                    <span className="planner-report-action-name">{row.name}</span>
                    <ActivityLink task={task} activity={row.activity} />
                  </div>
                  <dl className="planner-report-action-stats">
                    <div>
                      <dt>共</dt>
                      <dd>{row.total} 次</dd>
                    </div>
                    <div>
                      <dt>成功</dt>
                      <dd>{row.succeeded}</dd>
                    </div>
                    <div>
                      <dt>失败</dt>
                      <dd>{row.failed}</dd>
                    </div>
                    <div>
                      <dt>待核对</dt>
                      <dd>{row.unknown}</dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ReportSection>
          </>
        )}
      </CardContent>
      <Dialog
        open={nodeID !== null}
        onOpenChange={(open) => {
          if (!open) setNodeID(null);
        }}
      >
        <DialogContent
          className="sm:max-w-2xl"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus();
          }}
        >
          <DialogHeader className="pr-8">
            <DialogTitle>意图 #{nodeID}</DialogTitle>
            <DialogDescription>查看已保存的意图记录。</DialogDescription>
          </DialogHeader>
          {nodeID && <GraphNodeReader taskID={task} nodeID={nodeID} />}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
