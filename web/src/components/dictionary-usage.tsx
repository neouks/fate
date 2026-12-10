"use client";
import * as React from "react";

import Link from "next/link";

import { RefreshCw } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { http } from "@/lib/api";

interface Usage {
  stats: { calls: number; tasks: number; conversations: number; succeeded: number; failed: number };
  items: {
    call_id: string;
    ts: string;
    agent_key: string;
    task_id: number | null;
    conversation_id: number | null;
    intent_id: number | null;
    outcome: string;
  }[];
  page: number;
  size: number;
}
const outcomes: Record<string, string> = { succeeded: "成功", failed: "失败", pending: "进行中", unknown: "结果未知" };
export function DictionaryUsage({ id }: { id: number }) {
  const [page, setPage] = React.useState(1),
    [outcome, setOutcome] = React.useState("all"),
    [agent, setAgent] = React.useState("");
  const [query, setQuery] = React.useState(""),
    [refresh, setRefresh] = React.useState(0);
  const [data, setData] = React.useState<Usage | null>(null),
    [error, setError] = React.useState("");
  React.useEffect(() => {
    const timer = setTimeout(() => {
      setPage(1);
      setQuery(agent);
    }, 300);
    return () => clearTimeout(timer);
  }, [agent]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh explicitly reloads the current page.
  React.useEffect(() => {
    const controller = new AbortController();
    setData(null);
    setError("");
    http<Usage>(
      `/dictionaries/${id}/usage?${new URLSearchParams({ page: String(page), outcome: outcome === "all" ? "" : outcome, agent: query })}`,
      { signal: controller.signal },
    )
      .then((value) => {
        if (!controller.signal.aborted) setData(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [id, page, outcome, query, refresh]);
  return (
    <div className="flex flex-col gap-4 py-2">
      <p className="text-muted-foreground text-xs">
        记录 Agent 通过 dictionary_lookup
        读取此字典条目的尝试，按原生调用去重，含失败与被拒绝的调用。目录浏览、人工编辑与导出不计入；启用前的引用不补录。
      </p>
      <div className="flex flex-wrap gap-2">
        <Input
          aria-label="搜索引用 Agent"
          placeholder="搜索 Agent"
          maxLength={120}
          value={agent}
          onChange={(e) => setAgent(e.target.value)}
          className="max-w-56"
        />
        <Select
          value={outcome}
          onValueChange={(value) => {
            setOutcome(value);
            setPage(1);
          }}
        >
          <SelectTrigger aria-label="引用结果" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem value="all">全部结果</SelectItem>
              {Object.entries(outcomes).map(([key, label]) => (
                <SelectItem key={key} value={key}>
                  {label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <Button variant="outline" size="icon" aria-label="刷新引用记录" onClick={() => setRefresh((n) => n + 1)}>
          <RefreshCw />
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      {!error && !data && <p className="text-muted-foreground text-sm">加载中…</p>}
      {!error && data && (
        <>
          <p className="text-muted-foreground text-sm">
            {data.stats.calls} 次引用 · {data.stats.tasks} 个任务 · {data.stats.conversations} 个对话 · 成功{" "}
            {data.stats.succeeded} / 失败 {data.stats.failed}
          </p>
          <div className="overflow-hidden rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>时间</TableHead>
                  <TableHead>Agent</TableHead>
                  <TableHead>任务 / 对话</TableHead>
                  <TableHead>意图</TableHead>
                  <TableHead>结果</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {!data.items.length ? (
                  <TableRow>
                    <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                      暂无匹配的引用记录
                    </TableCell>
                  </TableRow>
                ) : (
                  data.items.map((call) => (
                    <TableRow key={call.call_id}>
                      <TableCell className="whitespace-nowrap">{new Date(call.ts).toLocaleString()}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{call.agent_key || "未知 Agent"}</Badge>
                      </TableCell>
                      <TableCell>
                        {call.task_id && (
                          <Link
                            className="underline underline-offset-4"
                            href={`/function/tasks/detail?id=${call.task_id}`}
                          >
                            任务 #{call.task_id}
                          </Link>
                        )}
                        {!call.task_id && (call.conversation_id ? `对话 #${call.conversation_id}` : "—")}
                      </TableCell>
                      <TableCell>{call.intent_id ?? "—"}</TableCell>
                      <TableCell>{outcomes[call.outcome] ?? "结果未知"}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          <div className="flex items-center justify-end gap-3">
            <Button variant="outline" size="sm" disabled={page === 1} onClick={() => setPage((n) => n - 1)}>
              上一页
            </Button>
            <span className="text-muted-foreground text-xs">
              {page} / {Math.max(1, Math.ceil(data.stats.calls / data.size))}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={page * data.size >= data.stats.calls}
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
