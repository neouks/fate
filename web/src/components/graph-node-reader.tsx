"use client";
import * as React from "react";

import Link from "next/link";

import { GraphDataView } from "@/components/graph-data-view";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import type { GraphNodePage } from "@/lib/graph-browse";
import { copyText } from "@/lib/utils";

/** Page large payloads; complete JSON up to 256K characters can be loaded explicitly.
 * A partial copy always keeps its original characters and offsets. */
export function GraphNodeReader({ taskID, nodeID, nodeVersion }: { taskID: string; nodeID: string; nodeVersion?:string }) {
  const [page, setPage] = React.useState<GraphNodePage>(),
    [error, setError] = React.useState(""),
    [busy, setBusy] = React.useState(false),
    [copied, setCopied] = React.useState(false);
  const [fullText, setFullText] = React.useState<string | null>(null);
  const controller = React.useRef<AbortController | null>(null);
  const load = React.useCallback(
    async (offset = 0, version?: string, assetOffset = 0, revision?: string) => {
      controller.current?.abort();
      const c = new AbortController();
      controller.current = c;
      setBusy(true);
      setError("");
      setCopied(false);
      setFullText(null);
      try {
        const r = await api.graphNodePage(taskID, nodeID, offset, version, assetOffset, c.signal, revision);
        if (r.node.id!==nodeID || (nodeVersion!==undefined && r.node.version!==nodeVersion))
          throw new Error("节点版本已变化，请刷新探索图");
        if (!c.signal.aborted) setPage(r);
      } catch (e) {
        if (!c.signal.aborted) {
          setPage(undefined);
          setError(e instanceof Error ? e.message : "原文读取失败");
        }
      } finally {
        if (!c.signal.aborted) setBusy(false);
      }
    },
    [taskID, nodeID, nodeVersion],
  );
  React.useEffect(() => {
    setPage(undefined);
    void load();
    return () => controller.current?.abort();
  }, [load]);
  const loadFull = async () => {
    if (!page) return;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setError("");
    try {
      let offset = 0,
        parts: string[] = [];
      do {
        const next = offset === page.content.offset ? page : await api.graphNodePage(
          taskID,
          nodeID,
          offset,
          page.content.version,
          page.asset_offset,
          abort.signal,
          page.revision,
        );
        if (abort.signal.aborted) return;
        if (
          next.node.id !== nodeID ||
          next.content.next_offset !== offset+Array.from(next.content.detail).length ||
          next.content.has_more !== (next.content.next_offset < next.content.total_chars) ||
          next.content.total_chars !== page.content.total_chars ||
          next.content.version !== page.content.version ||
          next.revision !== page.revision ||
          next.content.total_chars > 262144 ||
          next.content.next_offset > next.content.total_chars ||
          next.content.offset !== offset ||
          (next.content.next_offset <= offset && next.content.has_more)
        )
          throw new Error("原始数据过大或分页位置发生变化，请使用分段读取");
        parts.push(next.content.detail);
        offset = next.content.next_offset;
        if (!next.content.has_more) break;
      } while (offset < page.content.total_chars);
      if (offset !== page.content.total_chars) throw new Error("原文尚未完整读取，请重试");
      setFullText(parts.join(""));
      setCopied(false);
    } catch (e) {
      if (!abort.signal.aborted) setError(e instanceof Error ? e.message : "完整原文读取失败");
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  };
  const c = page?.content,
    partial = fullText === null && !!c && (c.offset > 0 || c.has_more);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {page && (
        <section className="flex flex-col gap-2">
          <h4 className="text-sm">
            关联资产：本页 {page.assets.length} / 共 {page.assets_total}
          </h4>
          {page.assets.map((a) => (
            <Link
              key={a.id}
              className="break-all text-sm underline"
              href={`/function/tasks/detail?${new URLSearchParams({ id: taskID, tab: "graph", explore: "coverage", asset: String(a.id) })}`}
            >
              #{a.id} {a.method} {a.url || a.domain || a.ip || a.app_name}
            </Link>
          ))}
          <div className="flex gap-2">
            {page.asset_offset > 0 && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void load(
                    page.content.offset,
                    page.content.version,
                    Math.max(0, page.asset_offset - 20),
                    page.revision,
                  )
                }
              >
                上一页资产
              </Button>
            )}
            {page.assets_next_offset !== null && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void load(page.content.offset, page.content.version, page.assets_next_offset ?? 0, page.revision)
                }
              >
                下一页资产
              </Button>
            )}
          </div>
        </section>
      )}
      {c && page && (
        <section className="flex min-w-0 flex-col gap-2">
          <h4 className="text-sm">原始数据</h4>
          <p className="text-muted-foreground text-xs">
            字符 {fullText !== null ? 1 : c.total_chars ? c.offset + 1 : 0}–
            {fullText !== null ? c.total_chars : c.next_offset} / {c.total_chars}
            {partial ? "（未显示全文）" : ""}
          </p>
          {partial && c.total_chars <= 262144 && (
            <Button size="sm" variant="outline" className="self-start" disabled={busy} onClick={() => void loadFull()}>
              加载完整数据并格式化
            </Button>
          )}
          <GraphDataView text={fullText ?? c.detail} partial={partial} />
          <div className="flex flex-wrap gap-2">
            {fullText === null && c.offset > 0 && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void load(Math.max(0, c.offset - 8192), c.version, page.asset_offset, page.revision)}
              >
                上一段原文
              </Button>
            )}
            {fullText === null && c.has_more && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void load(c.next_offset, c.version, page.asset_offset, page.revision)}
              >
                下一段原文
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void copyText(fullText ?? c.detail).then((ok) => {
                  setCopied(ok);
                  if (!ok) setError("复制失败");
                })
              }
            >
              {copied ? "已复制" : partial ? "复制当前片段" : "复制原文"}
            </Button>
          </div>
        </section>
      )}
      {error && (
        <p className="text-destructive text-sm" role="alert">
          {error}
        </p>
      )}
      {error && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>
          重新读取第一页
        </Button>
      )}
      {busy && (
        <p className="text-muted-foreground text-sm" role="status">
          读取中…
        </p>
      )}
    </div>
  );
}
