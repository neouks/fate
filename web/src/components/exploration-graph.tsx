"use client";
"use no memo";

import * as React from "react";

import Link from "next/link";

import {
  BaseEdge,
  type EdgeProps,
  getBezierPath,
  getSmoothStepPath,
  Handle,
  MarkerType,
  MiniMap,
  type NodeProps,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  type Edge as RFEdge,
  type Node as RFNode,
  useNodesState,
  useReactFlow,
} from "@xyflow/react";

import { GraphDataView } from "@/components/graph-data-view";
import { GraphNodeReader } from "@/components/graph-node-reader";
import { api } from "@/lib/api";
import type { Asset } from "@/lib/types";
import "@xyflow/react/dist/style.css";

import {
  Bug,
  Compass,
  Copy,
  Flag,
  FlaskConical,
  Layers,
  Lightbulb,
  type LucideIcon,
  Maximize2,
  Network,
  Target,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { graphBackboneEdges } from "@/lib/graph-backbone";
import { statusMeta } from "@/lib/status";
import type { Edge, ExploreKind, TaskNode } from "@/lib/types";
import { cn, copyText } from "@/lib/utils";

export const relLabel: Record<string, string> = {
  spawns: "派生",
  derived_from: "意图链",
  yields: "产出",
  proves: "证明",
  covers: "压缩覆盖",
};

export const relColor: Record<string, string> = {
  spawns: "var(--graph-goal)",
  derived_from: "var(--graph-intent)",
  yields: "var(--graph-fact)",
  proves: "var(--graph-finding)",
};

type TypeMeta = {
  label: string;
  icon: LucideIcon;
  hex: string;
};

const typeMeta: Record<ExploreKind, TypeMeta> = {
  task: {
    label: "根任务",
    icon: Flag,
    hex: "var(--foreground)",
  },
  begin: {
    label: "起点",
    icon: Flag,
    hex: "var(--foreground)",
  },
  goal: {
    label: "目标",
    icon: Target,
    hex: "var(--graph-goal)",
  },
  hint: {
    label: "提示",
    icon: Lightbulb,
    hex: "color-mix(in oklch, var(--chart-4) 60%, var(--foreground))",
  },
  intent: {
    label: "意图",
    icon: Compass,
    hex: "var(--graph-intent)",
  },
  fact: {
    label: "事实",
    icon: FlaskConical,
    hex: "var(--graph-fact)",
  },
  finding: {
    label: "漏洞",
    icon: Bug,
    hex: "var(--graph-finding)",
  },
  digest: {
    label: "压缩",
    icon: Layers,
    hex: "color-mix(in oklch, var(--chart-5) 60%, var(--foreground))",
  },
};

// The task root is an origin fact (kind='fact', state='origin'); render it as "起点".
function viewKind(n: TaskNode): ExploreKind {
  return n.type === "fact" && n.state === "origin" ? "begin" : n.type;
}

const summaryFields: Record<ExploreKind, string[]> = {
  task: ["summary", "description"],
  begin: ["summary", "description"],
  goal: ["text"],
  hint: [],
  intent: ["summary"],
  fact: ["summary"],
  finding: ["name", "summary"],
  digest: ["body"],
};

function nodeSummary(n: TaskNode): string {
  if (n.summary !== undefined) return n.summary;
  const raw = n.payload ?? "";
  const fields = summaryFields[viewKind(n)] ?? [];
  if (fields.length && raw.trim()) {
    try {
      const obj: unknown = JSON.parse(raw);
      if (obj && typeof obj === "object") {
        for (const f of fields) {
          const v = (obj as Record<string, unknown>)[f];
          if (typeof v === "string" && v.trim()) return v;
        }
      }
    } catch {
      /* 非 JSON：原样显示 */
    }
  }
  return raw;
}

// digestMemberIds reads the fact/intent ids a digest folds from its payload
// (member_ids.{facts,intents}); ids are numbers in JSON, node ids are strings.
function digestMemberIds(n: TaskNode): string[] {
  if (n.type !== "digest" || !n.payload) return [];
  try {
    const p = JSON.parse(n.payload) as {
      member_ids?: { facts?: Array<string | number>; intents?: Array<string | number> };
    };
    return [...(p.member_ids?.facts ?? []), ...(p.member_ids?.intents ?? [])].map(String);
  } catch {
    return [];
  }
}

const NODE_WIDTH = 280;
const NODE_HEIGHT = 76;
const COL_W = NODE_WIDTH + 128;
const ROW_H = NODE_HEIGHT + 38;
const AUXILIARY_GAP = ROW_H * 3;
const EDGE_OPACITY = 0.58;
const DIM_EDGE_OPACITY = 0.07;

type ExploreNodeData = { node: TaskNode; focus?: "active" | "related" | "dimmed" };
type ExploreRFNode = RFNode<ExploreNodeData, "explore">;
type ExploreRFEdge = RFEdge<
  { sourceOffset?: number; flowing: boolean; color: string; relationLabel?: string },
  "explore"
>;

function intentStateColor(state: string): string {
  if (state === "done") return "var(--status-success)";
  if (state === "running") return "var(--status-info)";
  if (state === "blocked") return "var(--destructive)";
  if (state === "paused" || state === "exhausted") return "var(--status-warning)";
  return "var(--muted-foreground)";
}

function pushMap(m: Map<string, string[]>, k: string, v: string) {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
}

// computeLayout auto-layers nodes by longest path along edges (cycle-safe DFS
// break + barycenter ordering), so origin → … → finding reads left-to-right.
function computeLayout(nodes: TaskNode[], edges: Edge[]): Map<string, { x: number; y: number }> {
  const order = nodes.map((n) => n.id);
  const idset = new Set(order);
  const valid = edges.filter((e) => idset.has(e.src) && idset.has(e.dst));
  const key = (s: string, d: string) => `${s}->${d}`;

  const out = new Map<string, string[]>();
  for (const e of valid) pushMap(out, e.src, e.dst);

  const seen = new Map<string, 0 | 1 | 2>();
  const back = new Set<string>();
  for (const root of order) {
    if ((seen.get(root) ?? 0) !== 0) continue;
    const stack: Array<{ u: string; i: number }> = [{ u: root, i: 0 }];
    seen.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const nbrs = out.get(top.u) ?? [];
      if (top.i >= nbrs.length) {
        seen.set(top.u, 2);
        stack.pop();
        continue;
      }
      const v = nbrs[top.i++];
      const s = seen.get(v) ?? 0;
      if (s === 1) back.add(key(top.u, v));
      else if (s === 0) {
        seen.set(v, 1);
        stack.push({ u: v, i: 0 });
      }
    }
  }

  const dagSucc = new Map<string, string[]>();
  const indeg = new Map<string, number>(order.map((id) => [id, 0]));
  for (const e of valid) {
    if (back.has(key(e.src, e.dst))) continue;
    pushMap(dagSucc, e.src, e.dst);
    indeg.set(e.dst, (indeg.get(e.dst) ?? 0) + 1);
  }
  const layer = new Map<string, number>(order.map((id) => [id, 0]));
  const queue = order.filter((id) => (indeg.get(id) ?? 0) === 0);
  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi];
    for (const v of dagSucc.get(u) ?? []) {
      layer.set(v, Math.max(layer.get(v) ?? 0, (layer.get(u) ?? 0) + 1));
      const d = (indeg.get(v) ?? 0) - 1;
      indeg.set(v, d);
      if (d === 0) queue.push(v);
    }
  }

  const maxLayer = Math.max(0, ...layer.values());
  const columns: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of order) columns[layer.get(id) ?? 0].push(id);

  const colIndexOf = new Map<string, number>();
  columns.forEach((ids, c) => {
    ids.forEach((id) => {
      colIndexOf.set(id, c);
    });
  });
  const neighbors = new Map<string, string[]>();
  for (const e of valid) {
    const cs = colIndexOf.get(e.src);
    const cd = colIndexOf.get(e.dst);
    if (cs === undefined || cd === undefined || Math.abs(cs - cd) !== 1) continue;
    pushMap(neighbors, e.src, e.dst);
    pushMap(neighbors, e.dst, e.src);
  }
  const sweep = (dir: 1 | -1) => {
    const start = dir === 1 ? 1 : columns.length - 2;
    const end = dir === 1 ? columns.length : -1;
    for (let c = start; c !== end; c += dir) {
      const ref = c - dir;
      const refIndex = new Map(columns[ref].map((id, i) => [id, i]));
      const scored = columns[c].map((id, i) => {
        const ns = (neighbors.get(id) ?? [])
          .map((nid) => refIndex.get(nid))
          .filter((v): v is number => v !== undefined);
        const bary = ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : i;
        return { id, bary, i };
      });
      scored.sort((a, b) => a.bary - b.bary || a.i - b.i);
      columns[c] = scored.map((s) => s.id);
    }
  };
  for (let iter = 0; iter < 4; iter++) {
    sweep(1);
    sweep(-1);
  }

  const maxCount = Math.max(1, ...columns.map((c) => c.length));
  const midline = ((maxCount - 1) * ROW_H) / 2;
  const pos = new Map<string, { x: number; y: number }>();
  columns.forEach((ids, c) => {
    const startY = midline - ((ids.length - 1) * ROW_H) / 2;
    ids.forEach((id, i) => {
      pos.set(id, { x: c * COL_W, y: startY + i * ROW_H });
    });
  });
  return pos;
}

function ExploreNode({ data, selected }: NodeProps<ExploreRFNode>) {
  const n = data.node;
  const kind = viewKind(n);
  const meta = typeMeta[kind] ?? typeMeta.intent;
  const focus = data.focus;
  const isLive = !n.inherited && n.type === "intent" && n.state === "running";
  const summary = nodeSummary(n) || meta.label;
  const state = n.type === "intent" ? statusMeta("intent", n.state) : null;
  let borderColor = `color-mix(in oklch, var(--border) 35%, ${meta.hex} 65%)`;
  if (isLive) borderColor = "var(--destructive)";
  if (focus === "active" || focus === "related") borderColor = meta.hex;
  if (selected) borderColor = "var(--primary)";
  let fill = 10;
  if (focus === "related") fill = 22;
  if (focus === "active") fill = 34;

  return (
    <div
      className={cn(
        "group relative flex cursor-pointer items-center gap-3 rounded-md border px-3 shadow-sm transition-[border-color,background-color,box-shadow,opacity] duration-200 hover:shadow-md",
        selected && "ring-2 ring-primary/35",
        isLive && !selected && "ring-1 ring-destructive/35",
        focus === "dimmed" && "opacity-30",
      )}
      data-kind={kind}
      data-focus={focus}
      style={{
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        borderColor,
        backgroundColor: `color-mix(in oklch, var(--card) ${100 - fill}%, ${meta.hex} ${fill}%)`,
        boxShadow:
          focus === "active"
            ? `0 0 0 2px color-mix(in oklch, ${meta.hex} 35%, transparent), 0 0 18px color-mix(in oklch, ${meta.hex} 30%, transparent)`
            : undefined,
      }}
      title={`${meta.label} #${n.id} · ${summary}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!size-1 !border-0 !bg-muted-foreground opacity-0 group-hover:opacity-100"
      />
      <span className="relative flex size-7 shrink-0 items-center justify-center">
        <span className="absolute size-6 rounded-full border opacity-50" style={{ borderColor: meta.hex }} />
        <span
          className={cn("size-2 rounded-full", isLive && "animate-pulse")}
          style={{ backgroundColor: isLive ? "var(--destructive)" : meta.hex, boxShadow: `0 0 8px ${meta.hex}` }}
        />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-foreground text-sm leading-5">
          <span className="font-medium">{meta.label}</span>
          <span className="font-mono text-muted-foreground text-xs tabular-nums">#{n.id}</span>
          {state && (
            <span
              className="ml-auto flex shrink-0 items-center gap-1 font-medium text-xs"
              style={{ color: intentStateColor(n.state) }}
            >
              <span className="size-1.5 rounded-full bg-current" />
              {state.label}
            </span>
          )}
        </div>
        <div className="line-clamp-2 break-all text-muted-foreground text-xs leading-4">{summary}</div>
      </div>
      <Handle type="source" position={Position.Right} className="!size-1 !border-0 opacity-0" />
    </div>
  );
}

const nodeTypes = { explore: ExploreNode };

function ExploreEdge({
  id,
  data,
  sourceX,
  sourceY,
  sourcePosition,
  targetX,
  targetY,
  targetPosition,
  markerEnd,
  style,
}: EdgeProps<ExploreRFEdge>) {
  const points = { sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition };
  const gap = targetX - sourceX;
  const [path, labelX, labelY] =
    gap > 28 && gap < NODE_WIDTH
      ? getBezierPath({ ...points, sourceY: sourceY + (data?.sourceOffset ?? 0) })
      : getSmoothStepPath({ ...points, borderRadius: 10, offset: 14 });
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={style}
        interactionWidth={12}
        label={data?.relationLabel}
        labelX={labelX}
        labelY={labelY}
        labelStyle={{ fill: data?.color, fontSize: 12, fontWeight: 600, pointerEvents: "none" }}
        labelBgStyle={{ fill: "var(--card)", stroke: "var(--border)", pointerEvents: "none" }}
        labelBgBorderRadius={4}
      />
      {data?.flowing && (
        <path
          className="graph-edge-flow"
          d={path}
          fill="none"
          stroke={`color-mix(in oklch, ${data.color} 38%, var(--background))`}
        />
      )}
    </>
  );
}

const edgeTypes = { explore: ExploreEdge };

// Keep the exits in the same vertical order as their destinations.
function edgeSourceOffsets(nodes: ExploreRFNode[], edges: Edge[]) {
  const positions = new Map(nodes.map((node) => [node.id, node.position]));
  const outgoing = new Map<string, { index: number; targetY: number }[]>();
  edges.forEach((edge, index) => {
    const source = positions.get(edge.src);
    const target = positions.get(edge.dst);
    if (!source || !target) return;
    const gap = target.x - source.x - NODE_WIDTH;
    if (gap <= 32 || gap >= NODE_WIDTH) return;
    const branch = { index, targetY: target.y };
    const group = outgoing.get(edge.src);
    if (group) group.push(branch);
    else outgoing.set(edge.src, [branch]);
  });

  const offsets = new Map<number, number>();
  for (const group of outgoing.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.targetY - b.targetY);
    const span = Math.min(NODE_HEIGHT - 26, (group.length - 1) * 10);
    group.forEach(({ index }, rank) => {
      offsets.set(index, span * (rank / (group.length - 1) - 0.5));
    });
  }
  return offsets;
}

function GraphControls() {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const actions = [
    { label: "放大", icon: ZoomIn, run: () => void zoomIn() },
    { label: "缩小", icon: ZoomOut, run: () => void zoomOut() },
    { label: "查看全图", icon: Maximize2, run: () => void fitView({ padding: 0.12, duration: 250 }) },
  ];
  return (
    <Panel position="bottom-left" className="!m-3">
      <TooltipProvider delayDuration={200}>
        <div className="flex gap-0.5 rounded-md border border-border bg-card/95 p-1 shadow-sm backdrop-blur-sm">
          {actions.map(({ label, icon: Icon, run }) => (
            <Tooltip key={label}>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={label} onClick={run}>
                  <Icon className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{label}</TooltipContent>
            </Tooltip>
          ))}
        </div>
      </TooltipProvider>
    </Panel>
  );
}

function traceHoverLinks(nodeId: string, edges: Edge[]) {
  const nodeIds = new Set([nodeId]);
  const edgeIndexes = new Set<number>();
  for (const direction of ["upstream", "downstream"] as const) {
    let frontier = new Set([nodeId]);
    const maxDepth = direction === "upstream" ? edges.length : 2;
    for (let depth = 0; depth < maxDepth && frontier.size; depth++) {
      const next = new Set<string>();
      edges.forEach((edge, index) => {
        const from = direction === "upstream" ? edge.dst : edge.src;
        const to = direction === "upstream" ? edge.src : edge.dst;
        if (!frontier.has(from)) return;
        edgeIndexes.add(index);
        if (!nodeIds.has(to)) next.add(to);
        nodeIds.add(to);
      });
      frontier = next;
    }
  }
  return { nodeIds, edgeIndexes };
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-1.5 text-sm">
      <span className="w-14 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 break-words text-foreground">{children}</span>
    </div>
  );
}

function NodeDetailSheet({
  taskId,
  node,
  nodesById,
  edges,
  onSelect,
  onOpenChange,
}: {
  taskId?: string;
  node: TaskNode | null;
  nodesById: Map<string, TaskNode>;
  edges: Edge[];
  onSelect: (n: TaskNode) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const [copied, setCopied] = React.useState(false);
  const [expandedRelationsFor, setExpandedRelationsFor] = React.useState<string | null>(null);
  const [assets, setAssets] = React.useState<Asset[]>([]);
  const [assetsError, setAssetsError] = React.useState("");
  const [assetsTotal, setAssetsTotal] = React.useState(0),
    [assetsNext, setAssetsNext] = React.useState<number>(),
    [loadingAssets, setLoadingAssets] = React.useState(false);
  const currentNode = React.useRef(node?.id);
  currentNode.current = node?.id;
  const nodeId = node?.id;
  const payloadPreview = node?.payload_preview;
  React.useEffect(() => {
    setAssets([]);
    setAssetsError("");
    setAssetsTotal(0);
    setAssetsNext(undefined);
    if (!taskId || !nodeId || payloadPreview) return;
    const abort = new AbortController();
    api
      .explorationNodeDetail(taskId, nodeId, 0, 0, abort.signal)
      .then((r) => {
        setAssets(r.assets ?? []);
        setAssetsTotal(r.assets_total ?? 0);
        setAssetsNext(r.assets_next_offset);
      })
      .catch((error) => {
        if (!abort.signal.aborted) setAssetsError(String(error));
      });
    return () => abort.abort();
  }, [taskId, nodeId, payloadPreview]);
  const meta = node ? (typeMeta[viewKind(node)] ?? typeMeta.intent) : null;
  const Icon = meta?.icon;
  const raw = node ? JSON.stringify(node, null, 2) : "";
  const memberIds = node ? digestMemberIds(node) : [];
  const members = memberIds.map((id) => nodesById.get(id)).filter((m): m is TaskNode => !!m);
  const relations = node ? edges.filter((edge) => edge.src === node.id || edge.dst === node.id) : [];
  const expandedRelations = expandedRelationsFor === node?.id;
  const visibleRelations = expandedRelations ? relations : relations.slice(0, 8);

  const copy = () => {
    void copyText(raw).then((ok) => {
      setCopied(ok);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <Sheet open={node !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="graph-node-sheet flex w-full min-w-0 flex-col gap-0 overflow-hidden p-0 data-[side=right]:sm:max-w-3xl">
        {node && meta && Icon && (
          <>
            <SheetHeader className="border-b p-4">
              <SheetDescription className="sr-only">节点属性、直接关系、关联资产及原始数据</SheetDescription>
              <div className="flex items-center gap-2.5 pr-8">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/40">
                  <Icon className="size-4" style={{ color: meta.hex }} />
                </span>
                <div className="min-w-0">
                  <SheetTitle className="leading-tight">{meta.label}</SheetTitle>
                  <span className="font-mono text-muted-foreground text-xs">{node.id}</span>
                </div>
                {node.inherited && node.source_task_id && (
                  <Badge variant="outline" className="ml-auto shrink-0">
                    来源任务 #{node.source_task_id} · 只读
                  </Badge>
                )}
              </div>
            </SheetHeader>

            <div className="graph-node-scroll" role="region" aria-label="节点详情内容" tabIndex={0}>
              <div className="flex w-full min-w-0 flex-col gap-5">
                <section>
                  <h4 className="mb-1 font-medium text-muted-foreground text-xs">属性</h4>
                  <DetailRow label="类型">{meta.label}</DetailRow>
                  <DetailRow label="状态">
                    {node.type === "goal" || node.type === "intent" ? (
                      <StatusBadge
                        domain={node.type === "goal" ? "goal" : "intent"}
                        value={node.state}
                        dot
                        className="px-1.5 py-0 text-[10px]"
                      />
                    ) : (
                      <span className="font-mono text-xs">{node.state}</span>
                    )}
                  </DetailRow>
                  <DetailRow label="优先级">
                    <span className="tabular-nums">{node.priority}</span>
                  </DetailRow>
                  <DetailRow label="来源">
                    <span className="font-mono text-xs">{node.origin}</span>
                  </DetailRow>
                  {node.inherited && node.source_task_id && (
                    <DetailRow label="来源任务">
                      <span className="font-mono text-xs">#{node.source_task_id}（继承，只读）</span>
                    </DetailRow>
                  )}
                  <DetailRow label="时间">{new Date(node.ts).toLocaleString("zh-CN")}</DetailRow>
                </section>

                {relations.length > 0 && (
                  <section className="border-t pt-3">
                    <h4 className="mb-1.5 font-medium text-muted-foreground text-xs">直接关系（{relations.length}）</h4>
                    <div className="flex flex-col">
                      {visibleRelations.map((edge, index) => {
                        const outgoing = edge.src === node.id;
                        const peer = nodesById.get(outgoing ? edge.dst : edge.src);
                        if (!peer) return null;
                        return (
                          <Button
                            key={`${edge.src}-${edge.dst}-${edge.rel}-${index}`}
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-auto w-full items-start justify-start gap-2 rounded-sm px-2 py-2 text-left whitespace-normal"
                            onClick={() => onSelect(peer)}
                          >
                            <span className="w-14 shrink-0 text-[10px] text-muted-foreground">
                              {outgoing ? "下游" : "上游"}
                            </span>
                            <span className="w-16 shrink-0 text-[10px] text-muted-foreground">
                              {relLabel[edge.rel] ?? edge.rel}
                            </span>
                            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-xs">
                              {typeMeta[viewKind(peer)]?.label ?? peer.type} #{peer.id} · {nodeSummary(peer)}
                            </span>
                          </Button>
                        );
                      })}
                    </div>
                    {relations.length > 8 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setExpandedRelationsFor(expandedRelations ? null : node.id)}
                      >
                        {expandedRelations ? "收起" : `查看全部 ${relations.length} 条`}
                      </Button>
                    )}
                  </section>
                )}

                {assetsError && (
                  <p role="alert" className="text-destructive text-xs">
                    关联资产读取失败：{assetsError}
                  </p>
                )}
                {taskId && assets.length > 0 && (
                  <section>
                    <h4 className="mb-1.5 font-medium text-muted-foreground text-xs">
                      关联资产（{assets.length}/{assetsTotal}）
                    </h4>
                    <div className="flex flex-col gap-1">
                      {assets.map((a) => (
                        <Link
                          key={a.id}
                          className="break-all rounded border px-2 py-1 text-xs hover:bg-muted"
                          onNavigate={() => onOpenChange(false)}
                          href={`/function/tasks/detail?${new URLSearchParams({ id: taskId, tab: "graph", explore: "coverage", asset: String(a.id) })}`}
                        >
                          #{a.id} {a.method} {a.url || a.domain || a.ip || a.app_name}
                        </Link>
                      ))}
                    </div>
                    {assetsNext !== undefined && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={loadingAssets}
                        onClick={() => {
                          const selectedId = node.id;
                          setLoadingAssets(true);
                          void api
                            .explorationNodeDetail(taskId, selectedId, 0, 0, undefined, assetsNext)
                            .then((r) => {
                              if (currentNode.current === selectedId) {
                                setAssets((prev) => [...prev, ...(r.assets ?? [])]);
                                setAssetsTotal(r.assets_total ?? 0);
                                setAssetsNext(r.assets_next_offset);
                              }
                            })
                            .catch((error) => {
                              if (currentNode.current === selectedId) setAssetsError(String(error));
                            })
                            .finally(() => setLoadingAssets(false));
                        }}
                      >
                        继续读取关联资产
                      </Button>
                    )}
                  </section>
                )}
                {node.type === "digest" && !node.payload_preview && (
                  <>
                    {nodeSummary(node) && (
                      <section className="border-t pt-3">
                        <h4 className="mb-1.5 font-medium text-muted-foreground text-xs">压缩结论</h4>
                        <p className="whitespace-pre-wrap break-words text-foreground text-sm leading-relaxed">
                          {nodeSummary(node)}
                        </p>
                      </section>
                    )}
                    <section className="border-t pt-3">
                      <h4 className="mb-1.5 font-medium text-muted-foreground text-xs">
                        压缩的节点（{memberIds.length}）
                      </h4>
                      <div className="flex flex-col gap-1.5">
                        {members.map((m) => {
                          const mMeta = typeMeta[viewKind(m)] ?? typeMeta.intent;
                          const MIcon = mMeta.icon;
                          return (
                            <Button
                              key={m.id}
                              type="button"
                              variant="outline"
                              onClick={() => onSelect(m)}
                              className="h-auto w-full items-start justify-start gap-2 p-2 text-left whitespace-normal"
                            >
                              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
                                <MIcon className="size-3" style={{ color: mMeta.hex }} />
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="line-clamp-2 text-foreground text-xs leading-snug">
                                  {nodeSummary(m) || mMeta.label}
                                </span>
                                <span className="block font-mono text-[10px] text-muted-foreground">
                                  {mMeta.label} · #{m.id}
                                </span>
                              </span>
                            </Button>
                          );
                        })}
                        {members.length < memberIds.length && (
                          <span className="text-[10px] text-muted-foreground">
                            另有 {memberIds.length - members.length} 个成员节点未随当前图加载
                          </span>
                        )}
                      </div>
                    </section>
                  </>
                )}

                {node.payload_preview && taskId ? (
                  <GraphNodeReader key={JSON.stringify([taskId,node.id,node.version])} taskID={taskId} nodeID={node.id} nodeVersion={node.version} />
                ) : (
                  <section className="border-t pt-3">
                    <div className="mb-1.5 flex items-center justify-between">
                      <h4 className="font-medium text-muted-foreground text-xs">原始数据</h4>
                      <Button type="button" variant="ghost" size="xs" onClick={copy}>
                        <Copy className="size-3" />
                        {copied ? "已复制" : "复制"}
                      </Button>
                    </div>
                    <GraphDataView text={raw} />
                  </section>
                )}
              </div>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

// ExplorationGraphInner renders the given nodes/edges as a React Flow canvas.
// Positions are auto-laid-out and preserved across prop updates (so a polling
// caller's graph doesn't jump); click a node to open its detail drawer.
function ExplorationGraphInner({
  focusNodeId,
  focusRequest,
  taskId,
  nodes,
  edges,
  relationMode,
  emptyHint = "暂无探索数据",
}: {
  taskId?: string;
  focusNodeId?: string | null;
  focusRequest?: number;
  nodes: TaskNode[];
  edges: Edge[];
  relationMode: "all" | "backbone";
  emptyHint?: string;
}) {
  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<ExploreRFNode>([]);
  const [selected, setSelected] = React.useState<TaskNode | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = React.useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = React.useState<string | null>(null);
  const { setCenter } = useReactFlow();
  const autoFocused = React.useRef(false);
  const nodesById = React.useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const viewNodes = nodes;
  const backboneEdges = React.useMemo(
    () =>
      relationMode === "backbone"
        ? graphBackboneEdges(viewNodes, edges)
        : edges.filter((edge) => edge.rel !== "covers"),
    [viewNodes, edges, relationMode],
  );
  const isEmpty = viewNodes.length === 0;
  const activeNodeId = hoveredNodeId ?? selected?.id;
  const hoverTrail = React.useMemo(
    () => (hoveredNodeId ? traceHoverLinks(hoveredNodeId, backboneEdges) : null),
    [hoveredNodeId, backboneEdges],
  );
  const displayNodes = React.useMemo(
    () =>
      hoverTrail
        ? rfNodes.map((node) => ({
            ...node,
            data: {
              ...node.data,
              focus:
                node.id === hoveredNodeId
                  ? ("active" as const)
                  : hoverTrail.nodeIds.has(node.id)
                    ? ("related" as const)
                    : ("dimmed" as const),
            },
          }))
        : rfNodes,
    [rfNodes, hoverTrail, hoveredNodeId],
  );
  const liveTargets = React.useMemo(
    () =>
      new Set(viewNodes.filter((n) => !n.inherited && n.type === "intent" && n.state === "running").map((n) => n.id)),
    [viewNodes],
  );
  const sourceOffsets = React.useMemo(() => edgeSourceOffsets(rfNodes, backboneEdges), [rfNodes, backboneEdges]);
  const highlightedEdges = React.useMemo(() => {
    if (hoverTrail) return hoverTrail.edgeIndexes;
    const indexes = new Set<number>();
    if (activeNodeId) {
      backboneEdges.forEach((edge, index) => {
        if (edge.src === activeNodeId || edge.dst === activeNodeId) indexes.add(index);
      });
    }
    return indexes;
  }, [hoverTrail, activeNodeId, backboneEdges]);
  const rfEdges = React.useMemo<ExploreRFEdge[]>(
    () =>
      backboneEdges.map((edge, index) => {
        const color = relColor[edge.rel] ?? "var(--muted-foreground)";
        const id = `e${index}-${edge.src}-${edge.dst}`;
        const hovered = hoveredEdgeId === id;
        const highlighted = hovered || highlightedEdges.has(index);
        const flowing = hoverTrail?.edgeIndexes.has(index) ?? false;
        const opacity = activeNodeId ? DIM_EDGE_OPACITY : EDGE_OPACITY;
        return {
          id,
          source: edge.src,
          target: edge.dst,
          type: "explore",
          data: {
            sourceOffset: sourceOffsets.get(index),
            flowing,
            color,
            relationLabel: hovered ? (relLabel[edge.rel] ?? edge.rel) : undefined,
          },
          ariaLabel: `${relLabel[edge.rel] ?? edge.rel}，#${edge.src} 到 #${edge.dst}`,
          zIndex: highlighted ? 1 : 0,
          style: {
            stroke: color,
            strokeWidth: highlighted ? 3 : 2,
            strokeOpacity: highlighted ? 1 : opacity,
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: highlighted ? color : `color-mix(in oklch, ${color} ${Math.round(opacity * 100)}%, transparent)`,
            width: 24,
            height: 24,
            markerUnits: "userSpaceOnUse",
          },
        };
      }),
    [backboneEdges, activeNodeId, hoverTrail, sourceOffsets, highlightedEdges, hoveredEdgeId],
  );
  // The full canvas already owns the node preview. Opening an extra legacy
  // detail request here can overwrite a newer selection after polling.
  const lastFocus=React.useRef("");
  React.useEffect(()=>{
    if(!focusNodeId){lastFocus.current="";return;}
    const focusKey=JSON.stringify([taskId,focusNodeId,focusRequest]);
    if(lastFocus.current===focusKey)return;
    const node=nodesById.get(focusNodeId);
    if(node){
      lastFocus.current=focusKey;
      setSelected(node);
    }
  },[taskId,focusNodeId,focusRequest,nodesById]);

  React.useEffect(() => {
    setSelected(cur=>cur?nodesById.get(cur.id)??null:null);
    const linked = new Set(backboneEdges.flatMap((edge) => [edge.src, edge.dst]));
    const mainNodes = viewNodes.filter(
      (node) => linked.has(node.id) || (node.type !== "digest" && node.type !== "hint"),
    );
    const layout = computeLayout(mainNodes, backboneEdges);
    const top = Math.min(0, ...Array.from(layout.values(), ({ y }) => y));
    const bottom = Math.max(0, ...Array.from(layout.values(), ({ y }) => y));
    viewNodes
      .filter((node) => node.type === "digest" && !linked.has(node.id))
      .forEach((node, index) => {
        layout.set(node.id, { x: index * COL_W, y: top - AUXILIARY_GAP });
      });
    viewNodes
      .filter((node) => node.type === "hint" && !linked.has(node.id))
      .forEach((node, index) => {
        layout.set(node.id, { x: index * COL_W, y: bottom + AUXILIARY_GAP });
      });
    setRfNodes((prev) => {
      const prevPos = new Map(prev.map((p) => [p.id, p.position]));
      return viewNodes.map((n) => ({
        id: n.id,
        type: "explore" as const,
        position: prevPos.get(n.id) ?? layout.get(n.id) ?? { x: 0, y: 0 },
        data: { node: n },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
      }));
    });
  }, [viewNodes, backboneEdges, nodesById, setRfNodes]);

  React.useEffect(() => {
    if (autoFocused.current || rfNodes.length <= 12) return;
    const target =
      rfNodes.find((node) => node.id === focusNodeId) ??
      rfNodes.find((node) => liveTargets.has(node.id)) ??
      rfNodes.find((node) => node.data.node.type === "goal") ??
      rfNodes.find((node) => node.data.node.type !== "digest");
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      void setCenter(target.position.x + NODE_WIDTH / 2, target.position.y + NODE_HEIGHT / 2, { zoom: 1, duration: 0 });
      autoFocused.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [rfNodes, focusNodeId, liveTargets, setCenter]);

  return (
    <>
      <ReactFlow
        nodes={displayNodes}
        edges={rfEdges}
        onNodesChange={onNodesChange}
        onNodeClick={(_, node) => setSelected(node.data.node)}
        onNodeMouseEnter={(_, node) => {
          const kind = node.data.node.type;
          if (kind === "intent" || kind === "fact" || kind === "finding") setHoveredNodeId(node.id);
        }}
        onNodeMouseLeave={() => setHoveredNodeId(null)}
        onEdgeMouseEnter={(_, edge) => setHoveredEdgeId(edge.id)}
        onEdgeMouseLeave={() => setHoveredEdgeId(null)}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView={viewNodes.length <= 12}
        fitViewOptions={{ padding: 0.12 }}
        proOptions={{ hideAttribution: true }}
        onlyRenderVisibleElements
        minZoom={0.03}
        className="exploration-graph"
        style={{
          backgroundColor: "var(--background)",
          backgroundImage:
            "linear-gradient(to right, color-mix(in oklch, var(--foreground) 5%, transparent) 1px, transparent 1px), linear-gradient(to bottom, color-mix(in oklch, var(--foreground) 5%, transparent) 1px, transparent 1px)",
          backgroundSize: "32px 32px",
        }}
      >
        <GraphControls />
        <MiniMap
          pannable
          zoomable
          bgColor="var(--card)"
          className="!m-3 !h-24 !w-36 !overflow-hidden !rounded-md !border !border-border !bg-card !shadow-sm max-sm:!h-16 max-sm:!w-24"
          maskColor="color-mix(in oklch, var(--foreground) 10%, transparent)"
          nodeColor={(node) => {
            const data = node.data as ExploreNodeData | undefined;
            const k = data?.node ? viewKind(data.node) : "intent";
            return typeMeta[k]?.hex ?? "var(--muted-foreground)";
          }}
          nodeStrokeWidth={0}
          nodeBorderRadius={2}
        />
        <Panel position="top-left" className="!m-3">
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="bg-card/95 shadow-sm backdrop-blur-sm"
                aria-label="查看图例"
              >
                <Network className="size-3.5" />
                图例
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-56 gap-3 p-3">
              <div className="font-medium text-muted-foreground text-xs">节点类型</div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-2">
                {(["begin", "goal", "intent", "fact", "finding", "hint", "digest"] as ExploreKind[]).map((k) => {
                  const m = typeMeta[k];
                  const Icon = m.icon;
                  return (
                    <span key={k} className="flex items-center gap-2 text-xs">
                      <Icon className="size-3.5" style={{ color: m.hex }} />
                      {m.label}
                    </span>
                  );
                })}
              </div>
              <div className="border-t pt-3 font-medium text-muted-foreground text-xs">关系</div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-2">
                {Object.entries(relLabel)
                  .filter(([key]) => key !== "covers")
                  .map(([k, v]) => (
                    <span key={k} className="flex items-center gap-2 text-xs">
                      <span className="h-px w-4" style={{ backgroundColor: relColor[k] }} />
                      {v}
                    </span>
                  ))}
              </div>
            </PopoverContent>
          </Popover>
        </Panel>
        {isEmpty && (
          <Panel position="top-center">
            <span className="rounded-md border bg-card px-3 py-2 text-muted-foreground text-xs shadow-sm">
              {emptyHint}
            </span>
          </Panel>
        )}
      </ReactFlow>
      <NodeDetailSheet
        taskId={taskId}
        node={selected ? nodesById.get(selected.id) ?? null : null}
        nodesById={nodesById}
        edges={edges}
        onSelect={setSelected}
        onOpenChange={(o) => !o && setSelected(null)}
      />
    </>
  );
}

// ExplorationGraph is the shared探索图/攻击链路图 canvas — used by the task graph
// tab (full graph, polled) and the finding lineage view (origin→finding subgraph).
export function ExplorationGraph({
  focusNodeId,
  focusRequest,
  taskId,
  nodes,
  edges,
  relationMode = "all",
  className,
  emptyHint,
}: {
  nodes: TaskNode[];
  edges: Edge[];
  taskId?: string;
  focusNodeId?: string | null;
  focusRequest?: number;
  relationMode?: "all" | "backbone";
  className?: string;
  emptyHint?: string;
}) {
  return (
    <div className={cn("w-full overflow-hidden rounded-md border border-border", className)}>
      <ReactFlowProvider>
        <ExplorationGraphInner
          focusNodeId={focusNodeId}
          focusRequest={focusRequest}
          taskId={taskId}
          nodes={nodes}
          edges={edges}
          relationMode={relationMode}
          emptyHint={emptyHint}
        />
      </ReactFlowProvider>
    </div>
  );
}
