"use client";

import { ChevronRightIcon, CopyIcon } from "lucide-react";
import { toast } from "sonner";
import { FindingTrafficPacket } from "@/components/finding-traffic-packet";
import { http } from "@/lib/api";
import type { FindingTrafficBinding } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader } from "@/components/ui/empty";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const roles = { supporting: "补充证据", proof: "主要证据", baseline: "对照", verification: "验证" };

async function copyUrl(url: string) {
  try {
    await navigator.clipboard.writeText(url);
    toast.success("已复制完整 URL");
  } catch {
    toast.error("复制失败，请检查浏览器剪贴板权限或手动复制 URL");
  }
}

export function FindingTraffic({
  base,
  contextTask,
  task,
  bindings,
  used,
  version,
  readOnly,
  busy,
  mutate,
}: {
  base: string;
  contextTask?: string;
  task?: string;
  bindings: FindingTrafficBinding[];
  used: Set<string>;
  version: number;
  readOnly: boolean;
  busy: boolean;
  mutate: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const route = base + "/traffic-bindings";
  const context = contextTask ? "?context_task=" + encodeURIComponent(contextTask) : "";

  return (
    <section className="flex min-w-0 flex-col gap-3">
      <h3 className="font-medium">绑定流量</h3>
      {bindings.length > 0 && (
        <ul className="flex min-w-0 flex-col gap-2">
          {bindings.map(({ snapshot_id: id, snapshot, role, note }) => {
            const isUsed = used.has(id);
            return (
              <li key={id} className="min-w-0">
                <Collapsible className="min-w-0 rounded-lg border bg-card">
                  <div className="flex min-w-0 items-stretch gap-1 p-2">
                    <CollapsibleTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        aria-label="展开或收起流量报文"
                        className="group h-auto w-8 shrink-0 self-stretch px-0"
                      >
                        <ChevronRightIcon
                          data-icon="inline-start"
                          className="text-muted-foreground group-aria-expanded:rotate-90"
                        />
                      </Button>
                    </CollapsibleTrigger>
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5 py-0.5 pr-1">
                      <span className="flex min-w-0 items-center gap-2">
                        <Badge variant="secondary" className="network-method" data-method={snapshot.method}>
                          {snapshot.method}
                        </Badge>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              className="group h-auto min-w-0 flex-1 justify-start gap-1.5 px-1 py-0.5 text-left font-mono text-xs font-normal"
                              aria-label={`复制完整 URL：${snapshot.url}`}
                              onClick={() => void copyUrl(snapshot.url)}
                            >
                              <span className="min-w-0 truncate">{snapshot.url}</span>
                              <CopyIcon className="size-3 shrink-0 text-muted-foreground opacity-50 group-hover:opacity-100 group-focus-visible:opacity-100" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>点击复制完整 URL</TooltipContent>
                        </Tooltip>
                        <span className="network-status shrink-0" data-class={String(snapshot.status).slice(0, 1)}>
                          {snapshot.status || "无响应"}
                        </span>
                      </span>
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Badge variant={role === "proof" ? "secondary" : "outline"}>
                          {roles[role as keyof typeof roles] ?? role}
                        </Badge>
                        <span className="text-muted-foreground text-xs">
                          {snapshot.capture.complete ? "报文完整" : "报文缺失或未确认"}
                        </span>
                        {isUsed && <span className="text-muted-foreground text-xs">已用于复现步骤</span>}
                      </span>
                    </div>
                  </div>
                  <CollapsibleContent className="min-w-0 border-t bg-muted/20 p-3">
                    <p className="mb-3 break-all font-mono text-muted-foreground text-xs">{snapshot.url}</p>
                    <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,24rem),1fr))]">
                      <FindingTrafficPacket task={task} id={id} side="request" state={snapshot.capture.request} />
                      <FindingTrafficPacket task={task} id={id} side="response" state={snapshot.capture.response} />
                    </div>
                    {(note || (!readOnly && !isUsed)) && (
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                        {note && <p className="min-w-0 break-all text-muted-foreground text-xs">{note}</p>}
                        {!readOnly && !isUsed && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() =>
                              void mutate(() =>
                                http(route + "/" + encodeURIComponent(id) + context, {
                                  method: "DELETE",
                                  body: JSON.stringify({ evidence_version: version }),
                                }),
                              )
                            }
                          >
                            解除绑定
                          </Button>
                        )}
                      </div>
                    )}
                  </CollapsibleContent>
                </Collapsible>
              </li>
            );
          })}
        </ul>
      )}
      {bindings.length === 0 && (
        <Empty>
          <EmptyHeader>
            <EmptyDescription>暂无绑定流量</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </section>
  );
}
