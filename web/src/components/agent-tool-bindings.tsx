"use client";

import * as React from "react";
import type { Tool } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";

const trafficTools = new Set(["traffic_search", "traffic_get"]);

export function AgentToolBindingsEditor({ agentKey, tools, captureOn, onToggle }: {
  agentKey: string; tools: Tool[]; captureOn: boolean;
  onToggle: (tool: Tool) => Promise<void>;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [query, setQuery] = React.useState("");
  async function toggle(tool: Tool) {
    setBusy(true); setError("");
    try { await onToggle(tool); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  const visible = tools.filter(t => `${t.key} ${t.description}`.toLowerCase().includes(query.toLowerCase()));
  return <FieldGroup>
    <Field>
      <FieldLabel>工具授权与绑定</FieldLabel>
      <FieldDescription>勾选后立即保存绑定。会话开始时统一声明已启用且绑定的工具；新增绑定在下次执行或恢复会话时生效，撤销权限立即检查。</FieldDescription>
      {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
    </Field>
    <Field>
      <FieldLabel htmlFor={`tool-filter-${agentKey}`} className="sr-only">筛选工具</FieldLabel>
      <Input id={`tool-filter-${agentKey}`} placeholder="按名称或说明筛选工具" value={query} onChange={e => setQuery(e.target.value)} />
    </Field>
    <FieldGroup className="gap-2">
      {visible.map(tool => {
        const bound = tool.agents.includes(agentKey);
        const gated = trafficTools.has(tool.key) && !captureOn;
        const unavailable = ["retired", "unsupported"].includes(tool.implementation_status ?? "");
        const effective = tool.effective?.[agentKey];
        return <Field key={tool.key} orientation="horizontal" className="rounded-md border p-2">
          <Checkbox id={`tool-binding-${agentKey}-${tool.key}`} checked={bound} disabled={gated || busy || unavailable} onCheckedChange={() => void toggle(tool)} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <FieldLabel htmlFor={`tool-binding-${agentKey}-${tool.key}`} className="break-all font-mono text-xs">{tool.key}</FieldLabel>
            <FieldDescription className="line-clamp-2 break-words">{tool.description}</FieldDescription>
            <div>
              <Badge variant="outline">{!bound ? "未绑定" : !tool.enabled ? "已停用" : gated ? "需开启流量捕获" : effective?.status === "unavailable" ? effective.reason ?? "当前不可用" : "常驻"}</Badge>
            </div>
          </div>
        </Field>;
      })}
      {!visible.length && <FieldDescription>没有匹配的工具。</FieldDescription>}
    </FieldGroup>
  </FieldGroup>;
}
