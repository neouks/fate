"use client";

import * as React from "react";
import { ChevronRightIcon } from "lucide-react";
import { FindingTrafficPacket } from "@/components/finding-traffic-packet";
import { http } from "@/lib/api";
import type { FindingTrafficBinding, FindingTrafficItem } from "@/lib/types";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader } from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const roles = { supporting: "补充证据", proof: "主要证据", baseline: "对照", verification: "验证" };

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
  const queryId = React.useId();
  const [query, setQuery] = React.useState("");
  const [cursor, setCursor] = React.useState<string | null>(null);
  const [searchedQuery, setSearchedQuery] = React.useState("");
  const [items, setItems] = React.useState<FindingTrafficItem[]>();
  const [selected, setSelected] = React.useState("");
  const [role, setRole] = React.useState("supporting");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState("");
  const route = base + "/traffic-bindings";
  const context = contextTask ? "?context_task=" + encodeURIComponent(contextTask) : "";
  const item = items?.find((candidate) => candidate.id === selected);

  async function search(value: string, next?: string) {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ query: value });
      if (contextTask) params.set("context_task", contextTask);
      if (next) params.set("cursor", next);
      const data = await http<{ items: FindingTrafficItem[]; next_cursor: string | null }>(route + "?" + params);
      setItems((current) => (next ? [...(current ?? []), ...data.items] : data.items));
      if (!next) setSelected("");
      setSearchedQuery(value);
      setCursor(data.next_cursor);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setLoading(false);
    }
  }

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
                  <CollapsibleTrigger asChild>
                    <Button variant="ghost" className="group h-auto w-full justify-start gap-3 px-3 py-2.5 text-left">
                      <ChevronRightIcon
                        data-icon="inline-start"
                        className="text-muted-foreground group-aria-expanded:rotate-90"
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                        <span className="flex min-w-0 items-center gap-2">
                          <Badge variant="secondary" className="network-method" data-method={snapshot.method}>
                            {snapshot.method}
                          </Badge>
                          <span className="min-w-0 flex-1 truncate font-mono text-xs" title={snapshot.url}>
                            {snapshot.url}
                          </span>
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
                      </span>
                    </Button>
                  </CollapsibleTrigger>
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
      {!readOnly && (
        <>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void search(query);
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor={queryId}>查找本任务已保存的流量</FieldLabel>
                <div className="flex gap-2">
                  <Input
                    id={queryId}
                    placeholder="URL 关键词"
                    maxLength={1000}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                  <Button type="submit" variant="outline" disabled={busy || loading}>
                    {loading ? "查询中" : "查询"}
                  </Button>
                </div>
              </Field>
            </FieldGroup>
          </form>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {items?.length === 0 && (
            <Empty>
              <EmptyHeader>
                <EmptyDescription>没有匹配的已保存流量</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          {!!items?.length && (
            <FieldGroup>
              <Field>
                <FieldLabel>流量记录</FieldLabel>
                <Select value={selected} onValueChange={setSelected}>
                  <SelectTrigger aria-label="流量记录" className="max-w-full">
                    <SelectValue placeholder="选择要核对的流量" />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    <SelectGroup>
                      {items.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          {candidate.method} {candidate.url} · {candidate.status || "无响应"} ·{" "}
                          {candidate.capture.complete ? "完整" : "未确认"}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
              {cursor && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={loading || busy}
                  onClick={() => void search(searchedQuery, cursor)}
                >
                  加载更多流量
                </Button>
              )}
              {item && (
                <>
                  <Field>
                    <FieldLabel>证据用途</FieldLabel>
                    <Select value={role} onValueChange={setRole}>
                      <SelectTrigger aria-label="证据用途">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {Object.entries(roles).map(([value, label]) => (
                            <SelectItem key={value} value={value}>
                              {label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Button
                    variant="outline"
                    className="self-start"
                    disabled={busy}
                    onClick={() =>
                      void mutate(() =>
                        http(route + context, {
                          method: "POST",
                          body: JSON.stringify({ evidence_version: version, traffic_id: item.id, role }),
                        }),
                      )
                    }
                  >
                    {bindings.some((binding) => binding.snapshot_id === item.id) ? "更新绑定用途" : "绑定到漏洞"}
                  </Button>
                </>
              )}
            </FieldGroup>
          )}
        </>
      )}
    </section>
  );
}
