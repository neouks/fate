"use client";

import * as React from "react";
import { toast } from "sonner";
import { useSettingsPanelActive } from "@/components/system-settings/panel-scope";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api } from "@/lib/api";
import type { ResourceAccessChange, ResourceBindingKind, ResourceBindingMatrix, ResourceBindingUpdate } from "@/lib/types";
import { groupTools } from "./tool-groups";

type Draft = Pick<ResourceBindingUpdate, "kind" | "id" | "registration_id"> & { change: ResourceAccessChange };
const categories = { tool: "工具", mcp: "MCP 服务", skill: "Skill" };

export function BindingMatrix({ initialCategory }: { initialCategory?: string }) {
  const active = useSettingsPanelActive();
  const initialKind = initialCategory === "mcp" ? "mcp" : initialCategory === "skills" ? "skill" : "tool";
  const [kind, setKind] = React.useState<ResourceBindingKind>(initialKind);
  const [snapshots, setSnapshots] = React.useState<Partial<Record<ResourceBindingKind, ResourceBindingMatrix>>>({});
  const [drafts, setDrafts] = React.useState<Record<string, Draft>>({});
  const [search, setSearch] = React.useState("");
  const [toolGroup, setToolGroup] = React.useState("all");
  const [busy, setBusy] = React.useState(false);
  const [readError, setReadError] = React.useState("");
  const [saveError, setSaveError] = React.useState("");
  const [revision, reload] = React.useReducer((count) => count + 1, 0);
  const snapshot = snapshots[kind];
  const pending = Object.values(drafts);

  React.useEffect(() => { setKind(initialKind); }, [initialKind]);
  React.useEffect(() => {
    if (!active || snapshot) return;
    let current = true;
    setReadError("");
    void api.resourceBindingMatrix(kind).then((data) => {
      if (current) setSnapshots((previous) => ({ ...previous, [kind]: data }));
    }).catch((failure: Error) => {
      if (current) setReadError(failure.message);
    });
    return () => { current = false; };
  }, [active, kind, revision, snapshot]);

  function refresh() {
    setSnapshots({});
    setDrafts({});
    setSaveError("");
    reload();
  }
  function change(
    resource: ResourceBindingMatrix["resources"][number],
    agentID: string,
    enabled: boolean,
  ) {
    const previous = resource.grants[agentID].scope;
    const cell = JSON.stringify([kind, resource.id, agentID]);
    setDrafts((current) => {
      const next = { ...current };
      if (enabled === (previous !== "none")) delete next[cell];
      else next[cell] = {
        kind, id: resource.id, registration_id: resource.registration_id,
        change: { agent_id: agentID, previous, enabled },
      };
      return next;
    });
  }
  async function save() {
    if (!pending.length || busy || saveError) return;
    const batch = new Map<string, ResourceBindingUpdate>();
    for (const { kind, id, registration_id, change } of pending) {
      const key = JSON.stringify([kind, id]);
      const update = batch.get(key) ?? { kind, id, registration_id, changes: [] };
      update.changes.push(change);
      batch.set(key, update);
    }
    setBusy(true);
    try {
      await api.saveResourceBindings([...batch.values()]);
      toast.success(`已保存 ${pending.length} 项授权变更`);
      refresh();
    } catch (failure) {
      setSaveError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const toolGroups = kind === "tool" ? groupTools(snapshot?.resources ?? []) : [];
  const groups = kind === "tool"
    ? toolGroups.filter((group) => toolGroup === "all" || group.id === toolGroup)
    : [{ id: kind, name: categories[kind], items: snapshot?.resources ?? [] }];
  const query = search.trim().toLowerCase();
  const filtered = groups.map((group) => ({
    ...group,
    items: group.items.filter((resource) =>
      [resource.name, resource.description, group.name].some((text) => text?.toLowerCase().includes(query))),
  })).filter((group) => group.items.length);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup type="single" variant="outline" value={kind} aria-label="资源类型" disabled={busy}
          onValueChange={(value) => {
            if (!value) return;
            setReadError("");
            setSearch("");
            setKind(value as ResourceBindingKind);
          }}>
          <ToggleGroupItem value="tool">{categories.tool}</ToggleGroupItem>
          <ToggleGroupItem value="mcp">{categories.mcp}</ToggleGroupItem>
          <ToggleGroupItem value="skill">{categories.skill}</ToggleGroupItem>
        </ToggleGroup>
        {kind === "tool" && toolGroups.length > 0 && (
          <Select value={toolGroup} onValueChange={setToolGroup}>
            <SelectTrigger aria-label="工具分类" className="w-auto min-w-32"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">全部分类</SelectItem>
                {toolGroups.map((group) => <SelectItem key={group.id} value={group.id}>{group.name}</SelectItem>)}
              </SelectGroup>
            </SelectContent>
          </Select>
        )}
        <Input aria-label="搜索资源" placeholder={kind === "tool" ? "搜索工具名或用途" : "搜索资源"}
          className="max-w-64" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>
      <p className="text-sm text-muted-foreground">
        {kind === "mcp"
          ? "新勾选会授权该服务的全部工具，包括以后新增的工具。已有的部分授权会保留，取消勾选则撤销整个服务的授权。"
          : "在资源和 Agent 的交叉位置勾选。切换资源类型时保留待保存的变更。"}
      </p>
      {readError ? (
        <div className="flex items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{readError}</p>
          <Button variant="outline" size="sm" onClick={reload}>重试读取</Button>
        </div>
      ) : !snapshot ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-2 text-sm"><Spinner />读取授权…</p>
      ) : !filtered.length || !snapshot.agents.length ? (
        <p className="text-muted-foreground py-2 text-sm">暂无匹配的资源或 Agent。</p>
      ) : (
        <div className="rounded-lg border [&>[data-slot=table-container]]:max-h-[46vh]">
          <Table aria-label={`${categories[kind]}授权表`}>
            <TableHeader className="sticky top-0 z-20 bg-background">
              <TableRow>
                <TableHead scope="col" className="sticky left-0 z-10 bg-background">{categories[kind]}</TableHead>
                {snapshot.agents.map((agent) => (
                  <TableHead key={agent.id} scope="col" className="text-center" title={agent.key}>
                    {agent.name}{!agent.enabled && "（已停用）"}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            {filtered.map((group) => (
              <TableBody key={group.id}>
                {kind === "tool" && (
                  <TableRow className="bg-muted/60">
                    <th scope="rowgroup" colSpan={snapshot.agents.length + 1} className="px-3 py-2 text-left font-semibold">
                      <span className="sticky left-3">{group.name}</span>
                    </th>
                  </TableRow>
                )}
                {group.items.map((resource) => (
                  <TableRow key={resource.id}>
                    <th scope="row" className="sticky left-0 z-10 max-w-64 border-r bg-background px-2 py-2 text-left font-medium">
                      <span className="block break-all font-mono">{resource.name}</span>
                      {kind === "tool" && resource.description && (
                        <span title={resource.description} className="text-muted-foreground line-clamp-2 whitespace-normal text-xs font-normal">
                          {resource.description}
                        </span>
                      )}
                      {resource.enabled === false && <Badge variant="outline">已停用</Badge>}
                    </th>
                    {snapshot.agents.map((agent) => {
                      const grant = resource.grants[agent.id];
                      const draft = drafts[JSON.stringify([kind, resource.id, agent.id])];
                      const partial = grant.scope === "partial" && !draft;
                      return (
                        <TableCell key={agent.id} className="px-3">
                          <div className="flex items-center justify-center gap-1" title={grant.unavailable}>
                            <Checkbox
                              aria-label={`${resource.name} · ${agent.name}`}
                              checked={draft?.change.enabled ?? grant.scope !== "none"}
                              disabled={busy || !!saveError || (grant.scope === "none" && !!grant.unavailable)}
                              onCheckedChange={(checked) => change(resource, agent.id, checked === true)}
                            />
                            {partial && <Badge variant="outline">部分</Badge>}
                          </div>
                        </TableCell>
                      );
                    })}
                  </TableRow>
              ))}
            </TableBody>
            ))}
          </Table>
        </div>
      )}
      {saveError && <p role="alert" className="text-sm text-destructive">保存失败，请重新加载授权。{saveError}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span role="status" className="mr-auto text-sm text-muted-foreground">待保存 {pending.length} 项</span>
        <Button variant="outline" disabled={busy} onClick={refresh}>{pending.length ? "放弃变更并重新加载" : "刷新授权"}</Button>
        <Button disabled={!pending.length || pending.length > 1000 || busy || !!saveError} onClick={save}>
          {busy && <Spinner data-icon="inline-start" />}保存全部变更
        </Button>
      </div>
      {pending.length > 1000 && <p role="alert" className="text-sm text-destructive">一次最多保存 1000 项，请减少本次勾选。</p>}
    </div>
  );
}
