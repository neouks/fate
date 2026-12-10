"use client";

import * as React from "react";

import Link from "next/link";

import { History, RefreshCw } from "lucide-react";

import { CallContextHint } from "@/components/call-context-hint";
import { SettingsPanelDialog as Dialog } from "@/components/system-settings/panel-scope";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { http } from "@/lib/api";

type Target = { kind: "tools" | "mcp"; key: string | number; name: string };
type Call = {
  id: string;
  name: string;
  source: string;
  ts: string | null;
  agent: string | null;
  task_id: number | null;
  conversation_id: number | null;
  task_name: string | null;
  conversation_title: string | null;
  intent_id: number | null;
  outcome: string;
  duration_ms: number | null;
  input_ref: string | null;
  output_ref: string | null;
  test_detail: boolean;
};
type Page = { items: Call[]; total: number; page: number; size: number };
type Content = {
  detail: string;
  offset: number;
  next_offset: number;
  total_chars: number;
  has_more: boolean;
  version: string;
};
const statuses: Record<string, string> = { succeeded: "成功", failed: "失败", pending: "进行中", unknown: "结果未知" };
const sources: Record<string, string> = {
  activity: "Agent 调用",
  native: "Agent 调用",
  test: "手工测试",
  direct: "直接调用",
  command: "命令路径调用",
  historical_command: "历史命令路径调用",
  bash: "Bash 路径调用",
  shell_open: "终端路径调用",
  historical_direct: "历史直接调用",
  historical_bash: "历史 Bash 调用",
  legacy: "旧版记录",
};
const base = (target: Target) => `/${target.kind}/${encodeURIComponent(String(target.key))}/call-history`;
function CallContent({ url, call, part }: { url: string; call: Call; part: "input" | "output" }) {
  const [data, setData] = React.useState<Content | null>(null),
    [error, setError] = React.useState("");
  const [loading, setLoading] = React.useState(false),
    [offset, setOffset] = React.useState(0);
  const [retry, setRetry] = React.useState(0);
  const version = React.useRef<string | undefined>(undefined);
  const available = call.test_detail || !!(part === "input" ? call.input_ref : call.output_ref);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry reloads the selected content page.
  React.useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const query = new URLSearchParams({ call: call.id, part, offset: String(offset) });
    if (offset && version.current) query.set("version", version.current);
    http<Content>(`${url}/content?${query}`, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return;
        version.current = value.version;
        setData(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [url, call.id, part, offset, available, retry]);
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h4 className="font-medium text-sm">{part === "input" ? "调用参数" : "返回结果"}</h4>
      {!available && <p className="text-muted-foreground text-xs">原文未记录、已清理或当前不可访问。</p>}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>
            {error}
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setOffset(0);
                version.current = undefined;
                setRetry((n) => n + 1);
              }}
            >
              重新读取
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {loading && <Skeleton className="h-20 w-full" />}
      {!loading && !error && data && (
        <>
          <Textarea
            readOnly
            aria-label={part === "input" ? "调用参数原文" : "返回结果原文"}
            value={formatContent(data)}
            className="max-h-80 min-h-40 resize-y font-mono text-xs"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground text-xs">
            <span>
              {data.offset}–{data.next_offset} / {data.total_chars} 字符
            </span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!offset}
                onClick={() => setOffset(Math.max(0, offset - 8192))}
              >
                上一段
              </Button>
              <Button variant="outline" size="sm" disabled={!data.has_more} onClick={() => setOffset(data.next_offset)}>
                下一段
              </Button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
function formatContent(data: Content) {
  if (!data.offset && !data.has_more) {
    try {
      return JSON.stringify(JSON.parse(data.detail), null, 2);
    } catch {
      /* Plain tool output remains verbatim. */
    }
  }
  return data.detail || "（空内容）";
}
export function ToolCallHistory({ target }: { target: Target }) {
  const [page, setPage] = React.useState(1),
    [search, setSearch] = React.useState(""),
    [query, setQuery] = React.useState("");
  const [status, setStatus] = React.useState("all"),
    [refresh, setRefresh] = React.useState(0);
  const [data, setData] = React.useState<Page | null>(null),
    [error, setError] = React.useState("");
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const url = base(target);
  React.useEffect(() => {
    const timer = setTimeout(() => {
      setPage(1);
      setQuery(search);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh explicitly reloads current history.
  React.useEffect(() => {
    const controller = new AbortController();
    setData(null);
    setError("");
    setExpanded(null);
    http<Page>(
      `${url}?${new URLSearchParams({ page: String(page), q: query, status: status === "all" ? "" : status })}`,
      { signal: controller.signal },
    )
      .then((value) => {
        if (!controller.signal.aborted) setData(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [url, page, query, status, refresh]);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="text-muted-foreground text-xs">
        按实际调用去重，记录时间、调用方、任务与结果；展开后按需读取参数和返回值。历史缺失或已清理的原文会标注。
        {target.kind === "tools"
          ? "自定义工具包含已登记工具的手工测试与可识别命令路径调用。"
          : "MCP 连接测试与工具目录搜索不计入。"}
      </p>
      <div className="flex flex-wrap gap-2">
        <Input
          aria-label="搜索调用历史"
          className="min-w-40 flex-1"
          placeholder="搜索工具、Agent、任务或会话编号"
          maxLength={200}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Select
          value={status}
          onValueChange={(value) => {
            setStatus(value);
            setPage(1);
          }}
        >
          <SelectTrigger aria-label="调用结果筛选" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem value="all">全部结果</SelectItem>
              {Object.entries(statuses).map(([key, label]) => (
                <SelectItem key={key} value={key}>
                  {label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <Button variant="outline" size="icon" aria-label="刷新调用历史" onClick={() => setRefresh((n) => n + 1)}>
          <RefreshCw />
        </Button>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {!data && !error && <Skeleton className="h-40 w-full" />}
      {data && (
        <>
          <p className="text-muted-foreground text-sm">共 {data.total} 次调用</p>
          {!data.items.length && <p className="py-8 text-center text-muted-foreground text-sm">暂无匹配的调用记录</p>}
          <div className="flex flex-col gap-3">
            {data.items.map((call) => (
              <article key={call.id} className="min-w-0 rounded-md border">
                <button
                  type="button"
                  aria-expanded={expanded === call.id}
                  onClick={() => setExpanded(expanded === call.id ? null : call.id)}
                  className="flex w-full flex-col gap-2 rounded-md p-4 text-left hover:bg-muted/50 focus-visible:outline-ring"
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <code className="break-all text-sm">{call.name}</code>
                    <Badge variant="outline">{statuses[call.outcome] ?? "结果未知"}</Badge>
                    <span className="text-muted-foreground text-xs">
                      {call.duration_ms == null ? "" : `${call.duration_ms} ms`}
                    </span>
                    <span className="ml-auto text-muted-foreground text-xs">
                      {expanded === call.id ? "收起明细" : "查看明细"}
                    </span>
                  </span>
                  <span className="flex flex-wrap gap-2 text-muted-foreground text-xs">
                    <time>{call.ts ? new Date(call.ts).toLocaleString() : "时间未记录"}</time>
                    <span>{call.agent || (call.source === "test" ? "手工测试" : "调用方未记录")}</span>
                    <span>{sources[call.source] ?? call.source}</span>
                  </span>
                  <CallContextHint call={call}>
                    <span className="text-muted-foreground text-xs">
                      任务 {call.task_id ? `#${call.task_id}` : "—"} · 会话{" "}
                      {call.conversation_id ? `#${call.conversation_id}` : "—"} · 意图{" "}
                      {call.intent_id ? `#${call.intent_id}` : "—"}
                    </span>
                  </CallContextHint>
                </button>
                {expanded === call.id && (
                  <div className="flex flex-col gap-4 border-t p-4">
                    {call.task_id && (
                      <CallContextHint call={call}>
                        <Link
                          className="text-sm underline underline-offset-4"
                          href={`/function/tasks/detail?id=${call.task_id}`}
                        >
                          查看任务 #{call.task_id}
                        </Link>
                      </CallContextHint>
                    )}
                    <CallContent url={url} call={call} part="input" />
                    <CallContent url={url} call={call} part="output" />
                  </div>
                )}
              </article>
            ))}
          </div>
          <div className="flex items-center justify-end gap-3">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>
              上一页
            </Button>
            <span className="text-muted-foreground text-xs">
              {page} / {Math.max(1, Math.ceil(data.total / data.size))}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={page * data.size >= data.total}
              onClick={() => setPage((n) => n + 1)}
            >
              下一页
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
export function ToolCallHistoryButton({ target, count }: { target: Target; count?: number }) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        <History data-icon="inline-start" />
        调用 {count ?? "未记录"} · 查看历史
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[90dvh] flex-col sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle>{target.name} · 调用历史</DialogTitle>
            <DialogDescription>查看逐次调用记录、参数与执行结果。</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 overflow-y-auto">
            <ToolCallHistory key={`${target.kind}:${target.key}`} target={target} />
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
