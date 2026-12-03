"use client";

import * as React from "react";
import Link from "next/link";
import { Info, RefreshCw, Check, LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { Agent, AgentToolAccess, AgentToolAccessPatch } from "@/lib/types";
import { useSettingsPanelActive } from "@/components/system-settings/panel-scope";
import { openSystemSettings, SYSTEM_PAGE_PATHS } from "@/lib/system-settings";
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from "@/components/ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel, FieldDescription } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { groupTools, toolLabel, toolChanges } from "./tool-groups";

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

export default function ToolAccessPanel({ initialAgentKey }: { initialAgentKey?: string }) {
  const active = useSettingsPanelActive();
  const [agents, setAgents] = React.useState<Agent[]>([]);
  const [selected, setSelected] = React.useState(initialAgentKey ?? "");
  const [data, setData] = React.useState<AgentToolAccess | null>(null);
  const [loading, setLoading] = React.useState(true),
    [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState("");
  const [query, setQuery] = React.useState(""),
    [filter, setFilter] = React.useState("all");
  const [expanded, setExpanded] = React.useState<string[]>(["files"]);
  const [details, setDetails] = React.useState<Entry | null>(null);
  const [revision, refresh] = React.useReducer((n) => n + 1, 0);
  const saving = React.useRef(false),
    request = React.useRef(0);
  React.useEffect(() => {
    if (initialAgentKey) setSelected(initialAgentKey);
  }, [initialAgentKey]);
  React.useEffect(() => {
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
      toast.success("工具授权已保存");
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
  const groups: Group[] = data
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
        extra: group.capability && (
          <div className="flex flex-wrap items-center gap-2 pb-3">
            {group.capability === "web_search" && !data.capabilities.web_search_enabled && (
              <FieldDescription>
                系统网络搜索已关闭。
                <Button variant="link" size="sm" onClick={() => openSystemSettings("web-search")}>
                  前往开启
                </Button>
              </FieldDescription>
            )}
            {!data.capabilities[group.capability] && group.items.some((t) => t.bound) && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void change([{ kind: "capability", key: group.capability!, enabled: true }])}
              >
                开启此 Agent 的{group.name}能力
              </Button>
            )}
            {group.capability === "web_search" && (
              <Button variant="outline" size="sm" onClick={() => openSystemSettings("web-search")}>
                配置搜索来源
              </Button>
            )}
            <FieldDescription>勾选工具时自动开启对应能力。</FieldDescription>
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
  for (const server of data?.mcp ?? []) {
    groups.push({
      id: `mcp-${server.id}`,
      name: `MCP · ${server.name}`,
      entries: server.tools.map((t) => ({
        id: `grant-mcp-${server.id}-${t.name}`,
        name: t.name,
        key: server.name,
        description: t.description,
        bound: t.bound,
        available: t.available,
        reason: !server.enabled
          ? "MCP 服务已停用"
          : !server.supported
            ? "此 Agent 不支持 MCP"
            : !data?.agent.enabled
              ? "Agent 已停用"
              : !t.cached
                ? "工具已不在缓存目录中"
                : "连接服务后可使用",
        disabled: !server.supported || (!t.cached && !t.bound),
        change: (enabled) => void change([{ kind: "mcp_tool", server_id: server.id, tool: t.name, enabled }]),
      })),
      extra: (
        <FieldGroup className="gap-2 pb-3">
          <Field orientation="horizontal">
            <Switch
              id={`future-${server.id}`}
              disabled={busy || !server.supported}
              checked={server.mode === "all"}
              onCheckedChange={(enabled) => {
                const changes: AgentToolAccessPatch[] = [
                  {
                    kind: "mcp",
                    server_id: server.id,
                    mode: enabled ? "all" : server.tools.some((t) => t.cached) ? "selected" : "none",
                  },
                ];
                // Switching future grants on preserves every existing per-tool exclusion.
                if (enabled)
                  changes.push(
                    ...server.tools
                      .filter((t) => !t.bound)
                      .map((t) => ({ kind: "mcp_tool" as const, server_id: server.id, tool: t.name, enabled: false })),
                  );
                void change(changes);
              }}
            />
            <div>
              <FieldLabel htmlFor={`future-${server.id}`}>自动授权未来新增工具</FieldLabel>
              <FieldDescription>当前工具仍按下方勾选结果授权。</FieldDescription>
            </div>
          </Field>
          {!server.enabled && <FieldDescription>服务已停用，授权配置仍会保存。</FieldDescription>}
          {!server.tools.length && (
            <FieldDescription>尚无可授权的工具。可先开启自动授权，或到 MCP 页面刷新列表。</FieldDescription>
          )}
          <Button asChild variant="link" size="sm" className="self-start">
            <Link href={SYSTEM_PAGE_PATHS.mcp}>管理服务与刷新目录</Link>
          </Button>
        </FieldGroup>
      ),
      change: (enabled, entries) => {
        if (!enabled && !query.trim() && filter === "all")
          void change([{ kind: "mcp", server_id: server.id, mode: "none" }]);
        else
          void change(
            entries
              .filter((e) => !e.disabled && e.bound !== enabled)
              .map((e) => ({ kind: "mcp_tool", server_id: server.id, tool: e.name, enabled })),
          );
      },
    });
  }
  const all = groups.flatMap((g) => g.entries),
    authorized = all.filter((t) => t.bound).length,
    unavailable = all.filter((t) => t.bound && !t.available).length;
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
          <ToggleGroup
            type="single"
            variant="outline"
            value={selected}
            disabled={busy}
            onValueChange={(value) => {
              if (value) {
                setSelected(value);
                setQuery("");
                setFilter("all");
              }
            }}
            aria-label="选择 Agent"
            className="flex-wrap"
          >
            {agents.map((a) => (
              <ToggleGroupItem key={a.key} value={a.key} aria-label={`选择 ${a.name} · ${a.key}`} title={a.key}>
                {selected === a.key && <Check data-icon="inline-start" />}
                {a.name}
                {!a.enabled && "（停用）"}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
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
        <div role="status" aria-label="正在读取工具授权">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="mt-3 h-48 w-full" />
        </div>
      ) : data ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-semibold">{data.agent.name}可以使用的工具</h2>
              <p className="text-sm text-muted-foreground">
                已授权 {authorized} / {all.length} 项{unavailable > 0 && `，其中 ${unavailable} 项暂不可用`}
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
          <FieldGroup className="gap-2">
            <Field>
              <FieldLabel htmlFor="tool-access-search" className="sr-only">
                搜索工具
              </FieldLabel>
              <Input
                id="tool-access-search"
                placeholder="搜索中文名称、工具名或 MCP 服务…"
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
              aria-label="筛选工具"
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
            >
              {groups.some((g) => expanded.includes(g.id)) ? "收起全部" : "展开全部"}
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>点击分组展开；分组勾选仅修改当前显示的工具。</span>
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
          {!visible.length && (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>没有匹配的工具</EmptyTitle>
                <EmptyDescription>调整搜索或筛选条件。</EmptyDescription>
              </EmptyHeader>
              <Button
                variant="outline"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                显示全部工具
              </Button>
            </Empty>
          )}
          <FieldDescription>
            新增授权在下次执行或恢复会话时加载；撤销会阻止后续工具调用。全局启停、角色和任务范围限制仍然生效。
          </FieldDescription>
        </>
      ) : (
        !error && (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>暂无 Agent</EmptyTitle>
              <EmptyDescription>创建 Agent 后即可管理工具授权。</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )
      )}
      <Dialog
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
          <p className="whitespace-pre-wrap break-words text-sm">{details?.description || "暂无工具说明。"}</p>
        </DialogContent>
      </Dialog>
    </div>
  );
}
