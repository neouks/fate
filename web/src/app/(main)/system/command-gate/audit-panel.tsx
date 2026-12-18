"use client";
import { agentNameForRole } from "@/lib/agent-names";
import { taskGateLabels, type TaskGateMode } from "@/lib/task-gate-policy";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { http } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardAction } from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel, FieldDescription } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";

export type ReviewConfig = {
  enabled: boolean;
  profileID: number;
  timeoutSeconds: number;
  failAction: "deny" | "ask";
  askTimeoutSeconds: number;
  prompt: string;
};
export const defaultReview: ReviewConfig = {
  enabled: false,
  profileID: 0,
  timeoutSeconds: 20,
  failAction: "deny",
  askTimeoutSeconds: 300,
  prompt: "",
};
export type Profile = { id: number; name: string; model: string };
function Choice({
  value,
  choices,
  onChange,
  label,
}: {
  value: string;
  choices: Record<string, string>;
  onChange: (v: string) => void;
  label: string;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {Object.entries(choices).map(([v, text]) => (
            <SelectItem key={v} value={v}>
              {text}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
export function ReviewSettings({
  value,
  profiles,
  change,
}: {
  value: ReviewConfig;
  profiles: Profile[];
  change: (v: ReviewConfig) => void;
}) {
  const patch = (v: Partial<ReviewConfig>) => change({ ...value, ...v });
  return (
    <Card>
      <CardHeader>
        <CardTitle>模型兜底审查</CardTitle>
        <CardDescription>
          此开关也适用于选择「开启拦截」或「提问确认」的任务。仅在受检操作未命中规则时发送当前工具名和完整参数，不携带历史对话。启用后产生额外模型用量。
        </CardDescription>
        <CardAction>
          <Switch aria-label="启用模型审查" checked={value.enabled} onCheckedChange={(enabled) => patch({ enabled })} />
        </CardAction>
      </CardHeader>
      <CardContent>
        <FieldGroup className="grid gap-4 md:grid-cols-2">
          <Field>
            <FieldLabel>审查模型</FieldLabel>
            <Choice
              label="审查模型"
              value={String(value.profileID)}
              choices={{
                0: "使用全局默认模型",
                ...Object.fromEntries(profiles.map((p) => [p.id, `${p.name} · ${p.model}`])),
              }}
              onChange={(v) => patch({ profileID: Number(v) })}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="review-timeout">审查超时（秒）</FieldLabel>
            <Input
              id="review-timeout"
              type="number"
              min={5}
              max={120}
              value={value.timeoutSeconds}
              onChange={(e) => patch({ timeoutSeconds: Number(e.target.value) })}
            />
          </Field>
          <Field>
            <FieldLabel>模型失败处理</FieldLabel>
            <Choice
              label="模型失败处理"
              value={value.failAction}
              choices={{ deny: "拒绝执行", ask: "转人工审批" }}
              onChange={(v) => patch({ failAction: v as "deny" | "ask" })}
            />
            <FieldDescription>出错、超时或裁决不完整时执行此策略。</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="approval-timeout">人工审批超时（秒）</FieldLabel>
            <Input
              id="approval-timeout"
              type="number"
              min={10}
              max={1800}
              value={value.askTimeoutSeconds}
              onChange={(e) => patch({ askTimeoutSeconds: Number(e.target.value) })}
            />
            <FieldDescription>超时自动拒绝，批准仅对该条调用的原始参数生效。</FieldDescription>
          </Field>
          <Field className="md:col-span-2">
            <FieldLabel htmlFor="review-prompt">自定义审查策略（可选）</FieldLabel>
            <Textarea
              id="review-prompt"
              rows={5}
              value={value.prompt}
              maxLength={12000}
              placeholder="留空使用内置策略：明确破坏则拒绝，信息不足则转人工，普通只读则允许。"
              onChange={(e) => patch({ prompt: e.target.value })}
            />
          </Field>
        </FieldGroup>
      </CardContent>
    </Card>
  );
}
type Audit = {
  task_mode?: TaskGateMode | null;
  id: string;
  created_at: string;
  role: string;
  tool_name: string;
  tool_call_id: string;
  rule_name: string;
  reason: string;
  source: string;
  status: string;
  decision: string;
  execution_status: string;
  model?: string;
  task_id?: string;
  conversation_id?: string;
  revision: number;
  input?: unknown;
  review?: unknown;
  input_sha256?: string;
};
const statuses: Record<string, string> = {
  pending: "待审批",
  allowed: "已允许",
  denied: "已拒绝",
  timeout: "审批超时",
  cancelled: "已取消",
};
const execution: Record<string, string> = {
  not_executed: "未执行",
  awaiting_result: "等待执行结果",
  succeeded: "执行成功",
  failed: "执行失败",
  unknown: "结果未确认",
};
export function ReviewAudit({ rules }: { rules: { id: string; name: string }[] }) {
  const [items, setItems] = useState<Audit[]>([]),
    [total, setTotal] = useState(0),
    [page, setPage] = useState(1),
    [status, setStatus] = useState("all"),
    [rule, setRule] = useState("all"),
    [search, setSearch] = useState(""),
    [refresh, setRefresh] = useState(0),
    [error, setError] = useState(""),
    [detail, setDetail] = useState<Audit>(),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const data = await http<{ items: Audit[]; total: number }>(
          `/command-gate/events?${new URLSearchParams({ page: String(page), status: status === "all" ? "" : status, rule: rule === "all" ? "" : rule, search })}`,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setItems(data.items);
          setTotal(data.total);
          setError("");
        }
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      }
    };
    const timer = setTimeout(() => void load(), 200);
    const poll = setInterval(() => {
      if (!document.hidden) void load();
    }, 5000);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearInterval(poll);
    };
  }, [page, status, rule, search, refresh]);
  async function open(id: string) {
    try {
      setDetail(await http<Audit>(`/command-gate/events/${id}`));
    } catch (e) {
      toast.error((e as Error).message);
    }
  }
  async function decide(allow: boolean) {
    if (!detail || busy) return;
    setBusy(true);
    try {
      await http(`/command-gate/events/${detail.id}/decide`, { method: "POST", body: JSON.stringify({ allow }) });
      toast.success(allow ? "已批准本次调用" : "已拒绝本次调用");
      setDetail(undefined);
      setRefresh((v) => v + 1);
    } catch (e) {
      toast.error((e as Error).message);
      await open(detail.id);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>调用审计与人工审批</CardTitle>
        <CardDescription>
          记录规则拒绝、模型全部裁决及最终执行状态。待审批时工具尚未执行；打开详情核对完整参数后决定。
        </CardDescription>
        <CardAction>
          <Button variant="outline" onClick={() => setRefresh((v) => v + 1)}>
            刷新记录
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FieldGroup className="grid gap-4 md:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="review-search">搜索工具、Agent 或规则</FieldLabel>
            <Input
              id="review-search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </Field>
          <Field>
            <FieldLabel>审批状态</FieldLabel>
            <Choice
              label="审批状态"
              value={status}
              choices={{ all: "全部状态", ...statuses }}
              onChange={(v) => {
                setStatus(v);
                setPage(1);
              }}
            />
          </Field>
          <Field>
            <FieldLabel>筛选规则</FieldLabel>
            <Choice
              label="筛选规则"
              value={rule}
              choices={{
                all: "全部规则",
                "model-review": "模型审查",
                ...Object.fromEntries(rules.map((r) => [r.id, r.name])),
              }}
              onChange={(v) => {
                setRule(v);
                setPage(1);
              }}
            />
          </Field>
        </FieldGroup>
        {error && (
          <Alert variant="destructive">
            <AlertTitle>审计记录读取失败</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {items.map((item) => (
          <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap gap-2">
                <Badge variant={item.status === "pending" ? "default" : "secondary"}>
                  {statuses[item.status] ?? item.status}
                </Badge>
                <span>
                  {item.tool_name} · {agentNameForRole(item.role) ?? item.role}
                  {item.task_mode ? ` · ${taskGateLabels[item.task_mode]}` : ""}
                </span>
              </div>
              <p className="text-sm text-muted-foreground">
                {item.source === "model" ? "模型审查" : "规则拦截"} · {item.rule_name} ·{" "}
                {execution[item.execution_status] ?? item.execution_status} ·{" "}
                {new Date(item.created_at).toLocaleString()}
              </p>
              <p className="break-words text-sm">{item.reason}</p>
            </div>
            <Button variant="outline" onClick={() => void open(item.id)}>
              {item.status === "pending" ? "审查并决定" : "查看详情"}
            </Button>
          </div>
        ))}
        {!items.length && <p className="text-sm text-muted-foreground">暂无符合条件的记录。</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-muted-foreground">
            共 {total} 条 · 第 {page} 页
          </span>
          <div className="flex gap-2">
            <Button variant="outline" disabled={page === 1} onClick={() => setPage((v) => v - 1)}>
              上一页
            </Button>
            <Button variant="outline" disabled={page * 20 >= total} onClick={() => setPage((v) => v + 1)}>
              下一页
            </Button>
          </div>
        </div>
        <Dialog
          open={!!detail}
          onOpenChange={(on) => {
            if (!on) setDetail(undefined);
          }}
        >
          <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
            <DialogHeader>
              <DialogTitle>调用审计 #{detail?.id}</DialogTitle>
              <DialogDescription>批准仅允许当前参数，不代表操作已经成功；工具真实结果会单独登记。</DialogDescription>
            </DialogHeader>
            {detail && (
              <div className="flex min-w-0 flex-col gap-4">
                <p>
                  {detail.tool_name} · {agentNameForRole(detail.role) ?? detail.role} · {statuses[detail.status]} · {execution[detail.execution_status]}
                </p>
                <p className="break-words">{detail.reason}</p>
                <p className="break-all text-xs text-muted-foreground">
                  调用 ID：{detail.tool_call_id} · 配置版本：{detail.revision} · 任务策略：
                  {detail.task_mode ? taskGateLabels[detail.task_mode] : "全局配置"} · 模型：{detail.model || "—"} ·
                  SHA-256：
                  {detail.input_sha256}
                </p>
                <p className="font-medium">实际工具参数</p>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">
                  {JSON.stringify(detail.input, null, 2) ?? "历史记录未保存参数"}
                </pre>
                {Boolean(detail.review) && (
                  <>
                    <p className="font-medium">模型裁决与策略摘要</p>
                    <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">
                      {JSON.stringify(detail.review, null, 2)}
                    </pre>
                  </>
                )}
                <div className="flex flex-wrap gap-2">
                  {detail.task_id && (
                    <Button variant="outline" asChild>
                      <a href={`/function/tasks/detail/?id=${detail.task_id}`}>查看任务</a>
                    </Button>
                  )}
                  {detail.conversation_id && (
                    <Button variant="outline" asChild>
                      <a href={`/chat?c=${detail.conversation_id}`}>查看会话</a>
                    </Button>
                  )}
                  {detail.status === "pending" && (
                    <>
                      <Button disabled={busy} variant="destructive" onClick={() => void decide(false)}>
                        拒绝执行
                      </Button>
                      <Button disabled={busy} onClick={() => void decide(true)}>
                        批准本次调用
                      </Button>
                    </>
                  )}
                </div>
              </div>
            )}
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
