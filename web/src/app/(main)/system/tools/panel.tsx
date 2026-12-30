"use client";
import { agentNameForRole } from "@/lib/agent-names";
import {ToolCallHistoryButton} from "@/components/tool-call-history";
import { ResourceAgentBindingDialog, type BindingResource } from "@/components/resource-agent-binding";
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
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { ServerFilePicker } from "@/components/server-file-picker";
import { openSystemSettings } from "@/lib/system-settings";
import type { CustomToolKind, Tool, RoleToolPreview } from "@/lib/types";

const WEB_SEARCH_TOOL = "web_search";
const WEB_SEARCH_COMPANIONS = new Map([
  ["fetch_content", "获取网页正文"],
  ["get_search_content", "读取已获取的内容"],
]);

// MCP resources remain in MCP settings.
// Older catalogs may omit source.
const NON_PLATFORM_LEGACY_KEYS = new Set([
  "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
]);
const isPlatformTool = (tool: Tool) =>
  tool.system && (tool.source ? ["platform", "pi", "pi-web-access"].includes(tool.source) : !NON_PLATFORM_LEGACY_KEYS.has(tool.key));
const isActiveTool = (tool: Tool) => !tool.implementation_status || tool.implementation_status === "active";

// ToolEditor is the full edit form for one tool, rendered inside the drawer.
function ToolEditor({
  tool,
  roles,
  companions,
  onSaved,
  onClose,
}: {
  tool: Tool;
  roles: RoleToolPreview[];
  companions: Tool[];
  onSaved: () => void;
  onClose: () => void;
}) {
  // traffic tools can't be bound/enabled until the global 流量捕获 switch is on.
  const initialDescription = tool.description_source === "builtin" ? "" : tool.description;
  const [description, setDescription] = React.useState(initialDescription);
  const previews = roles.filter((r) => r.schemas?.[tool.key]);
  const [previewRole, setPreviewRole] = React.useState(previews[0]?.role ?? "");
  const preview = previews.find((r) => r.role === previewRole) ?? previews[0];
  const schema = preview?.schemas?.[tool.key] ?? (Object.keys(tool.schema ?? {}).length ? tool.schema : null);
  const [enabled, setEnabled] = React.useState(tool.enabled);
  const [saving, setSaving] = React.useState(false);


  async function save() {
    setSaving(true);
    try {
      await api.saveTool(tool.key, {
        ...(description !== initialDescription ? { description } : {}),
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
        {/* binding + switch */}
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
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
                {previews.map((r) => <SelectItem key={r.role} value={r.role}>{agentNameForRole(r.role) ?? r.role}</SelectItem>)}
              </SelectGroup></SelectContent>
            </Select>
            <FieldDescription>当前配置的新会话预览，已有会话可能不同。</FieldDescription>
          </Field>}
          {tool.key === WEB_SEARCH_TOOL && (
            <Field>
              <FieldTitle>配套能力</FieldTitle>
              <dl className="flex flex-col gap-2 text-sm">
                {[...WEB_SEARCH_COMPANIONS].map(([key, title]) => {
                  const companion = companions.find((item) => item.key === key);
                  const state = preview ? companion?.effective?.[preview.role] : undefined;
                  const status = !companion ? "未登记" : !companion.enabled ? "已停用"
                    : state?.status === "unavailable" ? state.reason ?? "当前角色不可用"
                    : state?.status === "resident" ? "当前角色可用" : "已启用";
                  return (
                    <div key={key} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <dt>{title} <code className="text-xs text-muted-foreground">{key}</code></dt>
                      <dd className="text-xs text-muted-foreground">{status}{companion&&<ToolCallHistoryButton target={{kind:"tools",key:companion.key,name:companion.key}} count={companion.calls}/>}</dd>
                    </div>
                  );
                })}
              </dl>
            </Field>
          )}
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
function ToolGridCard({ tool, onClick, onBind }: { tool: Tool; onClick: () => void; onBind: () => void }) {
  return (
    <div className="flex min-w-0 flex-col rounded-lg border">
    <button
      type="button"
      onClick={onClick}
      className="hover:border-primary/50 hover:bg-muted/40 focus-visible:ring-ring flex flex-1 flex-col gap-2 rounded-lg p-4 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none"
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
        {!tool.enabled && (
          <Badge variant="outline" className="text-destructive px-1.5 py-0 text-[10px]">
            已停用
          </Badge>
        )}

      </div>
      <p className="text-muted-foreground line-clamp-1 h-4 text-xs">{tool.description || "（无描述）"}</p>
      <div className="mt-auto flex flex-wrap gap-1 pt-1">
        {tool.agents.length === 0 && <span className="text-muted-foreground text-[10px]">未绑定 Agent</span>}
        {tool.agents.map((agent) => {
          const state = tool.effective?.[agent];
          return (
            <Badge key={agent} variant="outline" title={state?.reason} className="px-1.5 py-0 text-[10px]">
              {agentNameForRole(agent) ?? agent}{state?.status === "unavailable" && ` · 未生效：${state.reason}`}
            </Badge>
          );
        })}
      </div>
    </button>
    <div className="flex flex-wrap items-center justify-between gap-1 border-t px-2 py-1">
      <Button type="button" variant="ghost" size="sm" aria-label={`绑定 Agent · ${tool.key}`} onClick={onBind}>绑定 Agent</Button>
      <ToolCallHistoryButton target={{kind:"tools",key:tool.key,name:tool.key}} count={tool.calls}/>
    </div>
    </div>
  );
}

export default function ToolsPage() {
  const [tools, setTools] = React.useState<Tool[]>([]);
  const [roles, setRoles] = React.useState<RoleToolPreview[]>([]);
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null);
  const [customEdit, setCustomEdit] = React.useState<Tool | "new" | null>(null);
  const [binding, setBinding] = React.useState<BindingResource | null>(null);
  const bindTool = (key: string) => setBinding({ kind: "tool", id: key, name: key });

  const reload = React.useCallback(() => {
    api
      .toolCatalog()
      .then((r) => { setTools(r.tools); setRoles(r.roles ?? []); })
      .catch((error: Error) => toast.error("工具列表读取失败：" + error.message));
  }, []);
  React.useEffect(() => {
    reload();
  }, [reload]);

  React.useEffect(() => {
    let active = true;
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const { tools: counts } = await api.toolUsageStats();
        if (active) setTools(current => current.map(tool => {
          const count = counts.find(item => item.key === tool.key && item.registration_id === tool.registration_id);
          return count ? { ...tool, ...count } : tool;
        }));
      } catch { /* Retain the last confirmed counts until the next refresh. */ }
      finally { pending = false; }
    };
    const timer = setInterval(refresh, 10000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  const [query, setQuery] = React.useState("");

  const builtinTools = tools.filter((tool) => isPlatformTool(tool) && isActiveTool(tool));
  const companions = builtinTools.filter((tool) => WEB_SEARCH_COMPANIONS.has(tool.key));
  const platformTools = builtinTools.filter((tool) => !WEB_SEARCH_COMPANIONS.has(tool.key));
  const selected = platformTools.find((t) => t.key === selectedKey) ?? null;
  const search = query.trim().toLowerCase();
  const matchTool = (tool: Tool) => [tool.key, tool.description, ...tool.agents]
    .some((value) => value.toLowerCase().includes(search));
  const matchesCompanion = companions.some(matchTool) || [...WEB_SEARCH_COMPANIONS]
    .some(([key, title]) => key.includes(search) || title.includes(search));
  const systemTools = platformTools.filter((tool) => matchTool(tool) || (tool.key === WEB_SEARCH_TOOL && matchesCompanion));
  const customTools = tools.filter((t) => !t.system && matchTool(t));
  const allSystemCount = platformTools.length;
  const allCustomCount = tools.filter((t) => !t.system).length;
  // clicking a built-in tool opens its definition drawer; a custom tool opens its full editor.
  const openTool = (t: Tool) => (t.system ? setSelectedKey(t.key) : setCustomEdit(t));

  return (
    <div className="flex flex-1 flex-col gap-4 md:gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1>工具</h1>
          <p className="text-sm text-muted-foreground">编辑工具，或在卡片上为同一个工具选择多个 Agent。</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => openSystemSettings("tool-access",undefined,"tools")}>批量绑定</Button>
      </div>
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
                  ? `${systemTools.length} / ${allSystemCount} 个匹配，点击卡片编辑描述、查看参数和设置启停`
                  : `共 ${allSystemCount} 个，点击卡片编辑描述、查看参数和设置启停`}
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
                    <ToolGridCard key={t.key} tool={t} onClick={() => openTool(t)} onBind={() => bindTool(t.key)} />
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
                      : `Bash 命令行 / script（Python） / http（API），共 ${allCustomCount} 个，点击卡片编辑`}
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
                    <ToolGridCard key={t.key} tool={t} onClick={() => openTool(t)} onBind={() => bindTool(t.key)} />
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
                <SheetDescription>编辑描述、查看参数和设置启停</SheetDescription>
              </SheetHeader>
              <ToolEditor
                key={selected.key}
                tool={selected}
                roles={roles}
                companions={companions}
                onSaved={reload}
                onClose={() => setSelectedKey(null)}
              />
            </>
          )}
        </SheetContent>
      </Sheet>

      <CustomToolDialog
        edit={customEdit}
        onClose={() => { setCustomEdit(null); reload(); }}
        onSaved={(createdKey) => {
          setCustomEdit(null);
          reload();
          if (createdKey) bindTool(createdKey);
        }}
      />
      {binding && <ResourceAgentBindingDialog resource={binding} onClose={() => setBinding(null)} onSaved={reload} />}
    </div>
  );
}

// ---- 自定义工具编辑器 ----

const CUSTOM_TOOL_DEFAULT_TIMEOUT_MS = 1_800_000;
const CUSTOM_TOOL_MIN_TIMEOUT_MS = 100;
const CUSTOM_TOOL_MAX_TIMEOUT_MS = 1_800_000;

function validCustomToolTimeout(value: string) {
  const timeout = Number(value);
  return Number.isInteger(timeout) && timeout >= CUSTOM_TOOL_MIN_TIMEOUT_MS && timeout <= CUSTOM_TOOL_MAX_TIMEOUT_MS;
}

type ExecState = {
  when_to_use: string;
  tool_path: string;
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
  onClose,
  onSaved,
}: {
  edit: Tool | "new" | null;
  onClose: () => void;
  onSaved: (createdKey?: string) => void;
}) {
  const isNew = edit === "new";
  const tool = edit && edit !== "new" ? edit : null;
  const [key, setKey] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [kind, setKind] = React.useState<CustomToolKind>("bash");
  const testAbort = React.useRef<AbortController | null>(null);
  React.useEffect(
    () => () => {
      testAbort.current?.abort();
    },
    [],
  );
  const [ex, setEx] = React.useState<ExecState>({
    when_to_use: "",
    tool_path: "",
    code: "",
    method: "GET",
    url: "",
    headers: "",
    body: "",
    timeout_ms: String(CUSTOM_TOOL_DEFAULT_TIMEOUT_MS),
    proxy: "",
    use_recording_proxy: false,
  });
  const [schemaText, setSchemaText] = React.useState("");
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
      setKind("bash");
      setEx({
        when_to_use: "",
        tool_path: "",
        code: "",
        method: "GET",
        url: "",
        headers: "",
        body: "",
        timeout_ms: String(CUSTOM_TOOL_DEFAULT_TIMEOUT_MS),
        proxy: "",
        use_recording_proxy: false,
      });
      setSchemaText("");
      setEnabled(true);
      return;
    }
    const t = edit;
    const e = (t.exec ?? {}) as Record<string, unknown>;
    setKey(t.key);
    setDescription(t.description);
    setKind(t.kind === "script" || t.kind === "http" ? t.kind : "bash");
    setEx({
      when_to_use: String(e.when_to_use ?? ""),
      tool_path: String(e.tool_path ?? ""),
      code: String(e.code ?? ""),
      method: String(e.method ?? "GET"),
      url: String(e.url ?? ""),
      headers: e.headers ? JSON.stringify(e.headers, null, 2) : "",
      body: String(e.body ?? ""),
      timeout_ms: String(e.timeout_ms ?? CUSTOM_TOOL_DEFAULT_TIMEOUT_MS),
      proxy: String(e.proxy ?? ""),
      use_recording_proxy: !!e.use_recording_proxy,
    });
    setSchemaText(t.schema && Object.keys(t.schema).length ? JSON.stringify(t.schema, null, 2) : "");
    setEnabled(t.enabled);
  }, [edit]);


  function buildExec(): Record<string, unknown> {
    const t = Number(ex.timeout_ms);
    const previous = tool?.kind === kind ? { ...tool.exec } : {};
    if (kind === "bash") return { when_to_use: ex.when_to_use.trim(), timeout_ms: t, tool_path: ex.tool_path };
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
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(key.trim())) {
      toast.error("名称支持大小写字母、数字、下划线、点和连字符，不能以点或连字符开头，最多 128 字符");
      return;
    }
    if (!validCustomToolTimeout(ex.timeout_ms)) {
      toast.error(`超时时间必须为 ${CUSTOM_TOOL_MIN_TIMEOUT_MS}～${CUSTOM_TOOL_MAX_TIMEOUT_MS} 毫秒的整数`);
      return;
    }
    if (kind === "bash") {
      if (!ex.tool_path) { toast.error("请选择工具文件"); return; }
      if (!description.trim() || !ex.when_to_use.trim()) {
        toast.error("请填写工具用法/说明和何时调用");
        return;
      }
    }
    let schema: Record<string, unknown> = {};
    if (kind !== "bash" && schemaText.trim()) {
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
      enabled,
      kind,
      exec: buildExec(),
    };
    try {
      const result = isNew
        ? await api.createCustomTool({ key: key.trim(), ...payload })
        : await api.updateCustomTool(tool!.key, { ...payload, key: key.trim() });
      toast.success(isNew ? "已创建自定义工具" : "已保存");
      onSaved(isNew ? result.key : undefined);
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
    if (!validCustomToolTimeout(ex.timeout_ms)) {
      toast.error(`超时时间必须为 ${CUSTOM_TOOL_MIN_TIMEOUT_MS}～${CUSTOM_TOOL_MAX_TIMEOUT_MS} 毫秒的整数`);
      return;
    }
    let params: Record<string, unknown> = {};
    if (kind === "bash") {
      if (!ex.tool_path) { toast.error("请选择工具文件"); return; }
      if (!paramsText.trim()) { toast.error("请填写测试 Bash 命令行"); return; }
      params = { command: paramsText };
    } else if (paramsText.trim()) {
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
    const controller = new AbortController();
    testAbort.current = controller;
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api.testCustomTool(
        { key: tool?.key, registration_id: tool?.registration_id, kind, exec: buildExec(), params },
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
            {isNew ? "创建后可直接选择允许使用此工具的 Agent。" : "在工具卡片上可以管理 Agent 绑定。"}
          </SheetDescription>
        </SheetHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
          <FieldGroup>
            <Field data-disabled={saving || testing}>
              <FieldLabel htmlFor="custom-tool-name">工具名称</FieldLabel>
              <Input id="custom-tool-name" placeholder="如 file_info" value={key} disabled={saving || testing}
                onChange={(e) => setKey(e.target.value)} />
              <FieldDescription>支持大小写字母、数字、下划线、点和连字符；最多 128 字符。</FieldDescription>
              {!isNew && <FieldDescription>改名保留已有授权，新名称在下次执行或恢复会话时加载；旧会话中的旧名称将停止调用。</FieldDescription>}
            </Field>
            <Field>
              <FieldLabel htmlFor="custom-tool-kind">类型</FieldLabel>
              <Select value={kind} onValueChange={(v) => { setKind(v as CustomToolKind); setParamsText(""); setTestResult(null); }} disabled={testing}>
                <SelectTrigger id="custom-tool-kind" className="w-56"><SelectValue /></SelectTrigger>
                <SelectContent><SelectGroup>
                  <SelectItem value="bash">Bash 命令行</SelectItem>
                  <SelectItem value="script">script（Python 脚本）</SelectItem>
                  <SelectItem value="http">http（API 请求）</SelectItem>
                </SelectGroup></SelectContent>
              </Select>
            </Field>
            {kind === "bash" && <Field>
              <FieldLabel htmlFor="custom-tool-path">工具绝对路径</FieldLabel>
              <div className="flex items-start gap-2">
                <Input id="custom-tool-path" readOnly value={ex.tool_path} placeholder="请选择服务器上的工具文件" />
                <ServerFilePicker value={ex.tool_path} disabled={testing} onSelect={tool_path=>{
                  setEx(previous=>({...previous,tool_path}));
                  setTestResult(null);
                  if (!paramsText.trim()) setParamsText('"$TOOL_PATH" --help');
                }} />
              </div>
              <FieldDescription>模型和测试命令可用 {'"$TOOL_PATH"'} 引用此文件；脚本需在前面填写解释器。</FieldDescription>
            </Field>}
            <Field>
              <FieldLabel htmlFor="custom-tool-description">工具用法/说明</FieldLabel>
              <Textarea id="custom-tool-description" rows={4} value={description}
                placeholder={kind === "bash" ? "说明用途、命令语法和示例，例如：使用 wc -l 文件路径统计行数。" : "填写工具用法和说明"}
                onChange={(e) => setDescription(e.target.value)} />
            </Field>
            {kind === "bash" && <Field>
              <FieldLabel htmlFor="custom-tool-when">何时调用</FieldLabel>
              <Textarea id="custom-tool-when" rows={2} value={ex.when_to_use}
                placeholder="例如：需要统计文本文件行数时调用。"
                onChange={(e) => setEx({ ...ex, when_to_use: e.target.value })} />
              <FieldDescription>说明和调用时机将提供给模型，由模型填写完整 Bash 命令行。</FieldDescription>
            </Field>}
          </FieldGroup>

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

          <Field>
            <FieldLabel htmlFor="custom-tool-timeout">超时时间（毫秒）</FieldLabel>
            <Input id="custom-tool-timeout" type="number" min={CUSTOM_TOOL_MIN_TIMEOUT_MS} max={CUSTOM_TOOL_MAX_TIMEOUT_MS} step={1}
              className="w-40" value={ex.timeout_ms}
              aria-describedby="custom-tool-timeout-help"
              onChange={(e) => setEx({ ...ex, timeout_ms: e.target.value })} />
            <FieldDescription id="custom-tool-timeout-help">默认 30 分钟（1,800,000 毫秒）。可填写 100～1,800,000 毫秒，测试与实际调用均使用此时长。</FieldDescription>
          </Field>

          {kind !== "bash" && (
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
          )}

          <div className="flex items-center gap-6">
            <label htmlFor="custom-tool-enabled" className="flex items-center gap-2 text-sm">
              <Switch id="custom-tool-enabled" checked={enabled} onCheckedChange={setEnabled} /> 启用
            </label>
          </div>

          <FieldDescription>已启用且绑定的工具在下次执行或恢复会话时统一声明。</FieldDescription>

          <FieldGroup className="gap-3 rounded-md border p-3">
            <Field>
              <FieldLabel htmlFor="custom-tool-test-input">
                {kind === "bash" ? "测试运行（填写 Bash 命令行）" : "测试运行（当前表单，不会保存）"}
              </FieldLabel>
              <Textarea
                id="custom-tool-test-input"
                className="font-mono"
                rows={2}
                value={paramsText}
                placeholder={kind === "bash" ? '输入完整命令，例如：printf "hello\\n" | wc -l' : '示例参数 JSON，如 {"target":"example.com"}'}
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
