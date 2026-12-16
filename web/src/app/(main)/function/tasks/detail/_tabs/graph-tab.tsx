"use client";

import * as React from "react";

import { useSearchParams } from "next/navigation";

import { Network, RefreshCw, Search } from "lucide-react";

import { ExplorationGraph } from "@/components/exploration-graph";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useGraphFull } from "@/hooks/use-graph-full";
import { graphBackboneEdges } from "@/lib/graph-backbone";

export function GraphTab({ taskId, active = true }: { taskId: string; active?: boolean }) {
  const focus = useSearchParams().get("node");
  const [input, setInput] = React.useState("");
  const [selected, setSelected] = React.useState<string | null>(null);
  const [focusRequest,requestFocus] = React.useReducer((n:number)=>n+1,0);
  const [searchError, setSearchError] = React.useState("");
  const [refresh, setRefresh] = React.useState(0);
  React.useEffect(() => {
    setInput("");
    setSelected(focus);
    setSearchError("");
  }, [focus,taskId]);
  const { graph, error, busy } = useGraphFull(taskId, active, refresh);
  const backboneCount = React.useMemo(() => (graph ? graphBackboneEdges(graph.nodes, graph.edges).length : 0), [graph]);

  const search = () => {
    const query = input.trim();
    if (!query) {
      setSelected(null);
      setSearchError("");
      return;
    }
    const id = query.replace(/^#/, "");
    const match =
      graph?.nodes.find((node) => node.id === id) ??
      graph?.nodes.find((node) =>
        (node.summary ?? node.payload ?? "").toLocaleLowerCase().includes(query.toLocaleLowerCase()),
      );
    if (match) {
      setSelected(match.id);
      requestFocus();
      setSearchError("");
    } else setSearchError("没有匹配的节点");
  };

  return (
    <section className="overflow-hidden rounded-md border bg-background text-foreground">
      <div className="flex flex-col gap-3 border-b px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <Network className="size-4 shrink-0 text-primary" />
          <h2 className="shrink-0 font-semibold text-sm">探索图</h2>
          {graph && (
            <span className="font-mono text-muted-foreground text-xs tabular-nums">
              {graph.total_nodes} 节点 · {backboneCount} 主链路 ·{" "}
              {graph.edges.filter((edge) => edge.rel !== "covers").length - backboneCount} 其他引用
            </span>
          )}
          {busy && (
            <span role="status" className="text-muted-foreground text-xs">
              读取中…
            </span>
          )}
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <form
            className="flex min-w-0 flex-1 items-center gap-2 lg:w-80 lg:flex-none"
            onSubmit={(event) => {
              event.preventDefault();
              search();
            }}
          >
            <label htmlFor="graph-search" className="sr-only">
              搜索节点摘要或 ID
            </label>
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="graph-search"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                maxLength={256}
                placeholder="搜索节点或 ID"
                className="h-8 bg-card pl-8 text-xs"
              />
            </div>
            <Button type="submit" variant="outline" size="sm" disabled={busy || !graph}>
              查找
            </Button>
          </form>
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  disabled={busy}
                  aria-label="刷新探索图"
                  onClick={() => setRefresh((n) => n + 1)}
                >
                  <RefreshCw className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>刷新探索图</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>
      {graph && selected && !graph.nodes.some(n=>n.id===selected) && (
        <Alert variant="notice" className="m-3 w-auto"><AlertDescription>节点已移除或不在当前任务可见范围内。</AlertDescription></Alert>
      )}
      {searchError && (
        <Alert variant="destructive" className="m-3 w-auto">
          <AlertDescription>{searchError}</AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive" className="m-3 w-auto">
          <AlertDescription>{error}；请刷新探索图。</AlertDescription>
        </Alert>
      )}
      {graph && (
        <ExplorationGraph
          taskId={taskId}
          relationMode="backbone"
          focusNodeId={selected}
          focusRequest={focusRequest}
          nodes={graph.nodes}
          edges={graph.edges}
          className="h-[min(72vh,900px)] min-h-[480px] rounded-none border-0"
        />
      )}
    </section>
  );
}
