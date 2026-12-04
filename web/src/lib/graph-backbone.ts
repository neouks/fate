import type { Edge, TaskNode } from "@/lib/types";

/** One real, recent producer per node gives the canvas a stepwise lineage. */
export function graphBackboneEdges(nodes: TaskNode[], edges: Edge[]): Edge[] {
  const visible = new Set(nodes.map((node) => node.id));
  const parents = new Map<string, Edge>();
  for (const edge of edges) {
    if (edge.rel === "covers" || !visible.has(edge.src) || !visible.has(edge.dst)) continue;
    const source = BigInt(edge.src);
    if (source >= BigInt(edge.dst)) continue;
    const current = parents.get(edge.dst);
    if (!current || source > BigInt(current.src)) parents.set(edge.dst, edge);
  }
  return nodes.flatMap((node) => {
    const edge = parents.get(node.id);
    return edge ? [edge] : [];
  });
}
