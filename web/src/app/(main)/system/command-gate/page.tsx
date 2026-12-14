"use client";

import { ReviewSettings, ReviewAudit, defaultReview, type ReviewConfig, type Profile } from "./review-panel";

import { useCallback, useEffect, useState } from "react";
import { Plus, Save, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { http } from "@/lib/api";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

type Scope = "arguments" | "command" | "sql" | "http" | "tool";
type Rule = {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  scope: Scope;
  tool: string;
  match: "contains" | "regex";
  pattern: string;
  reason: string;
};
type Config = { enabled: boolean; disabledBuiltins: string[]; rules: Rule[]; review?: ReviewConfig };
type Builtin = { id: string; name: string; priority: number; scope: Scope; reason: string };
type State = { revision: number; config: Config; builtins: Builtin[]; profiles?: Profile[] };
const scopes: Record<Scope, string> = {
  arguments: "全部工具参数",
  command: "命令与脚本",
  sql: "SQL 参数",
  http: "HTTP 请求参数",
  tool: "工具名称",
};
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Choice({
  id,
  value,
  options,
  onChange,
  disabled,
}: {
  id: string;
  value: string;
  options: Record<string, string>;
  disabled?: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {Object.entries(options).map(([key, label]) => (
            <SelectItem key={key} value={key}>
              {label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

export default function CommandGatePage() {
  const [state, setState] = useState<State>();
  const [config, setConfig] = useState<Config>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testTool, setTestTool] = useState("bash");
  const [testArgs, setTestArgs] = useState('{"command":"rm -rf /tmp/example"}');
  const [testResult, setTestResult] = useState<{ blocked: boolean; match: Builtin | null }>();
  const dirty = !!state && JSON.stringify(state.config) !== JSON.stringify(config);
  const load = useCallback(async () => {
    try {
      const result = await http<State>("/command-gate");
      setState(result);
      setConfig(result.config);
      setError("");
      setTestResult(undefined);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function change(next: Config) {
    setConfig(next);
    setTestResult(undefined);
  }
  function updateRule(id: string, patch: Partial<Rule>) {
    if (config) change({ ...config, rules: config.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
  }
  async function save() {
    if (!state || !config) return;
    setSaving(true);
    setError("");
    try {
      const result = await http<State>("/command-gate", {
        method: "PUT",
        body: JSON.stringify({ revision: state.revision, config }),
      });
      setState({ ...result, profiles: state?.profiles });
      setConfig(result.config);
      toast.success("门禁配置已保存，下一次工具调用生效");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  async function test() {
    setTesting(true);
    setTestResult(undefined);
    try {
      const result = await http<{ blocked: boolean; match: Builtin | null }>("/command-gate/test", {
        method: "POST",
        body: JSON.stringify({ config, toolName: testTool, args: JSON.parse(testArgs) }),
      });
      setTestResult(result);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setTesting(false);
    }
  }
  if (!state || !config)
    return (
      <div className="p-6">
        {error ? (
          <Alert variant="destructive">
            <AlertTitle>门禁配置加载失败</AlertTitle>
            <AlertDescription>
              {error}
              <Button variant="outline" onClick={() => void load()}>
                重试
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <Skeleton className="h-40 w-full" />
        )}
      </div>
    );
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">门禁拦截</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            在模型工具执行前检查风险。规则保存后，对运行中的任务与独立会话同样生效。
          </p>
        </div>
        <Button disabled={saving || !dirty} onClick={() => void save()}>
          <Save data-icon="inline-start" />
          {saving ? "保存中…" : "保存配置"}
          {dirty ? " · 未保存" : ""}
        </Button>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>保存失败</AlertTitle>
          <AlertDescription>
            {error}
            <Button variant="outline" onClick={() => void load()}>
              重新加载已保存配置
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <Card>
        <CardHeader>
          <CardTitle>全局门禁</CardTitle>
          <CardDescription>命中规则后停止本次工具调用，并向模型返回原因；模型可继续选择安全方案。</CardDescription>
          <CardAction>
            <Switch
              aria-label="启用全局门禁"
              checked={config.enabled}
              disabled={saving}
              onCheckedChange={(enabled) => change({ ...config, enabled })}
            />
          </CardAction>
        </CardHeader>
        <CardContent>
          <Alert>
            <ShieldCheck />
            <AlertTitle>
              {config.enabled ? "门禁已启用" : "门禁已关闭"}
              {dirty ? "（待保存）" : ""}
            </AlertTitle>
            <AlertDescription>
              检查命令、脚本、SQL 与显式 HTTP 参数，支持常见 URL 和 Unicode
              编码。门禁不替代系统沙箱，无法判断任意外部程序或远端 MCP 的内部行为。
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>自定义规则</CardTitle>
          <CardDescription>
            高优先级先检查，所有规则均执行拦截。工具范围支持 *；关键词不区分大小写，正则匹配有超时保护。
          </CardDescription>
          <CardAction>
            <Button
              variant="outline"
              disabled={saving || config.rules.length >= 100}
              onClick={() =>
                change({
                  ...config,
                  rules: [
                    ...config.rules,
                    {
                      id: `custom-${crypto.randomUUID()}`,
                      name: "",
                      enabled: true,
                      priority: 200,
                      scope: "arguments",
                      tool: "*",
                      match: "contains",
                      pattern: "",
                      reason: "该操作违反平台安全规则",
                    },
                  ],
                })
              }
            >
              <Plus data-icon="inline-start" />
              新增规则
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!config.rules.length && (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>暂无自定义规则</EmptyTitle>
                <EmptyDescription>可按业务路径、数据库语句或工具名称补充规则。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          {config.rules.map((r, index) => (
            <Card key={r.id}>
              <CardHeader>
                <CardTitle>{r.name || `规则 ${index + 1}`}</CardTitle>
                <CardAction>
                  <div className="flex items-center gap-3">
                    <Switch
                      aria-label={`启用规则 ${index + 1}`}
                      checked={r.enabled}
                      disabled={saving}
                      onCheckedChange={(enabled) => updateRule(r.id, { enabled })}
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`删除规则 ${index + 1}`}
                      disabled={saving}
                      onClick={() => change({ ...config, rules: config.rules.filter((x) => x.id !== r.id) })}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </CardAction>
              </CardHeader>
              <CardContent>
                <FieldGroup className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                  <Field>
                    <FieldLabel htmlFor={`${r.id}-name`}>规则名称</FieldLabel>
                    <Input
                      id={`${r.id}-name`}
                      maxLength={100}
                      value={r.name}
                      disabled={saving}
                      onChange={(e) => updateRule(r.id, { name: e.target.value })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`${r.id}-scope`}>作用范围</FieldLabel>
                    <Choice
                      disabled={saving}
                      id={`${r.id}-scope`}
                      value={r.scope}
                      options={scopes}
                      onChange={(v) => updateRule(r.id, { scope: v as Scope })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`${r.id}-tool`}>工具范围</FieldLabel>
                    <Input
                      id={`${r.id}-tool`}
                      value={r.tool}
                      maxLength={200}
                      disabled={saving}
                      onChange={(e) => updateRule(r.id, { tool: e.target.value })}
                      placeholder="* 或 mcp__*"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`${r.id}-priority`}>优先级</FieldLabel>
                    <Input
                      id={`${r.id}-priority`}
                      type="number"
                      min={0}
                      max={1000}
                      value={r.priority}
                      disabled={saving}
                      onChange={(e) => updateRule(r.id, { priority: Number(e.target.value) })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`${r.id}-match`}>匹配方式</FieldLabel>
                    <Choice
                      disabled={saving}
                      id={`${r.id}-match`}
                      value={r.match}
                      options={{ contains: "包含关键词", regex: "正则表达式" }}
                      onChange={(v) => updateRule(r.id, { match: v as Rule["match"] })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`${r.id}-pattern`}>匹配内容</FieldLabel>
                    <Input
                      id={`${r.id}-pattern`}
                      maxLength={500}
                      value={r.pattern}
                      disabled={saving}
                      onChange={(e) => updateRule(r.id, { pattern: e.target.value })}
                      placeholder="例如 /api/delete"
                    />
                  </Field>
                  <Field className="md:col-span-2 lg:col-span-3">
                    <FieldLabel htmlFor={`${r.id}-reason`}>拦截原因</FieldLabel>
                    <Input
                      id={`${r.id}-reason`}
                      maxLength={500}
                      value={r.reason}
                      disabled={saving}
                      onChange={(e) => updateRule(r.id, { reason: e.target.value })}
                    />
                  </Field>
                </FieldGroup>
              </CardContent>
            </Card>
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>内置基础规则</CardTitle>
          <CardDescription>默认全部开启。关闭单条规则仅影响该项，其他规则仍会执行；修改后请保存。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          {state.builtins.map((r) => (
            <Card key={r.id}>
              <CardHeader>
                <CardTitle>{r.name}</CardTitle>
                <CardDescription>{r.reason}</CardDescription>
                <CardAction>
                  <Switch
                    aria-label={`启用${r.name}`}
                    checked={!config.disabledBuiltins.includes(r.id)}
                    disabled={saving}
                    onCheckedChange={(on) =>
                      change({
                        ...config,
                        disabledBuiltins: on
                          ? config.disabledBuiltins.filter((id) => id !== r.id)
                          : [...config.disabledBuiltins, r.id],
                      })
                    }
                  />
                </CardAction>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-2">
                <Badge variant="outline">优先级 {r.priority}</Badge>
                <Badge variant="secondary">{scopes[r.scope]}</Badge>
              </CardContent>
            </Card>
          ))}
        </CardContent>
      </Card>
      <ReviewSettings
        value={config.review ?? defaultReview}
        profiles={state.profiles ?? []}
        change={(review) => change({ ...config, review })}
      />
      <Card>
        <CardHeader>
          <CardTitle>规则试测</CardTitle>
          <CardDescription>使用当前编辑中的配置进行匹配，不执行工具、不请求目标、不产生拦截记录。</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="gate-test-tool">工具名称</FieldLabel>
              <Input
                id="gate-test-tool"
                value={testTool}
                onChange={(e) => {
                  setTestTool(e.target.value);
                  setTestResult(undefined);
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="gate-test-args">工具参数（JSON 对象）</FieldLabel>
              <Textarea
                id="gate-test-args"
                rows={4}
                value={testArgs}
                onChange={(e) => {
                  setTestArgs(e.target.value);
                  setTestResult(undefined);
                }}
              />
              <FieldDescription>例如 bash 的 command，或数据库工具的 query 参数。</FieldDescription>
            </Field>
          </FieldGroup>
          <Button className="self-start" variant="outline" disabled={testing} onClick={() => void test()}>
            {testing ? "检查中…" : "检查匹配结果"}
          </Button>
          {testResult && (
            <Alert variant={testResult.blocked ? "destructive" : "default"}>
              <AlertTitle>{testResult.blocked ? `将拦截：${testResult.match?.name}` : "未命中当前规则"}</AlertTitle>
              <AlertDescription>
                {testResult.match?.reason ?? "本次仅完成规则试测，没有执行任何操作；未命中规则不代表模型审查通过。"}
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>
      <ReviewAudit rules={[...state.builtins, ...state.config.rules]} />
    </div>
  );
}
