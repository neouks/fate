"use client";

import * as React from "react";

import { RefreshCw, Wrench } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { useVisiblePoll } from "@/hooks/use-visible-poll";
import { api } from "@/lib/api";
import { type SessionControlTarget, type SessionTools, sessionControlURL } from "@/lib/session-controls";
import { sessionRequestError } from "@/lib/session-usage";

const roles: Record<string, string> = {
  mainagent: "主 Agent",
  planner: "Planner",
  worker: "Worker",
  auto: "Auto",
  pentest: "渗透测试",
  reporter: "报告撰写",
  goals: "目标拆解",
};

function ToolSnapshot({ target, titleId }: { target: SessionControlTarget; titleId: string }) {
  const url = sessionControlURL(target, "/tools");
  const [data, setData] = React.useState<SessionTools | null>(null);
  const [error, setError] = React.useState("");
  const [revision, refresh] = React.useReducer((n) => n + 1, 0);
  const read = React.useCallback(
    async (signal: AbortSignal) => {
      void revision;
      try {
        const next = await api.sessionTools(url, signal);
        if (!signal.aborted) {
          setData(next);
          setError("");
        }
      } catch (e) {
        if (!signal.aborted) setError(sessionRequestError(e, "工具加载记录"));
      }
    },
    [url, revision],
  );
  useVisiblePoll(read, 3000);
  const labels = { running: "正在运行", last_run: "最近一次运行", not_started: "尚未运行" };
  const descriptions = {
    running: "显示本次运行最近记录的模型工具声明，每 3 秒更新。",
    last_run: "会话已停止，以下是最近一次运行的快照；下次运行将按最新角色配置加载。",
    not_started: "此会话尚无运行记录，运行后显示实际加载的工具。",
  };
  const observedAt = data?.updated_at ?? data?.started_at;
  return (
    <>
      <PopoverHeader>
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle id={titleId}>{data ? (roles[data.role] ?? data.role) : "当前会话"} · 工具加载</PopoverTitle>
          <Button variant="ghost" size="icon-sm" aria-label="刷新工具列表" onClick={refresh}>
            <RefreshCw />
          </Button>
        </div>
        <PopoverDescription>按角色配置加载工具，按需工具由 tool_search 检索后加入。</PopoverDescription>
      </PopoverHeader>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}，可点击刷新重试。</AlertDescription>
        </Alert>
      )}
      {!error && !data && (
        <div role="status" aria-label="读取已加载工具" className="flex flex-col gap-2">
          <Skeleton className="h-5 w-24" />
          <Skeleton className="h-24 w-full" />
        </div>
      )}
      {!error && data && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{labels[data.status]}</Badge>
            {data.recorded && <Badge variant="outline">已加载 {data.active.length}</Badge>}
          </div>
          <PopoverDescription>
            {descriptions[data.status]}
            {observedAt && (
              <span className="block">
                {data.updated_at ? "记录时间" : "运行开始"}：{new Date(observedAt).toLocaleString("zh-CN")}
              </span>
            )}
          </PopoverDescription>
          {!data.recorded ? (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>暂无工具加载记录</EmptyTitle>
                <EmptyDescription>不会用角色授权清单代替实际加载结果。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ScrollArea className="h-[min(20rem,40vh)]">
              <div className="flex flex-col gap-3 pr-3">
                <section aria-label="已加载工具" className="flex flex-col gap-2">
                  <h3 className="font-medium text-sm">已加载工具（{data.active.length}）</h3>
                  {data.active.length ? (
                    <ul className="flex flex-col gap-1">
                      {data.active.map((name) => (
                        <li key={name}>
                          <code className="break-all text-xs">{name}</code>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <Empty>
                      <EmptyHeader>
                        <EmptyTitle>本次记录未加载工具</EmptyTitle>
                      </EmptyHeader>
                    </Empty>
                  )}
                </section>
                {!!data.deferred.length && (
                  <section aria-label="按需工具" className="flex flex-col gap-2">
                    <h3 className="font-medium text-sm">按需工具 · 未加载（{data.deferred.length}）</h3>
                    <ul className="flex flex-col gap-1">
                      {data.deferred.map((name) => (
                        <li key={name}>
                          <code className="break-all text-xs">{name}</code>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </div>
            </ScrollArea>
          )}
        </>
      )}
    </>
  );
}

export function SessionToolsControl({ target }: { target: SessionControlTarget }) {
  const titleId = React.useId();
  const [open, setOpen] = React.useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="pi-composer-control"
          aria-label="查看已加载工具"
          title="查看当前会话的实际工具加载记录"
        >
          <Wrench data-icon="inline-start" />
          工具
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={6}
        className="w-96 max-w-[calc(100vw-2rem)]"
        aria-labelledby={titleId}
      >
        {open && <ToolSnapshot target={target} titleId={titleId} />}
      </PopoverContent>
    </Popover>
  );
}
