"use client";

import * as React from "react";

import { ExplorationGraph } from "@/components/exploration-graph";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api";
import type { Edge, TaskNode } from "@/lib/types";

type LineageResult = { nodes: TaskNode[]; edges: Edge[] } | { error: string };

export function FindingLineageView({ findingId, contextTask, sourceTask }: {
  findingId: string;
  contextTask?: string;
  sourceTask?: string;
}) {
  const [result, setResult] = React.useState<LineageResult | null>(null);
  const [attempt, retry] = React.useReducer((value: number) => value + 1, 0);

  React.useEffect(() => {
    const controller = new AbortController();
    api
      .findingLineage(findingId, contextTask, controller.signal)
      .then((graph) => {
        if (!controller.signal.aborted) setResult(graph);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setResult({ error: error instanceof Error ? error.message : "请稍后重试" });
        }
      });
    return () => controller.abort();
  }, [findingId, contextTask, attempt]);

  if (!result) {
    return (
      <div role="status" className="text-muted-foreground flex min-h-48 items-center justify-center gap-2 text-sm">
        <Spinner />
        正在加载链路图…
      </div>
    );
  }
  if ("error" in result) {
    return (
      <Alert variant="destructive">
        <AlertTitle>链路图加载失败</AlertTitle>
        <AlertDescription>{result.error}</AlertDescription>
        <Button variant="outline" size="sm" className="mt-2 w-fit" onClick={() => { setResult(null); retry(); }}>
          重试
        </Button>
      </Alert>
    );
  }
  if (!result.nodes.length) {
    return <p className="text-muted-foreground p-6 text-sm">该漏洞没有关联的探索节点。</p>;
  }
  return <ExplorationGraph taskId={sourceTask} nodes={result.nodes} edges={result.edges} collapseDigests={false} className="h-[68vh]" />;
}
