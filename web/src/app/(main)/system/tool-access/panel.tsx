"use client";

import * as React from "react";

import Link from "next/link";

import { Check, Info, LoaderCircle, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { SettingsPanelDialog, useSettingsPanelActive } from "@/components/system-settings/panel-scope";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api } from "@/lib/api";
import { openSystemSettings, SYSTEM_PAGE_PATHS } from "@/lib/system-settings";
import type { Agent, AgentToolAccess, AgentToolAccessPatch } from "@/lib/types";

import { groupTools, toolChanges, toolLabel } from "./tool-groups";

type Entry = {
  id: string;
  name: string;
  key: string;
  description: string;
  bound: boolean;
  available: boolean;
  reason?: string;
  disabled?: boolean;
  change: (enabled: boolean) => void;
};
type Group = {
  id: string;
  name: string;
  entries: Entry[];
  extra?: React.ReactNode;
  change: (enabled: boolean, entries: Entry[]) => void;
};

function ToolRow({ entry, busy, onDetails }: { entry: Entry; busy: boolean; onDetails: (entry: Entry) => void }) {
  return (
    <Field orientation="horizontal" className="min-w-0 gap-2" data-disabled={busy || entry.disabled}>
      <Checkbox
        id={entry.id}
        aria-label={`授权 ${entry.name}`}
        checked={entry.bound}
        disabled={busy || entry.disabled}
        onCheckedChange={(checked) => entry.change(checked === true)}
      />
      <div className="min-w-0 flex-1">
        <FieldLabel htmlFor={entry.id} className="break-words">
          {entry.name}
        </FieldLabel>
        <FieldDescription className="truncate" title={entry.key}>
          {entry.key}
        </FieldDescription>
        {entry.bound && !entry.available && <Badge variant="outline">暂不可用</Badge>}
      </div>
      <Button variant="ghost" size="icon-sm" aria-label={`查看 ${entry.name} 说明`} onClick={() => onDetails(entry)}>
        <Info />
      </Button>
    </Field>
  );
}

export default function ToolAccessPanel({
  initialAgentKey,
  initialCategory = "tools",
}: {
  initialAgentKey?: string;
  initialCategory?: string;
}) {
  const active = useSettingsPanelActive();
  const [category, setCategory] = React.useState(
    ["tools", "mcp", "skills"].includes(initialCategory) ? initialCategory : "tools",
  );
  React.useEffect(() => {
    if (["tools", "mcp", "skills"].includes(initialCategory)) {
      setCategory(initialCategory);
      setQuery("");
      setFilter("all");
      setExpanded(initialCategory === "skills" ? ["skills"] : ["files"]);
      setDetails(null);
    }
  }, [initialCategory]);
  const [agents, setAgents] = React.useState<Agent[]>([]);
  const [selected, setSelected] = React.useState(initialAgentKey ?? "");
  const [data, setData] = React.useState<AgentToolAccess | null>(null);
  const [loading, setLoading] = React.useState(true),
    [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState("");
  const [query, setQuery] = React.useState(""),
    [filter, setFilter] = React.useState("all");
  const [expanded, setExpanded] = React.useState<string[]>([initialCategory === "skills" ? "skills" : "files"]);
  const [details, setDetails] = React.useState<Entry | null>(null);
  const [revision, refresh] = React.useReducer((n) => n + 1, 0);
  const saving = React.useRef(false),
    request = React.useRef(0);
  React.useEffect(() => {
    if (initialAgentKey) setSelected(initialAgentKey);
  }, [initialAgentKey]);
  React.useEffect(() => {
    void revision; // Refresh also reloads the current authorization snapshot.
    if (!active) return;
    const id = ++request.current;
    setLoading(true);
    setError("");
    setData(null);
    setDetails(null);
    void (async () => {
      try {
        const list = await api.agents();
        if (id !== request.current) return;
        setAgents(list);
        const key = list.some((a) => a.key === selected) ? selected : list[0]?.key;
        if (!key) return;
        if (key !== selected) {
          setSelected(key);
          return;
        }
        const next = await api.agentToolAccess(key);
        if (id === request.current) setData(next);
      } catch (e) {
        if (id === request.current) setError((e as Error).message);
      } finally {
        if (id === request.current) setLoading(false);
      }
    })();
    return () => {
      request.current++;
    };
  }, [active, selected, revision]);

  async function change(changes: AgentToolAccessPatch[]) {
    if (!data || saving.current || !changes.length) return;
    saving.current = true;
    setBusy(true);
    setError("");
    const key = data.agent.key,
      id = request.current;
    let saved = false;
    try {
      await api.updateAgentToolAccess(key, changes);
      saved = true;
      const next = await api.agentToolAccess(key);
      if (id === request.current) setData(next);
      toast.success("资源授权已保存");
    } catch (e) {
      if (id === request.current) {
        setError(
          `${saved ? "已保存，但读取结果失败，请刷新：" : "操作未完成，请刷新确认授权后重试："}${(e as Error).message}`,
        );
        // A connection can fail after the server committed. Never leave stale controls editable.
        setData(null);
      }
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  const groups: Group[] =
    data && category === "tools"
      ? groupTools(data.tools).map((group) => ({
          id: group.id,
          name: group.name,
          entries: group.items.map((t) => ({
            id: `grant-${t.key}`,
            name: toolLabel(t),
            key: t.key,
            description: t.description,
            bound: t.bound,
            available: t.available,
            reason: t.reason,
            change: (enabled: boolean) => void change(toolChanges([t], enabled, group.capability)),
          })),
          extra: (group.capability || group.id === "search") && (
            <div className="flex flex-wrap items-center gap-2 pb-3">
              {group.capability && !data.capabilities[group.capability] && group.items.some((t) => t.bound) && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void change([{ kind: "capability", key: group.capability!, enabled: true }])}
                >
                  开启此 Agent 的{group.name}能力
                </Button>
              )}
              {group.id === "search" && (
                <Button variant="outline" size="sm" onClick={() => openSystemSettings("web-search")}>
                  配置搜索来源
                </Button>
              )}
              {group.capability && <FieldDescription>勾选工具时自动开启对应能力。</FieldDescription>}
            </div>
          ),
          change: (enabled, entries) =>
            void change(
              toolChanges(
                group.items.filter((t) => entries.some((e) => e.key === t.key)),
                enabled,
                group.capability,
              ),
            ),
        }))
      : [];
  if (data && category === "skills")
    groups.push({
      id: "skills",
      name: "Skill",
      entries: (data.skills ?? []).map((skill) => ({
        id: `grant-skill-${skill.name}`,
        name: skill.name,
        key: skill.name,
        description: skill.description,
        bound: skill.bound,
        available: skill.available,
        reason: skill.reason,
        disabled: !skill.loadable && !skill.bound,
        change: (enabled) => void change([{ kind: "skill", name: skill.name, enabled }]),
      })),
      change: (enabled, entries) =>
        void change(entries.filter((e) => e.bound !== enabled).map((e) => ({ kind: "skill", name: e.key, enabled }))),
    });
  const matchesFilter = (bound: boolean, available: boolean) =>
    filter === "all" ||
    (filter === "authorized" && bound) ||
    (filter === "unbound" && !bound) ||
    (filter === "unavailable" && bound && !available);
  const serviceAvailable = (server: AgentToolAccess["mcp"][number]) =>
    !!data?.agent.enabled && server.enabled && server.supported;
  const mcpVisible = (data?.mcp ?? []).filter((server) => {
    const text = [server.name, ...server.tools.flatMap((t) => [t.name, t.description])].join(" ").toLowerCase();
    return (
      text.includes(query.trim().toLowerCase()) && matchesFilter(server.scope !== "none", serviceAvailable(server))
    );
  });
  const all = groups.flatMap((g) => g.entries),
    authorized = all.filter((t) => t.bound).length,
    unavailable =
      category === "mcp"
        ? (data?.mcp ?? []).filter((server) => server.scope !== "none" && !serviceAvailable(server)).length
        : all.filter((t) => t.bound && !t.available).length;
  const isMcp = category === "mcp";
  const searching = !!query.trim() || filter !== "all";
  const visible = groups
    .map((g) => ({
      ...g,
      entries: g.entries.filter((t) => {
        const matches = (g.name + " " + t.name + " " + t.key + " " + t.description)
          .toLowerCase()
          .includes(query.trim().toLowerCase());
        return (
          matches &&
          (filter === "all" ||
            (filter === "authorized" && t.bound) ||
            (filter === "unbound" && !t.bound) ||
            (filter === "unavailable" && t.bound && !t.available))
        );
      }),
    }))
    .filter((g) => g.entries.length || (!searching && g.id.startsWith("mcp-")));
  return (
    <div className="@container flex min-w-0 flex-col gap-4">
      <FieldGroup className="gap-2">
        <Field>
          <FieldLabel>选择 Agent</FieldLabel>
          <Select
            value={selected}
            disabled={busy}
            onValueChange={(value) => {
              setSelected(value);
              setQuery("");
              setFilter("all");
            }}
          >
            <SelectTrigger aria-label="选择 Agent" className="w-full">
              <SelectValue placeholder="选择 Agent" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {agents.map((agent) => (
                  <SelectItem key={agent.key} value={agent.key}>
                    {agent.name} · {agent.key}
                    {!agent.enabled && "（停用）"}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
      </FieldGroup>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>授权更新未确认</AlertTitle>
          <AlertDescription>
            {error}
            <Button variant="outline" size="sm" disabled={busy} onClick={refresh}>
              重新读取
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {loading ? (
        <div role="status" aria-label="正在读取资源授权">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="mt-3 h-48 w-full" />
        </div>
      ) : data ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-semibold">{data.agent.name}的资源授权</h2>
              <p className="text-sm text-muted-foreground">
                {isMcp
                  ? `已授权 ${data.mcp.filter((server) => server.scope !== "none").length} / ${data.mcp.length} 个服务`
                  : `已授权 ${authorized} / ${all.length} 项${unavailable > 0 ? `，其中 ${unavailable} 项暂不可用` : ""}`}
              </p>
            </div>
            <Button variant="ghost" size="sm" disabled={busy} onClick={refresh}>
              <RefreshCw data-icon="inline-start" />
              刷新
            </Button>
          </div>
          {!data.agent.enabled && (
            <Alert>
              <AlertTitle>此 Agent 已停用</AlertTitle>
              <AlertDescription>可以调整授权，启用 Agent 后生效。</AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ToggleGroup
              type="single"
              variant="outline"
              value={category}
              aria-label="资源类型"
              onValueChange={(value) => {
                if (value) {
                  setCategory(value);
                  setDetails(null);
                  setQuery("");
                  setFilter("all");
                  setExpanded(value === "skills" ? ["skills"] : ["files"]);
                }
              }}
            >
              <ToggleGroupItem value="tools">工具</ToggleGroupItem>
              <ToggleGroupItem value="mcp">MCP 服务</ToggleGroupItem>
              <ToggleGroupItem value="skills">Skill</ToggleGroupItem>
            </ToggleGroup>
            <Button asChild variant="outline" size="sm">
              <Link href={SYSTEM_PAGE_PATHS[category === "mcp" ? "mcp" : category === "skills" ? "skills" : "tools"]}>
                管理{category === "mcp" ? "服务" : category === "skills" ? "技能文件" : "工具配置"}
              </Link>
            </Button>
          </div>
          <FieldDescription>
            在这里设置每个 Agent 可使用的资源；资源自身的配置、启停与文件在对应管理页维护。
          </FieldDescription>
          <FieldGroup className="gap-2">
            <Field>
              <FieldLabel htmlFor="tool-access-search" className="sr-only">
                搜索资源
              </FieldLabel>
              <Input
                id="tool-access-search"
                placeholder="搜索名称或说明…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </Field>
          </FieldGroup>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ToggleGroup
              type="single"
              size="sm"
              value={filter}
              onValueChange={(value) => {
                if (value) setFilter(value);
              }}
              aria-label="筛选资源"
            >
              <ToggleGroupItem value="all">全部</ToggleGroupItem>
              <ToggleGroupItem value="authorized">已授权</ToggleGroupItem>
              <ToggleGroupItem value="unbound">未授权</ToggleGroupItem>
              <ToggleGroupItem value="unavailable">不可用{unavailable > 0 && ` ${unavailable}`}</ToggleGroupItem>
            </ToggleGroup>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setExpanded(groups.some((g) => expanded.includes(g.id)) ? [] : groups.map((g) => g.id))}
              disabled={searching}
              className={isMcp ? "hidden" : undefined}
            >
              {groups.some((g) => expanded.includes(g.id)) ? "收起全部" : "展开全部"}
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{isMcp ? "授权整个服务，包含现有与后续发现的工具。" : "分组勾选仅修改当前显示的项目。"}</span>
            <span role="status" className="flex items-center gap-1">
              {busy ? (
                <>
                  <LoaderCircle className="size-3 animate-spin" />
                  保存中…
                </>
              ) : (
                <>
                  <Check className="size-3" />
                  修改自动保存
                </>
              )}
            </span>
          </div>
          {isMcp && (
            <div className="flex flex-col gap-3">
              {mcpVisible.map((server) => (
                <Card key={server.id}>
                  <CardHeader>
                    <div className="flex min-w-0 items-start justify-between gap-4">
                      <div className="flex min-w-0 flex-col gap-2">
                        <CardTitle className="break-all">{server.name}</CardTitle>
                        <div className="flex flex-wrap gap-2">
                          <Badge variant={server.scope === "none" ? "outline" : "secondary"}>
                            {server.scope === "all"
                              ? "整个服务已授权"
                              : server.scope === "partial"
                                ? "部分授权（旧配置）"
                                : "未授权"}
                          </Badge>
                          {!server.enabled && <Badge variant="outline">服务已停用</Badge>}
                          {!server.supported && <Badge variant="outline">此 Agent 不支持</Badge>}
                        </div>
                      </div>
                      <Switch
                        aria-label={`授权 MCP 服务 ${server.name}`}
                        checked={server.scope !== "none"}
                        disabled={busy || (!server.supported && server.scope === "none")}
                        onCheckedChange={(enabled) =>
                          void change([{ kind: "mcp", server_id: server.id, mode: enabled ? "all" : "none" }])
                        }
                      />
                    </div>
                    <CardDescription>
                      {server.tools.some((t) => t.cached)
                        ? `目录包含 ${server.tools.filter((t) => t.cached).length} 个工具`
                        : "尚未发现工具，可以先授权服务，连接后自动发现。"}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="flex min-w-0 flex-col gap-3">
                    {server.scope === "partial" && (
                      <Alert>
                        <AlertDescription>
                          已保留原来的单工具权限。
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy || !server.supported}
                            onClick={() => void change([{ kind: "mcp", server_id: server.id, mode: "all" }])}
                          >
                            授权整个服务
                          </Button>
                        </AlertDescription>
                      </Alert>
                    )}
                    {!!server.tools.length && (
                      <Accordion type="single" collapsible>
                        <AccordionItem value="catalog">
                          <AccordionTrigger>查看工具目录</AccordionTrigger>
                          <AccordionContent>
                            <div className="flex max-h-72 flex-col gap-3 overflow-y-auto">
                              {server.tools.map((tool) => (
                                <div key={tool.name} className="flex min-w-0 items-start justify-between gap-3">
                                  <div className="min-w-0">
                                    <p className="break-all font-mono text-xs">{tool.name}</p>
                                    <p className="whitespace-pre-wrap break-words text-muted-foreground text-xs">
                                      {tool.description || "暂无说明"}
                                    </p>
                                  </div>
                                  <Badge variant="outline">
                                    {!tool.cached ? "目录已移除" : tool.bound ? "已授权" : "未授权"}
                                  </Badge>
                                </div>
                              ))}
                            </div>
                          </AccordionContent>
                        </AccordionItem>
                      </Accordion>
                    )}
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
          {!isMcp && (
            <Accordion
              type="multiple"
              value={searching ? visible.map((g) => g.id) : expanded}
              onValueChange={setExpanded}
            >
              {visible.map((group) => {
                const editable = group.entries.filter((e) => !e.disabled),
                  count = editable.filter((e) => e.bound).length;
                const checked =
                  editable.length > 0 && count === editable.length ? true : count > 0 ? "indeterminate" : false;
                return (
                  <AccordionItem key={group.id} value={group.id}>
                    <div className="flex items-center gap-3">
                      <Checkbox
                        aria-label={`授权 ${group.name}（当前 ${editable.length} 项）`}
                        disabled={busy || !editable.length}
                        checked={checked}
                        onCheckedChange={(value) => group.change(value === true, editable)}
                      />
                      <div className="min-w-0 flex-1">
                        <AccordionTrigger>
                          <span className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="break-all">{group.name}</span>
                            <Badge variant="secondary">
                              已授权 {group.entries.filter((e) => e.bound).length} / {group.entries.length}
                            </Badge>
                            {group.entries.some((e) => e.bound && !e.available) && (
                              <Badge variant="outline">有不可用项</Badge>
                            )}
                          </span>
                        </AccordionTrigger>
                      </div>
                    </div>
                    <AccordionContent className="pl-1 pt-2">
                      {group.extra}
                      <FieldGroup className="grid grid-cols-1 gap-x-6 gap-y-4 @min-[480px]:grid-cols-2">
                        {group.entries.map((entry) => (
                          <ToolRow key={entry.id} entry={entry} busy={busy} onDetails={setDetails} />
                        ))}
                      </FieldGroup>
                    </AccordionContent>
                  </AccordionItem>
                );
              })}
            </Accordion>
          )}
          {!(isMcp ? mcpVisible : visible).length && (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>没有匹配的资源</EmptyTitle>
                <EmptyDescription>调整搜索或筛选条件。</EmptyDescription>
              </EmptyHeader>
              <Button
                variant="outline"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                显示全部资源
              </Button>
            </Empty>
          )}
          <FieldDescription>
            授权由所有任务与会话共享。新增工具和 MCP 在下次执行或恢复时加载，Skill 在新会话中加载；撤销会阻止后续使用。
          </FieldDescription>
        </>
      ) : (
        !error && (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>暂无 Agent</EmptyTitle>
              <EmptyDescription>创建 Agent 后即可管理资源授权。</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )
      )}
      <SettingsPanelDialog
        open={!!details}
        onOpenChange={(open) => {
          if (!open) setDetails(null);
        }}
      >
        <DialogContent className="max-h-[80dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{details?.name}</DialogTitle>
            <DialogDescription>{details?.key}</DialogDescription>
          </DialogHeader>
          {details?.bound && !details.available && (
            <Alert>
              <AlertTitle>已授权，但暂不可用</AlertTitle>
              <AlertDescription>{details.reason ?? "当前配置或会话条件不满足。"}</AlertDescription>
            </Alert>
          )}
          <p className="whitespace-pre-wrap break-words text-sm">
            {details?.description?.trim() ? details.description : "暂无资源说明。"}
          </p>
        </DialogContent>
      </SettingsPanelDialog>
    </div>
  );
}
