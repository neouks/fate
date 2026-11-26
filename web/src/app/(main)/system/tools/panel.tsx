"use client";
import {SettingsPanelSheet as Sheet} from "@/components/system-settings/panel-scope";

import * as React from "react";
import { toast } from "sonner";
import { PlayIcon, PlusIcon, RotateCcwIcon, SaveIcon, SearchIcon, Trash2Icon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import type { Agent, CustomToolKind, Tool, RoleToolPreview } from "@/lib/types";

// Show both platform and pi tools; MCP resources remain in MCP settings.
// Older catalogs may omit source.
const NON_PLATFORM_LEGACY_KEYS = new Set([
  "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
]);
const isPlatformTool = (tool: Tool) =>
  tool.system && (tool.source ? (tool.source === "platform" || tool.source === "pi") : !NON_PLATFORM_LEGACY_KEYS.has(tool.key));

// Traffic tools are host tools gated by the global 流量捕获 switch: bindable, but
// only usable when capture is on. Keep in sync with traffic.SeedToolMetas.
const TRAFFIC_TOOL_KEYS = new Set(["traffic_search", "traffic_get"]);

// ToolEditor is the full edit form for one tool, rendered inside the drawer.
function ToolEditor({
  tool,
  agents,
  roles,
  captureOn,
  onSaved,
  onClose,
}: {
  tool: Tool;
  agents: Agent[];
  roles: RoleToolPreview[];
  captureOn: boolean;
  onSaved: () => void;
  onClose: () => void;
}) {
  // traffic tools can't be bound/enabled until the global 流量捕获 switch is on.
  const trafficGated = TRAFFIC_TOOL_KEYS.has(tool.key) && !captureOn;
  const initialDescription = tool.description_source === "builtin" ? "" : tool.description;
  const [description, setDescription] = React.useState(initialDescription);
  const previews = roles.filter((r) => r.schemas?.[tool.key]);
  const [previewRole, setPreviewRole] = React.useState(previews[0]?.role ?? "");
  const preview = previews.find((r) => r.role === previewRole) ?? previews[0];
  const schema = preview?.schemas?.[tool.key] ?? (Object.keys(tool.schema ?? {}).length ? tool.schema : null);
  const [bound, setBound] = React.useState<string[]>(tool.agents);
  const [enabled, setEnabled] = React.useState(tool.enabled);
  const [saving, setSaving] = React.useState(false);

  const toggleAgent = (k: string) => setBound((b) => (b.includes(k) ? b.filter((x) => x !== k) : [...b, k]));

  async function save() {
    setSaving(true);
    try {
      await api.saveTool(tool.key, {
        ...(description !== initialDescription ? { description } : {}),
        agents: bound,
        enabled,
      });
      toast.success(`已保存工具「${tool.key}」`);
      onSaved();
      onClose();
    } catch (e) {
      toast.error("保存失败：" + (e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  async function reset() {
    setSaving(true);
    try {
      await api.resetTool(tool.key);
      toast.success(`已恢复「${tool.key}」的默认说明`);
      onSaved();
      onClose();
    } catch (e) {
      toast.error("恢复失败：" + (e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4">
        {trafficGated && (
          <div className="border-amber-500/40 bg-amber-500/10 text-muted-foreground rounded-md border px-3 py-2 text-xs">
            该工具依赖<b>流量捕获</b>。请先在「系统配置」开启流量捕获，才能绑定给 Agent 并启用。
          </div>
        )}
        {/* binding + switch */}
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="grid gap-1.5">
            <Label className="text-muted-foreground text-xs">绑定 Agent（决定该工具给哪些 Agent）</Label>
            <div className="flex flex-wrap gap-3">
              {agents.map((ag) => (
                <label key={ag.key} htmlFor={`system-tool-agent-${ag.key}`} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    id={`system-tool-agent-${ag.key}`}
                    checked={bound.includes(ag.key)}
                    disabled={trafficGated}
                    onCheckedChange={() => toggleAgent(ag.key)}
                  />
                  {ag.name}
                  <span className="text-muted-foreground font-mono text-xs">{ag.key}</span>
                </label>
              ))}
              {agents.length === 0 && <span className="text-muted-foreground text-xs">（无 Agent）</span>}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Switch checked={enabled} onCheckedChange={setEnabled} id={`en-${tool.key}`} />
            <Label htmlFor={`en-${tool.key}`} className="text-sm">
              启用
            </Label>
          </div>
        </div>

        {/* description */}
        <Field>
          <FieldLabel htmlFor="tool-description">自定义说明（留空使用默认）</FieldLabel>
          <Textarea
            id="tool-description"
            className="font-mono text-xs"
            rows={6}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>

        <FieldGroup>
          {previews.length > 0 && <Field>
            <FieldLabel htmlFor="tool-preview-role">查看角色契约</FieldLabel>
            <Select value={preview?.role ?? ""} onValueChange={setPreviewRole}>
              <SelectTrigger id="tool-preview-role"><SelectValue /></SelectTrigger>
              <SelectContent><SelectGroup>
                {previews.map((r) => <SelectItem key={r.role} value={r.role}>{r.role}</SelectItem>)}
              </SelectGroup></SelectContent>
            </Select>
            <FieldDescription>当前配置的新会话预览，已有会话可能不同。</FieldDescription>
          </Field>}
          {preview?.descriptions?.[tool.key] && <Field>
            <FieldLabel>角色实际说明</FieldLabel>
            <p className="whitespace-pre-wrap text-sm">{preview.descriptions[tool.key]}</p>
          </Field>}
          <Field>
            <FieldLabel>{preview ? '完整参数 Schema（只读）' : '目录参数（非角色预览）'}</FieldLabel>
            {schema ? (
              <pre className="max-h-96 overflow-auto rounded-md border p-3 text-xs" tabIndex={0} aria-label="参数 Schema">{JSON.stringify(schema, null, 2)}</pre>
            ) : (
              <FieldDescription>该工具未在当前角色预览中装配。</FieldDescription>
            )}
          </Field>
        </FieldGroup>
      </div>

      <Separator className="mt-4" />
      <div className="flex flex-wrap gap-2 p-4">
        <Button size="sm" onClick={save} disabled={saving}>
          <SaveIcon /> 保存
        </Button>
        <Button size="sm" variant="outline" disabled={saving} onClick={reset}>
          <RotateCcwIcon /> 恢复默认说明
        </Button>
      </div>
    </div>
  );
}

// ToolGridCard is one clickable tile in the catalog grid.
function ToolGridCard({ tool, onClick }: { tool: Tool; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="hover:border-primary/50 hover:bg-muted/40 focus-visible:ring-ring flex flex-col gap-2 rounded-lg border p-4 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm font-medium">{tool.key}</span>
        {tool.system ? (
          <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
            平台
          </Badge>
        ) : (
          <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
            自定义·{tool.kind}
          </Badge>
        )}
        {tool.canonical_name && tool.canonical_name !== tool.key && <span className="text-xs text-muted-foreground">→ {tool.canonical_name}</span>}
        {tool.deferred && (
          <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
            默认按需
          </Badge>
        )}
        {!tool.enabled && (
          <Badge variant="outline" className="text-destructive px-1.5 py-0 text-[10px]">
            已停用
          </Badge>
        )}
        <Badge
          variant="secondary"
          className="ml-auto px-1.5 py-0 text-[10px] tabular-nums"
          title={tool.calls == null ? "历史统计未记录" : `保留日志中调用 ${tool.calls} 次；成功 ${tool.succeeded ?? 0}，失败 ${tool.failed ?? 0}，结果未记录 ${tool.unknown ?? 0}。不含已清理日志或未投递的记录。`}
        >
          调用 {tool.calls ?? "未记录"}
        </Badge>
      </div>
      <p className="text-muted-foreground line-clamp-1 h-4 text-xs">{tool.description || "（无描述）"}</p>
      <div className="mt-auto flex flex-wrap gap-1 pt-1">
        {tool.agents.length === 0 && <span className="text-muted-foreground text-[10px]">（未绑定 Agent）</span>}
        {tool.agents.map((a) => (
          <Badge key={a} variant="outline" title={tool.effective?.[a]?.reason} className="px-1.5 py-0 text-[10px]">
            {a}{tool.loading?.[a] ? ` · ${tool.loading[a] === "resident" ? "常驻" : "按需"}` : tool.effective?.[a]?.status === "unavailable" ? ` · 未生效：${tool.effective[a].reason}` : ""}
          </Badge>
        ))}
      </div>
    </button>
  );
}

export default function ToolsPage() {
  const [tools, setTools] = React.useState<Tool[]>([]);
  const [roles, setRoles] = React.useState<RoleToolPreview[]>([]);
  const [agents, setAgents] = React.useState<Agent[]>([]);
  const [captureOn, setCaptureOn] = React.useState(false);
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null);
  const [customEdit, setCustomEdit] = React.useState<Tool | "new" | null>(null);

  const reload = React.useCallback(() => {
    api
      .toolCatalog()
      .then((r) => { setTools(r.tools); setRoles(r.roles ?? []); })
      .catch((error: Error) => toast.error("工具列表读取失败：" + error.message));
  }, []);
  React.useEffect(() => {
    reload();
    api
      .agents()
      .then(setAgents)
      .catch(() => {
        /* optional page data */
      });
    api
      .settings()
      .then((s) => setCaptureOn(!!s.traffic_capture))
      .catch(() => {
        /* optional page data */
      });
  }, [reload]);

  const [query, setQuery] = React.useState("");

  const platformTools = tools.filter(isPlatformTool);
  const platformKeys = new Set(platformTools.map((t) => t.key));
  const selected = platformTools.find((t) => t.key === selectedKey) ?? null;
  const matchTool = React.useCallback(
    (t: Tool) => {
      const q = query.trim().toLowerCase();
      if (!q) return true;
      return (
        t.key.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.agents.some((a) => a.toLowerCase().includes(q))
      );
    },
    [query],
  );
  const currentPlatformTools = platformTools.filter((t) => t.implementation_status === "active" || !t.implementation_status);
  const systemTools = currentPlatformTools.filter(matchTool);
  const customTools = tools.filter((t) => !t.system && matchTool(t));
  const allSystemCount = currentPlatformTools.length;
  const allCustomCount = tools.filter((t) => !t.system).length;
  // clicking a built-in tool opens the binding drawer; a custom tool opens its full editor.
  const openTool = (t: Tool) => (t.system ? setSelectedKey(t.key) : setCustomEdit(t));

  return (
    <div className="flex flex-1 flex-col gap-4 md:gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="relative w-64">
          <SearchIcon className="text-muted-foreground absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2" />
          <Input
            className="h-8 pl-8 text-sm"
            placeholder="搜索工具名、描述、Agent…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      {roles.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>角色装配预览</CardTitle>
            <CardDescription>
              预览当前配置下的新任务会话。数量包含平台和 pi 工具；绑定不会覆盖角色限制，未生效项会显示原因。Schema 大小不含 MCP。
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {roles.map((r) => (
              <div key={r.role} className="rounded-md border p-3 text-sm">
                <strong>{r.role}</strong>
                <p>内置常驻 {r.resident.filter((key) => platformKeys.has(key)).length} · 内置按需 {r.deferred.filter((key) => platformKeys.has(key)).length}</p>
                <p className="text-muted-foreground text-xs">运行 Schema（含 pi 和自定义工具）{(r.schema_bytes.resident / 1024).toFixed(1)} KiB</p>
                <p className="text-muted-foreground text-xs">{r.policy_version}</p>
                {r.fallback && <p className="text-xs">{r.fallback}</p>}
              </div>
            ))}
          </CardContent>
        </Card>
      )}
      <Tabs defaultValue="system">
        <TabsList>
          <TabsTrigger value="system">现行工具</TabsTrigger>
          <TabsTrigger value="custom">自定义工具</TabsTrigger>
        </TabsList>

        <TabsContent value="system">
          <Card>
            <CardHeader>
              <CardTitle>内置工具（平台与 pi）</CardTitle>
              <CardDescription>
                {query.trim()
                  ? `${systemTools.length} / ${allSystemCount} 个匹配，点击卡片编辑描述、只读参数及 Agent 绑定`
                  : `共 ${allSystemCount} 个，点击卡片编辑描述、只读参数及 Agent 绑定`}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {systemTools.length === 0 ? (
                <p className="text-muted-foreground py-6 text-center text-sm">
                  {query.trim() ? "没有匹配的内置工具（平台与 pi）" : "暂无内置工具（平台与 pi）"}
                </p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {systemTools.map((t) => (
                    <ToolGridCard key={t.key} tool={t} onClick={() => openTool(t)} />
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="custom">
          <Card>
            <CardHeader>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <CardTitle>自定义工具</CardTitle>
                  <CardDescription>
                    {query.trim()
                      ? `${customTools.length} / ${allCustomCount} 个匹配，点击卡片编辑`
                      : `command（命令） / script（Python） / http（API），共 ${allCustomCount} 个，点击卡片编辑`}
                  </CardDescription>
                </div>
                <Button size="sm" onClick={() => setCustomEdit("new")}>
                  <PlusIcon /> 新建自定义工具
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {customTools.length === 0 ? (
                <p className="text-muted-foreground py-6 text-center text-sm">
                  {query.trim() ? "没有匹配的自定义工具" : "（暂无自定义工具，点击右上角「新建自定义工具」）"}
                </p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {customTools.map((t) => (
                    <ToolGridCard key={t.key} tool={t} onClick={() => openTool(t)} />
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Sheet open={!!selected} onOpenChange={(o) => !o && setSelectedKey(null)}>
        <SheetContent side="right" className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
          {selected && (
            <>
              <SheetHeader className="px-4">
                <SheetTitle className="font-mono">{selected.key}</SheetTitle>
                <SheetDescription>编辑描述、只读参数及 Agent 绑定</SheetDescription>
              </SheetHeader>
              <ToolEditor
                key={selected.key}
                tool={selected}
                agents={agents}
                roles={roles}
                captureOn={captureOn}
                onSaved={reload}
                onClose={() => setSelectedKey(null)}
              />
            </>
          )}
        </SheetContent>
      </Sheet>

      <CustomToolDialog
        edit={customEdit}
        agents={agents}
        onClose={() => setCustomEdit(null)}
        onSaved={() => {
          setCustomEdit(null);
          reload();
        }}
      />
    </div>
  );
}

// ---- 自定义工具编辑器 ----

type ExecState = {
  command: string;
  code: string;
  method: string;
  url: string;
  headers: string;
  body: string;
  timeout_ms: string;
  proxy: string;
  use_recording_proxy: boolean;
};

function CustomToolDialog({
  edit,
  agents,
  onClose,
  onSaved,
}: {
  edit: Tool | "new" | null;
  agents: Agent[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const isNew = edit === "new";
  const tool = edit && edit !== "new" ? edit : null;
  const [key, setKey] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [kind, setKind] = React.useState<CustomToolKind>("command");
  const testAbort = React.useRef<AbortController | null>(null);
  React.useEffect(
    () => () => {
      testAbort.current?.abort();
    },
    [],
  );
  const [ex, setEx] = React.useState<ExecState>({
    command: "",
    code: "",
    method: "GET",
    url: "",
    headers: "",
    body: "",
    timeout_ms: "",
    proxy: "",
    use_recording_proxy: false,
  });
  const [schemaText, setSchemaText] = React.useState("");
  const [bound, setBound] = React.useState<string[]>([]);
  const [deferred, setDeferred] = React.useState(false);
  const [enabled, setEnabled] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [paramsText, setParamsText] = React.useState("");
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState<{
    output: string;
    is_error: boolean;
    duration_ms?: number;
  } | null>(null);

  // (re)load form state when opening.
  React.useEffect(() => {
    testAbort.current?.abort();
    testAbort.current = null;
    if (!edit) return;
    setParamsText("");
    setTestResult(null);
    setTesting(false);
    if (edit === "new") {
      setKey("");
      setDescription("");
      setKind("command");
      setEx({
        command: "",
        code: "",
        method: "GET",
        url: "",
        headers: "",
        body: "",
        timeout_ms: "",
        proxy: "",
        use_recording_proxy: false,
      });
      setSchemaText("");
      setBound([]);
      setDeferred(false);
      setEnabled(true);
      return;
    }
    const t = edit;
    const e = (t.exec ?? {}) as Record<string, unknown>;
    setKey(t.key);
    setDescription(t.description);
    setKind(t.kind === "script" || t.kind === "http" ? t.kind : "command");
    setEx({
      command: String(e.command ?? ""),
      code: String(e.code ?? ""),
      method: String(e.method ?? "GET"),
      url: String(e.url ?? ""),
      headers: e.headers ? JSON.stringify(e.headers, null, 2) : "",
      body: String(e.body ?? ""),
      timeout_ms: e.timeout_ms ? String(e.timeout_ms) : "",
      proxy: String(e.proxy ?? ""),
      use_recording_proxy: !!e.use_recording_proxy,
    });
    setSchemaText(t.schema && Object.keys(t.schema).length ? JSON.stringify(t.schema, null, 2) : "");
    setBound(t.agents ?? []);
    setDeferred(!!t.deferred);
    setEnabled(t.enabled);
  }, [edit]);

  const toggleAgent = (k: string) => setBound((b) => (b.includes(k) ? b.filter((x) => x !== k) : [...b, k]));

  function buildExec(): Record<string, unknown> {
    const t = ex.timeout_ms ? Number(ex.timeout_ms) : undefined;
    const previous = tool?.kind === kind ? { ...tool.exec } : {};
    if (kind === "command") {
      if (previous.legacy_shell_args === true && ex.command !== String(previous.command ?? "")) {
        delete previous.legacy_shell_args;
        delete previous.executable;
      }
      return { ...previous, command: ex.command, timeout_ms: t };
    }
    if (kind === "script") return { ...previous, code: ex.code, timeout_ms: t };
    let headers: Record<string, string> = {};
    if (ex.headers.trim()) {
      try {
        headers = JSON.parse(ex.headers);
      } catch {
        /* validated on save */
      }
    }
    return {
      ...previous,
      method: ex.method,
      url: ex.url,
      headers,
      body: ex.body,
      timeout_ms: t,
      proxy: ex.proxy,
      use_recording_proxy: ex.use_recording_proxy,
    };
  }

  async function save() {
    if (isNew && !/^[a-z][a-z0-9_]*$/.test(key.trim())) {
      toast.error("key 需小写字母开头，仅含小写字母/数字/下划线");
      return;
    }
    let schema: Record<string, unknown> = {};
    if (schemaText.trim()) {
      try {
        schema = JSON.parse(schemaText);
      } catch {
        toast.error("参数 JSON Schema 格式错误");
        return;
      }
    }
    if (kind === "http" && ex.headers.trim()) {
      try {
        JSON.parse(ex.headers);
      } catch {
        toast.error("headers JSON 格式错误");
        return;
      }
    }
    if (kind === "http") {
      const props = (schema as { properties?: Record<string, unknown> }).properties;
      if (!props || Object.keys(props).length === 0) {
        toast.error("http 工具必须提供参数 JSON Schema（含 properties，不能留空）");
        return;
      }
    }
    setSaving(true);
    const payload = {
      description,
      schema,
      agents: bound,
      enabled,
      kind,
      exec: buildExec(),
      deferred,
    };
    try {
      if (isNew) await api.createCustomTool({ key: key.trim(), ...payload });
      else await api.updateCustomTool(tool!.key, payload);
      toast.success(isNew ? "已创建自定义工具" : "已保存");
      onSaved();
    } catch (e) {
      toast.error("保存失败：" + (e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  async function del() {
    if (!tool) return;
    try {
      await api.deleteCustomTool(tool.key);
      toast.success("已删除");
      onSaved();
    } catch (e) {
      toast.error("删除失败：" + (e as Error).message);
    }
  }
  // runTest dry-runs the CURRENT form (unsaved) with the sample params, so a
  // template/script/request can be debugged before saving.
  async function runTest() {
    if (testing) return;
    const controller = new AbortController();
    testAbort.current = controller;
    let params: Record<string, unknown> = {};
    if (paramsText.trim()) {
      try {
        params = JSON.parse(paramsText);
      } catch {
        toast.error("测试参数 JSON 格式错误");
        return;
      }
    }
    if (kind === "http" && ex.headers.trim()) {
      try {
        JSON.parse(ex.headers);
      } catch {
        toast.error("headers JSON 格式错误");
        return;
      }
    }
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api.testCustomTool(
        { kind, exec: buildExec(), params },
        controller.signal,
      );
      if (testAbort.current === controller && !controller.signal.aborted) setTestResult(r);
    } catch (e) {
      if (testAbort.current === controller && !controller.signal.aborted)
        setTestResult({ output: (e as Error).message, is_error: true });
    } finally {
      if (testAbort.current === controller) setTesting(false);
    }
  }

  return (
    <Sheet open={!!edit} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="right"
        className="flex flex-col gap-0 p-0 data-[side=right]:w-full data-[side=right]:max-w-full data-[side=right]:sm:w-[45vw] data-[side=right]:sm:min-w-[480px] data-[side=right]:sm:max-w-[45vw]"
      >
        <SheetHeader className="px-4">
          <SheetTitle>{isNew ? "新建自定义工具" : `编辑 ${tool?.key}`}</SheetTitle>
          <SheetDescription>
            填写执行规格并绑定可使用此工具的 Agent。
          </SheetDescription>
        </SheetHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
          <div className="grid gap-1.5">
            <Label className="text-xs">Key</Label>
            <Input
              className="font-mono"
              placeholder="如 nmap_scan"
              value={key}
              disabled={!isNew}
              onChange={(e) => setKey(e.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label className="text-xs">描述(发给模型)</Label>
            <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>

          <div className="grid gap-1.5">
            <Label className="text-xs">类型</Label>
            <Select value={kind} onValueChange={(v) => setKind(v as CustomToolKind)}>
              <SelectTrigger className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="command">command（shell 命令模板）</SelectItem>
                  <SelectItem value="script">script（Python 脚本）</SelectItem>
                  <SelectItem value="http">http（API 请求）</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>

          {kind === "command" && (
            <div className="grid gap-1.5">
              <Label className="text-xs">
                命令模板（占位符 {"{param}"}，如 nmap -p {"{ports}"} {"{target}"}）
              </Label>
              <Textarea
                className="font-mono text-xs"
                rows={2}
                value={ex.command}
                onChange={(e) => setEx({ ...ex, command: e.target.value })}
              />
            </div>
          )}
          {kind === "script" && (
            <div className="grid gap-1.5">
              <Label className="text-xs">Python 正文（参数走 stdin JSON / os.environ["TOOL_X"]）</Label>
              <Textarea
                className="font-mono text-xs"
                rows={10}
                value={ex.code}
                placeholder={"import json,sys\nargs=json.load(sys.stdin)\nprint(...)"}
                onChange={(e) => setEx({ ...ex, code: e.target.value })}
              />
            </div>
          )}
          {kind === "http" && (
            <div className="grid gap-2">
              <div className="flex gap-2">
                <div className="grid gap-1.5">
                  <Label className="text-xs">Method</Label>
                  <Input
                    className="w-24"
                    value={ex.method}
                    onChange={(e) => setEx({ ...ex, method: e.target.value })}
                  />
                </div>
                <div className="grid flex-1 gap-1.5">
                  <Label className="text-xs">URL（可含 {"{param}"}）</Label>
                  <Input
                    className="font-mono text-xs"
                    value={ex.url}
                    onChange={(e) => setEx({ ...ex, url: e.target.value })}
                  />
                </div>
              </div>
              <div className="grid gap-1.5">
                <Label className="text-xs">Headers（JSON，可含 {"{param}"}）</Label>
                <Textarea
                  className="font-mono text-xs"
                  rows={2}
                  value={ex.headers}
                  placeholder={'{"Authorization": "Bearer {token}"}'}
                  onChange={(e) => setEx({ ...ex, headers: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label className="text-xs">Body（可含 {"{param}"}）</Label>
                <Textarea
                  className="font-mono text-xs"
                  rows={2}
                  value={ex.body}
                  onChange={(e) => setEx({ ...ex, body: e.target.value })}
                />
              </div>
              <div className="flex items-center gap-4">
                <div className="grid gap-1.5">
                  <Label className="text-xs">代理 URL（空=直连）</Label>
                  <Input
                    className="font-mono text-xs w-56"
                    value={ex.proxy}
                    onChange={(e) => setEx({ ...ex, proxy: e.target.value })}
                  />
                </div>
                <label htmlFor="custom-tool-recording-proxy" className="mt-4 flex items-center gap-2 text-sm">
                  <Checkbox
                    id="custom-tool-recording-proxy"
                    checked={ex.use_recording_proxy}
                    onCheckedChange={(v) => setEx({ ...ex, use_recording_proxy: !!v })}
                  />
                  走记录代理
                </label>
              </div>
            </div>
          )}

          <div className="flex items-center gap-3">
            <div className="grid gap-1.5">
              <Label className="text-xs">超时(ms，空=默认)</Label>
              <Input
                type="number"
                className="w-32"
                value={ex.timeout_ms}
                onChange={(e) => setEx({ ...ex, timeout_ms: e.target.value })}
              />
            </div>
          </div>

          <div className="grid gap-1.5">
            <Label className="text-xs">
              参数 JSON Schema
              {kind === "http" ? "（http 工具必填，需含 properties）" : "（留空 = 自动给 {args} 薄壳）"}
            </Label>
            <Textarea
              className="font-mono text-xs"
              rows={4}
              value={schemaText}
              placeholder={'{"type":"object","properties":{"target":{"type":"string"}},"required":["target"]}'}
              onChange={(e) => setSchemaText(e.target.value)}
            />
          </div>

          <div className="grid gap-1.5">
            <Label className="text-muted-foreground text-xs">绑定 Agent</Label>
            <div className="flex flex-wrap gap-3">
              {agents.map((a) => (
                <label key={a.key} htmlFor={`custom-tool-agent-${a.key}`} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    id={`custom-tool-agent-${a.key}`}
                    checked={bound.includes(a.key)}
                    onCheckedChange={() => toggleAgent(a.key)}
                  />
                  {a.name}
                  <span className="text-muted-foreground font-mono text-xs">{a.key}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-6">
            <label htmlFor="custom-tool-enabled" className="flex items-center gap-2 text-sm">
              <Switch id="custom-tool-enabled" checked={enabled} onCheckedChange={setEnabled} /> 启用
            </label>
            <label htmlFor="custom-tool-deferred" className="flex items-center gap-2 text-sm">
              <Switch id="custom-tool-deferred" checked={deferred} onCheckedChange={setDeferred} /> 按需加载
            </label>
          </div>

          <FieldDescription>开启后通过 tool_search 加载，关闭时默认常驻。Agent 的单独设置优先。未启用 tool_search 的 Agent 改用常驻。下次启动或恢复会话时生效。</FieldDescription>

          <FieldGroup className="gap-3 rounded-md border p-3">
            <Field>
              <FieldLabel htmlFor="custom-tool-test-input">
                测试运行（当前表单，不会保存）
              </FieldLabel>
              <Textarea
                id="custom-tool-test-input"
                className="font-mono"
                rows={2}
                value={paramsText}
                placeholder='示例参数 JSON，如 {"target":"example.com"}'
                onChange={(e) => setParamsText(e.target.value)}
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => runTest()}
                disabled={testing}
              >
                <PlayIcon />
                {testing ? "运行中…" : "测试运行"}
              </Button>
              {testing && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    testAbort.current?.abort();
                    setTesting(false);
                    setTestResult({ output: "已取消测试", is_error: true });
                  }}
                >
                  取消
                </Button>
              )}
            </div>
            {testResult && (
              <div role="status" className="flex flex-col gap-1">
                <span className="text-muted-foreground text-xs">
                  {testResult.is_error ? "失败" : "成功"}
                  {testResult.duration_ms != null ? ` · ${testResult.duration_ms} ms` : ""}
                </span>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
                  {testResult.output || "（无输出）"}
                </pre>
              </div>
            )}
          </FieldGroup>
        </div>

        <Separator />
        <div className="flex items-center gap-2 p-4">
          <Button size="sm" onClick={save} disabled={saving}>
            <SaveIcon /> {isNew ? "创建" : "保存"}
          </Button>
          {!isNew && (
            <Button size="sm" variant="outline" className="text-destructive" onClick={del}>
              <Trash2Icon /> 删除
            </Button>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
