"use client";

import * as React from "react";

import Link from "next/link";

import { Search } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api";
import { type MessageSearchHit, type MessageSearchScope, messageSearchURL } from "@/lib/message-search";

function MarkedText({ text, query }: { text: string; query: string }) {
  const start = text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  return start < 0 ? (
    text
  ) : (
    <>
      {text.slice(0, start)}
      <mark>{text.slice(start, start + query.length)}</mark>
      {text.slice(start + query.length)}
    </>
  );
}
function roleLabel(hit: MessageSearchHit) {
  if (hit.source === "conversation") return hit.task_id ? "关联会话" : "独立会话";
  if (hit.session?.startsWith("main:")) return `Main Agent · 会话 ${Number(hit.session.slice(5)) + 1}`;
  if (hit.session === "plan") return "Planner";
  return `Worker #${hit.session?.slice(7)}`;
}
// Empty scan windows are continued automatically, with cancellation between requests.
async function nextMatches(query: string, scope: MessageSearchScope, cursor: string, signal: AbortSignal) {
  let position = cursor;
  for (;;) {
    signal.throwIfAborted();
    const page = await api.messageSearch(query, scope, position, signal);
    if (page.items.length || !page.next_cursor) return page;
    position = page.next_cursor;
  }
}
export function MessageSearch({
  current,
  defaultScope = "current",
  independent = false,
  trigger,
  onNavigate,
}: {
  trigger?: React.ReactElement;
  onNavigate?: () => void;
  current?: MessageSearchScope;
  defaultScope?: "current" | "all";
  independent?: boolean;
}) {
  const [open, setOpen] = React.useState(false),
    [scope, setScope] = React.useState(defaultScope),
    [query, setQuery] = React.useState("");
  const [items, setItems] = React.useState<MessageSearchHit[]>([]),
    [cursor, setCursor] = React.useState(""),
    [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState(""),
    [retry, setRetry] = React.useState(0);
  const input = React.useRef<HTMLInputElement>(null),
    generation = React.useRef(0),
    paging = React.useRef(false),
    pageController = React.useRef<AbortController | null>(null);
  const needle = query.trim(),
    scopeKey = JSON.stringify(scope === "current" && current ? current : independent ? { scope: "independent" } : {});
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry explicitly reissues the same search.
  React.useEffect(() => {
    pageController.current?.abort();
    const key = ++generation.current,
      controller = new AbortController();
    setItems([]);
    setCursor("");
    setError("");
    setBusy(false);
    paging.current = false;
    if (!open || !needle) return;
    setBusy(true);
    const timer = setTimeout(() => {
      void nextMatches(needle, JSON.parse(scopeKey), "", controller.signal)
        .then((page) => {
          if (key === generation.current) {
            setItems(page.items);
            setCursor(page.next_cursor);
          }
        })
        .catch((e) => {
          if (!controller.signal.aborted && key === generation.current) setError(e.message);
        })
        .finally(() => {
          if (key === generation.current) setBusy(false);
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
      pageController.current?.abort();
      ++generation.current;
    };
  }, [open, needle, scopeKey, retry]);
  async function more() {
    if (busy || paging.current || !cursor) return;
    const key = generation.current;
    const controller = new AbortController();
    pageController.current = controller;
    paging.current = true;
    setBusy(true);
    setError("");
    try {
      const page = await nextMatches(needle, JSON.parse(scopeKey), cursor, controller.signal);
      if (key === generation.current) {
        setItems((old) => [...new Map([...old, ...page.items].map((item) => [item.key, item])).values()]);
        setCursor(page.next_cursor);
      }
    } catch (e) {
      if (key === generation.current) setError((e as Error).message);
    } finally {
      if (key === generation.current) {
        paging.current = false;
        setBusy(false);
      }
    }
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {trigger || (
          <Button variant="ghost" size="sm" aria-label="搜索对话消息">
            <Search data-icon="inline-start" />
            <span>搜索消息</span>
          </Button>
        )}
      </DialogTrigger>
      <DialogContent
        className="flex max-h-[85dvh] flex-col sm:max-w-2xl"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          input.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>搜索对话消息</DialogTitle>
          <DialogDescription>搜索已保存的消息正文、思考及工具调用记录；点击结果定位原消息。</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2">
          <Select value={current ? scope : "all"} onValueChange={(v) => setScope(v as "current" | "all")}>
            <SelectTrigger className="w-36" aria-label="消息搜索范围">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="current" disabled={!current}>
                  当前会话
                </SelectItem>
                <SelectItem value="all">{independent ? "全部独立对话" : "全部会话"}</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
          <Input
            ref={input}
            className="min-w-40 flex-1"
            type="search"
            aria-label="消息关键词"
            placeholder="搜索消息内容…"
            value={query}
            maxLength={200}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="min-h-0 overflow-y-auto" aria-busy={busy}>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>
                {error}
                <Button variant="link" onClick={() => (cursor ? void more() : setRetry((n) => n + 1))}>
                  重试搜索
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {!busy && !error && !items.length && (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{needle ? "没有匹配消息" : "输入关键词开始搜索"}</EmptyTitle>
                <EmptyDescription>支持中文和完整历史，不限于当前已加载的消息。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          <ul className="flex flex-col gap-2">
            {items.map((hit) => (
              <li key={hit.key} className="min-w-0 rounded-md border">
                <Link
                  href={messageSearchURL(hit, needle)}
                  prefetch={false}
                  onNavigate={() => {
                    setOpen(false);
                    onNavigate?.();
                  }}
                  className="flex min-w-0 flex-col gap-2 rounded-md p-3 hover:bg-muted focus-visible:outline-ring"
                >
                  <span className="truncate font-medium text-sm">{hit.title || "未命名会话"}</span>
                  <span className="text-muted-foreground text-xs">
                    {roleLabel(hit)} · {new Date(hit.created_at).toLocaleString()} ·{" "}
                    {(
                      {
                        user: "用户消息",
                        text: "回复",
                        assistant: "回复",
                        thinking: "思考",
                        tool_use: "工具调用",
                        tool_result: "工具结果",
                        result: "执行总结",
                        error: "错误",
                        status: "状态",
                        round: "规划轮次",
                      } as Record<string, string>
                    )[hit.kind] || hit.kind}
                  </span>
                  <span className="line-clamp-3 whitespace-pre-wrap break-words text-sm [overflow-wrap:anywhere]">
                    <MarkedText text={hit.snippet} query={needle} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          {busy && (
            <div role="status" className="flex items-center justify-center gap-2 p-4">
              <Spinner />
              搜索中…
            </div>
          )}
          {cursor && (
            <Button variant="outline" className="mt-3 w-full" disabled={busy} onClick={() => void more()}>
              继续搜索更早消息
            </Button>
          )}
        </div>
        <p className="text-muted-foreground text-xs" aria-live="polite">
          {items.length
            ? `已找到 ${items.length} 条${cursor ? "，仍有历史待检索" : ""}`
            : "全部会话包括可访问任务中的 Main Agent、Planner、Worker，以及独立会话。"}
        </p>
      </DialogContent>
    </Dialog>
  );
}
