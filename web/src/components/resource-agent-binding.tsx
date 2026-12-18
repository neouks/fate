"use client";

import * as React from "react";
import { toast } from "sonner";

import { SettingsPanelDialog, useSettingsPanelActive } from "@/components/system-settings/panel-scope";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api";
import type { ResourceAccess, ResourceAccessChange } from "@/lib/types";

export type BindingResource = { kind: "tool" | "mcp" | "skill"; id: string; name: string };

export function ResourceAgentBindingDialog({ resource, onClose, onSaved }: {
  resource: BindingResource;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const active = useSettingsPanelActive();
  const { kind, id, name } = resource;
  const [snapshot, setSnapshot] = React.useState<ResourceAccess | null>(null);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [fullAccess, setFullAccess] = React.useState<Set<string>>(new Set());
  const [revision, reload] = React.useReducer((count) => count + 1, 0);
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const opener = React.useRef<HTMLElement | null>(null);
  const prefix = React.useId();

  React.useEffect(() => {
    if (!active) return;
    let current = true;
    setError("");
    setSnapshot(null);
    void api.resourceAccess(kind, id).then((data) => {
      if (!current) return;
      setSnapshot(data);
      setSelected(new Set(data.agents.filter((agent) => agent.scope !== "none").map((agent) => agent.id)));
      setFullAccess(new Set());
    }).catch((failure: Error) => {
      if (current) setError(`读取授权失败：${failure.message}`);
    });
    return () => { current = false; };
  }, [kind, id, active, revision]);

  const changes: ResourceAccessChange[] = (snapshot?.agents ?? []).flatMap((agent) => {
    const enabled = selected.has(agent.id);
    const upgrade = enabled && agent.scope === "partial" && fullAccess.has(agent.id);
    return !upgrade && enabled === (agent.scope !== "none") ? [] : [{ agent_id: agent.id, previous: agent.scope, enabled }];
  });

  async function save() {
    if (!snapshot || !changes.length || busy) return;
    setBusy(true);
    try {
      await api.updateResourceAccess(kind, id, changes, snapshot.registration_id);
      toast.success("Agent 绑定已保存");
      onSaved?.();
      onClose();
    } catch (failure) {
      setSnapshot(null);
      setError(`保存结果需要确认，请重新加载授权：${(failure as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsPanelDialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent
        className="sm:max-w-md"
        showCloseButton={!busy}
        onOpenAutoFocus={() => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }}
        onCloseAutoFocus={(event) => {
          if (!opener.current?.isConnected) return;
          event.preventDefault();
          opener.current.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>绑定 Agent</DialogTitle>
          <DialogDescription className="break-all">{name}</DialogDescription>
        </DialogHeader>
        {error ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-destructive" role="alert">{error}</p>
            <Button type="button" variant="outline" size="sm" onClick={reload}>重新加载授权</Button>
          </div>
        ) : snapshot ? (
          <FieldSet>
            <FieldLegend>允许使用此资源的 Agent</FieldLegend>
            {kind === "mcp" && <FieldDescription>新勾选的 Agent 将获得该服务的全部工具权限，包括以后新增的工具。已有的部分授权会保留。</FieldDescription>}
            {kind === "tool" && id.startsWith("shell_") && (
              <FieldDescription>交互式终端工具还需要在该 Agent 的配置里开启终端能力。</FieldDescription>
            )}
            {snapshot.warning && <FieldDescription>{snapshot.warning}</FieldDescription>}
            <FieldGroup className="gap-2">
              {snapshot.agents.map((agent) => {
                const control = `${prefix}-${agent.id}`;
                const disabled = busy || (agent.scope === "none" && !!agent.unavailable);
                return (
                  <div key={agent.id} className="flex flex-col rounded-md border">
                    <Field orientation="horizontal" data-disabled={disabled} className="items-center p-2.5">
                      <Checkbox
                        id={control}
                        checked={selected.has(agent.id)}
                        disabled={disabled}
                        onCheckedChange={(checked) => {
                          setSelected((current) => {
                            const next = new Set(current);
                            if (checked === true) next.add(agent.id);
                            else next.delete(agent.id);
                            return next;
                          });
                          if (checked !== true) setFullAccess((current) => {
                            const next = new Set(current);
                            next.delete(agent.id);
                            return next;
                          });
                        }}
                      />
                      <div className="min-w-0 flex-1">
                        <FieldLabel htmlFor={control} className="break-words">{agent.name}</FieldLabel>
                        <FieldDescription>{agent.unavailable ?? agent.key}</FieldDescription>
                      </div>
                      {agent.scope === "partial" && <Badge variant="outline">{fullAccess.has(agent.id) ? "待授权全部" : "部分工具"}</Badge>}
                      {!agent.enabled && <Badge variant="outline">已停用</Badge>}
                    </Field>
                    {kind === "mcp" && agent.scope === "partial" && selected.has(agent.id) && (
                      <details className="px-2.5 pb-2.5 text-sm">
                        <summary className="text-muted-foreground cursor-pointer">查看已授权的工具</summary>
                        {snapshot.mcp_tools?.some((tool) => agent.mcp_tools?.includes(tool.name)) ? (
                          <ul className="my-2 flex max-h-32 flex-col gap-2 overflow-y-auto">
                            {snapshot.mcp_tools.filter((tool) => agent.mcp_tools?.includes(tool.name)).map((tool) => (
                              <li key={tool.name} className="break-words">
                                <code className="text-xs">{tool.name}</code>
                                {tool.description && <p className="text-muted-foreground line-clamp-2 text-xs">{tool.description}</p>}
                              </li>
                            ))}
                          </ul>
                        ) : <p className="text-muted-foreground my-2 text-xs">当前缓存目录中没有已授权的工具。</p>}
                        <Button type="button" variant="outline" size="sm" disabled={busy || !!agent.unavailable}
                          onClick={() => setFullAccess((current) => {
                            const next = new Set(current);
                            if (next.has(agent.id)) next.delete(agent.id);
                            else next.add(agent.id);
                            return next;
                          })}
                        >
                          {fullAccess.has(agent.id) ? "保留原有部分授权" : "改为授权全部工具"}
                        </Button>
                      </details>
                    )}
                  </div>
                );
              })}
              {snapshot.agents.length === 0 && <FieldDescription>暂无可配置的 Agent。</FieldDescription>}
            </FieldGroup>
          </FieldSet>
        ) : (
          <p role="status" className="text-muted-foreground flex items-center gap-2"><Spinner />读取现有授权…</p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" disabled={busy || !changes.length} onClick={save}>
            {busy && <Spinner data-icon="inline-start" />}保存绑定
          </Button>
        </DialogFooter>
      </DialogContent>
    </SettingsPanelDialog>
  );
}
