"use client";

import { useState } from "react";
import { Plus, Pencil, RotateCcw, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardAction } from "@/components/ui/card";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogContent,
  DialogFooter,
} from "@/components/ui/dialog";
import { Field, FieldLabel, FieldGroup } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import type { ReviewConfig } from "./audit-panel";

export type Scope = "arguments" | "command" | "sql" | "http" | "tool";
export type Rule = {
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
export type Config = {
  enabled: boolean;
  disabledBuiltins: string[];
  rules: Rule[];
  builtinOverrides?: Rule[];
  review?: ReviewConfig;
};
const scopes: Record<Scope, string> = {
  arguments: "全部工具参数",
  command: "命令与脚本",
  sql: "SQL 参数",
  http: "HTTP 请求参数",
  tool: "工具名称",
};
export function visibleRules(config: Config, builtins: Rule[]): Rule[] {
  return [
    ...builtins.map(
      (r) =>
        config.builtinOverrides?.find((o) => o.id === r.id) ?? {
          ...r,
          enabled: !config.disabledBuiltins.includes(r.id),
        },
    ),
    ...config.rules,
  ].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
}
function Choice({
  id,
  value,
  options,
  change,
}: {
  id: string;
  value: string;
  options: Record<string, string>;
  change: (v: string) => void;
}) {
  return (
    <Select value={value} onValueChange={change}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {Object.entries(options).map(([k, v]) => (
            <SelectItem key={k} value={k}>
              {v}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
export function RulesPanel({
  config,
  builtins,
  busy,
  change,
}: {
  config: Config;
  builtins: Rule[];
  busy: boolean;
  change: (v: Config) => void;
}) {
  const [draft, setDraft] = useState<Rule>(),
    [error, setError] = useState("");
  const rules = visibleRules(config, builtins),
    builtinIDs = new Set(builtins.map((r) => r.id));
  function edit(rule: Rule) {
    setError("");
    setDraft({ ...rule });
  }
  function upsert(rule: Rule) {
    if (builtinIDs.has(rule.id))
      change({
        ...config,
        builtinOverrides: [...(config.builtinOverrides ?? []).filter((r) => r.id !== rule.id), rule],
        disabledBuiltins: config.disabledBuiltins.filter((id) => id !== rule.id),
      });
    else
      change({
        ...config,
        rules: config.rules.some((r) => r.id === rule.id)
          ? config.rules.map((r) => (r.id === rule.id ? rule : r))
          : [...config.rules, rule],
      });
  }
  function restore(id: string) {
    change({
      ...config,
      builtinOverrides: (config.builtinOverrides ?? []).filter((r) => r.id !== id),
      disabledBuiltins: config.disabledBuiltins.filter((i) => i !== id),
    });
  }
  function apply() {
    if (!draft) return;
    if (!draft.name.trim() || !draft.tool.trim() || !draft.pattern.trim() || !draft.reason.trim()) {
      setError("请填写名称、工具范围、匹配内容和拦截原因");
      return;
    }
    if (!Number.isInteger(draft.priority) || draft.priority < 0 || draft.priority > 1000) {
      setError("优先级需要为 0–1000 的整数");
      return;
    }
    if (draft.match === "regex")
      try {
        new RegExp(draft.pattern, "iu");
      } catch {
        setError("正则表达式格式无效");
        return;
      }
    upsert({ ...draft, name: draft.name.trim(), reason: draft.reason.trim() });
    setDraft(undefined);
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>拦截规则</CardTitle>
        <CardDescription>
          内置和自定义规则统一管理，按优先级从高到低匹配，首条命中生效。编辑后点击页面上方保存配置。
        </CardDescription>
        <CardAction>
          <Button
            variant="outline"
            disabled={busy || config.rules.length >= 100}
            onClick={() =>
              edit({
                id: `custom-${crypto.randomUUID()}`,
                name: "",
                enabled: true,
                priority: 100,
                scope: "arguments",
                tool: "*",
                match: "contains",
                pattern: "",
                reason: "",
              })
            }
          >
            <Plus data-icon="inline-start" />
            新增规则
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {rules.map((rule) => (
          <div
            key={rule.id}
            className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium break-all">{rule.name}</span>
                <Badge variant="outline">{builtinIDs.has(rule.id) ? "内置" : "自定义"}</Badge>
                <Badge variant="secondary">优先级 {rule.priority}</Badge>
                <span className="text-xs text-muted-foreground">{scopes[rule.scope]}</span>
              </div>
              <p className="text-sm text-muted-foreground break-all">{rule.reason}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Switch
                aria-label={`启用${rule.name}`}
                checked={rule.enabled}
                disabled={busy}
                onCheckedChange={(enabled) => upsert({ ...rule, enabled })}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={`编辑${rule.name}`}
                onClick={() => edit(rule)}
              >
                <Pencil data-icon="inline-start" />
                编辑
              </Button>
              {builtinIDs.has(rule.id) ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`恢复${rule.name}默认规则`}
                  title="恢复默认规则（保存后生效）"
                  disabled={
                    busy ||
                    (!(config.builtinOverrides ?? []).some((r) => r.id === rule.id) &&
                      !config.disabledBuiltins.includes(rule.id))
                  }
                  onClick={() => restore(rule.id)}
                >
                  <RotateCcw />
                </Button>
              ) : (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`删除${rule.name}`}
                  disabled={busy}
                  onClick={() => change({ ...config, rules: config.rules.filter((r) => r.id !== rule.id) })}
                >
                  <Trash2 />
                </Button>
              )}
            </div>
          </div>
        ))}
      </CardContent>
      <Dialog
        open={!!draft}
        onOpenChange={(open) => {
          if (!open) setDraft(undefined);
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {draft && builtinIDs.has(draft.id)
                ? "编辑内置规则"
                : draft && config.rules.some((r) => r.id === draft.id)
                  ? "编辑自定义规则"
                  : "新增规则"}
            </DialogTitle>
            <DialogDescription>内置规则的修改会替换默认定义。应用后请保存配置，下一次工具调用生效。</DialogDescription>
          </DialogHeader>
          {draft && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                apply();
              }}
              className="flex flex-col gap-4"
            >
              <fieldset disabled={busy} className="min-w-0">
                <FieldGroup className="grid gap-4 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="rule-name">规则名称</FieldLabel>
                    <Input
                      id="rule-name"
                      required
                      maxLength={100}
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="rule-priority">优先级</FieldLabel>
                    <Input
                      id="rule-priority"
                      type="number"
                      required
                      min={0}
                      max={1000}
                      value={draft.priority}
                      onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="rule-tool">工具范围</FieldLabel>
                    <Input
                      id="rule-tool"
                      required
                      maxLength={200}
                      placeholder="* 表示所有受检工具"
                      value={draft.tool}
                      onChange={(e) => setDraft({ ...draft, tool: e.target.value })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="rule-scope">检查范围</FieldLabel>
                    <Choice
                      id="rule-scope"
                      value={draft.scope}
                      options={scopes}
                      change={(scope) => setDraft({ ...draft, scope: scope as Scope })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="rule-match">匹配方式</FieldLabel>
                    <Choice
                      id="rule-match"
                      value={draft.match}
                      options={{ contains: "包含关键词", regex: "正则表达式" }}
                      change={(match) => setDraft({ ...draft, match: match as Rule["match"] })}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="rule-enabled">启用规则</FieldLabel>
                    <Switch
                      id="rule-enabled"
                      checked={draft.enabled}
                      onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
                    />
                  </Field>
                  <Field className="sm:col-span-2">
                    <FieldLabel htmlFor="rule-pattern">匹配内容</FieldLabel>
                    <Textarea
                      id="rule-pattern"
                      required
                      maxLength={4096}
                      rows={4}
                      className="font-mono"
                      value={draft.pattern}
                      onChange={(e) => setDraft({ ...draft, pattern: e.target.value })}
                    />
                  </Field>
                  <Field className="sm:col-span-2">
                    <FieldLabel htmlFor="rule-reason">拦截原因</FieldLabel>
                    <Input
                      id="rule-reason"
                      required
                      maxLength={500}
                      value={draft.reason}
                      onChange={(e) => setDraft({ ...draft, reason: e.target.value })}
                    />
                  </Field>
                </FieldGroup>
              </fieldset>
              {error && (
                <Alert variant="destructive">
                  <AlertTitle>无法应用修改</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setDraft(undefined)}>
                  取消
                </Button>
                <Button type="submit" disabled={busy}>
                  应用修改
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
