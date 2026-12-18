"use client";
import { agentNameForRole } from "@/lib/agent-names";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { CopyIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CacheHitValue, TokenSummary } from "@/components/token-summary";
import { api } from "@/lib/api";
import { cacheSample } from "@/lib/token-usage";
import type { LLMRecordDetail, LLMRecordItem, LLMRecordUsage, LLMTask } from "@/lib/types";
import { copyText } from "@/lib/utils";

const pageSize = 50;
const statusLabels: Record<string, string> = { ok: "完成", completed: "完成", failed: "失败", error: "失败", aborted: "已中止" };
const purposeLabels: Record<string, string> = { conversation: "对话", compaction: "压缩", diagnostic: "连接诊断" };
type DeleteTarget = { task: string } | { id: number };

function Body({ label, text, truncated }: { label: string; text?: string; truncated?: boolean }) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="font-medium">{label}</h3>
        {truncated && <Badge variant="outline">已截断</Badge>}
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          disabled={!text}
          aria-label={`复制${label}`}
          onClick={async () => (await copyText(text ?? "")) ? toast.success("已复制") : toast.error("复制失败")}
        >
          <CopyIcon data-icon="inline-start" /> 复制
        </Button>
      </div>
      <pre className="max-h-[50vh] overflow-auto rounded-md border bg-muted p-3 text-xs whitespace-pre-wrap break-all">{text || "无正文"}</pre>
    </section>
  );
}

function RecordingDetail({ id, onDelete }: { id: number; onDelete: () => void }) {
  const [detail, setDetail] = useState<LLMRecordDetail>();
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    api.llmRecordDetail(id).then((record) => { if (current) setDetail(record); })
      .catch((cause: Error) => { if (current) setError(cause.message); });
    return () => { current = false; };
  }, [id]);
  if (error) return <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>;
  if (!detail) return <Skeleton className="h-32" />;
  if (detail.recorded === false) return <Alert><AlertDescription>这条录制正文已删除。</AlertDescription></Alert>;
  const hasWire = Boolean(detail.raw_request || detail.raw_response);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{detail.model}</Badge>
        {detail.http_status && <Badge variant="outline">HTTP {detail.http_status}</Badge>}
        {detail.reasoning_output_tokens != null && <span className="text-muted-foreground">推理 {detail.reasoning_output_tokens.toLocaleString()} token</span>}
        <Button variant="outline" size="sm" className="ml-auto" onClick={onDelete}>
          <Trash2Icon data-icon="inline-start" /> 删除录制
        </Button>
      </div>
      {detail.session_id && <div className="break-all text-xs text-muted-foreground">会话 {detail.session_id}</div>}
      {detail.error && <Alert variant="destructive"><AlertDescription>{detail.error}</AlertDescription></Alert>}
      <Tabs defaultValue={hasWire ? "wire" : "native"}>
        <TabsList>
          <TabsTrigger value="wire" disabled={!hasWire}>HTTP 原文</TabsTrigger>
          <TabsTrigger value="native">PI 请求与响应</TabsTrigger>
          {!!detail.wire_diagnostics && <TabsTrigger value="cache">缓存诊断</TabsTrigger>}
        </TabsList>
        <TabsContent value="wire" className="flex flex-col gap-4">
          <Body label="请求原文" text={detail.raw_request} truncated={detail.truncated?.includes("raw_request")} />
          <Body label="响应原文" text={detail.raw_response} truncated={detail.truncated?.includes("raw_response")} />
        </TabsContent>
        <TabsContent value="native" className="flex flex-col gap-4">
          <Body label="PI 请求" text={detail.request_body} truncated={detail.truncated?.includes("request_body")} />
          <Body label="PI 响应" text={detail.response_body} truncated={detail.truncated?.includes("response_body")} />
        </TabsContent>
        <TabsContent value="cache">
          <Body label="前缀与请求大小" text={JSON.stringify(detail.wire_diagnostics, null, 2)} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Recordings({ initialTask }: { initialTask: string }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [task, setTask] = useState(initialTask);
  const [tasks, setTasks] = useState<LLMTask[]>([]);
  const [filter, setFilter] = useState({ model: "", session: "" });
  const [records, setRecords] = useState<LLMRecordItem[]>([]);
  const [usage, setUsage] = useState<LLMRecordUsage>();
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);

  useEffect(() => {
    let current = true;
    api.settings().then((settings) => { if (current) setEnabled(settings.llm_record); })
      .catch((cause: Error) => { if (current) toast.error(cause.message); });
    api.llmTasks(true).then(({ tasks: data }) => { if (current) setTasks(data); })
      .catch((cause: Error) => { if (current) toast.error(cause.message); });
    return () => { current = false; };
  }, [refresh]);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    api.llmRecords({ task, page, size: pageSize, recorded: true, includeUsage: true, ...filter })
      .then((data) => {
        if (!current) return;
        setTotal(data.total);
        setRecords(data.records);
        setUsage(data.usage);
        if (page && page * pageSize >= data.total) setPage(Math.max(0, Math.ceil(data.total / pageSize) - 1));
      })
      .catch((cause: Error) => { if (current) setError(cause.message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [task, page, filter, refresh]);

  async function toggle(value: boolean) {
    setSaving(true);
    try { setEnabled((await api.setSettings({ llm_record: value })).llm_record); }
    catch (cause) { toast.error((cause as Error).message); }
    finally { setSaving(false); }
  }

  async function remove() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const result = "task" in deleteTarget
        ? await api.llmRecordsDeleteTask(deleteTarget.task)
        : await api.llmRecordDelete(deleteTarget.id);
      setSelected(null);
      setDeleteTarget(null);
      setRefresh((value) => value + 1);
      toast.success(`已删除 ${result.deleted} 条录制`);
    } catch (cause) {
      toast.error((cause as Error).message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <main className="flex min-w-0 flex-col gap-5 p-4 md:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold">LLM 录制</h1>
          <p className="text-sm text-muted-foreground">查看模型请求、工具 Schema、响应原文和缓存用量。</p>
        </div>
        <Field orientation="horizontal" className="w-auto items-start">
          <Switch id="llm-recording" checked={enabled === true} disabled={enabled === null || saving} onCheckedChange={toggle} aria-describedby="llm-recording-help" />
          <div className="flex flex-col gap-1">
            <FieldLabel htmlFor="llm-recording">录制请求和响应</FieldLabel>
            <FieldDescription id="llm-recording-help">下次模型请求生效，正文可能包含会话及工具数据。</FieldDescription>
          </div>
        </Field>
      </div>
      <form onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        setPage(0);
        setFilter({ model: String(values.get("model") ?? "").trim(), session: String(values.get("session") ?? "").trim() });
      }}>
        <FieldGroup className="flex flex-row flex-wrap items-end gap-3">
          <Field className="w-44">
            <FieldLabel htmlFor="llm-record-task">任务</FieldLabel>
            <Select value={task || "all"} onValueChange={(value) => { setTask(value === "all" ? "" : value); setPage(0); }}>
              <SelectTrigger id="llm-record-task" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent><SelectGroup>
                <SelectItem value="all">全部任务</SelectItem>
                {task && !tasks.some((item) => item.task_id === task) && <SelectItem value={task}>任务 #{task}</SelectItem>}
                {tasks.map((item) => <SelectItem key={item.task_id} value={item.task_id}>任务 #{item.task_id} · {item.count} 条</SelectItem>)}
              </SelectGroup></SelectContent>
            </Select>
          </Field>
          <Field className="w-44"><FieldLabel htmlFor="llm-record-model">模型</FieldLabel><Input id="llm-record-model" name="model" placeholder="完整模型名" /></Field>
          <Field className="w-44"><FieldLabel htmlFor="llm-record-session">会话</FieldLabel><Input id="llm-record-session" name="session" placeholder="会话 ID" /></Field>
          <Button type="submit" variant="outline">筛选</Button>
          <Button type="button" variant="outline" onClick={() => setRefresh((value) => value + 1)} disabled={loading}>
            <RefreshCwIcon data-icon="inline-start" /> 刷新
          </Button>
          <Button type="button" variant="outline" disabled={!task || !tasks.some((item) => item.task_id === task)} onClick={() => setDeleteTarget({ task })}>
            <Trash2Icon data-icon="inline-start" /> 清空任务录制
          </Button>
        </FieldGroup>
      </form>
      {!loading && !error && usage && usage.calls > 0 && (
        <div className="flex flex-wrap items-center gap-3 text-sm" aria-label="当前筛选范围的全量请求用量">
          <span>请求 {usage.calls.toLocaleString("zh-CN")} 次</span>
          <TokenSummary usage={usage} />
          <span className="inline-flex flex-wrap items-baseline gap-x-1 text-muted-foreground">
            缓存命中率 <CacheHitValue sample={cacheSample(usage)} decimals={2} />
          </span>
          {usage.unknown_usage_calls > 0 && <span className="text-muted-foreground">{usage.unknown_usage_calls} 次用量不完整</span>}
          {usage.length_stops > 0 && <span className="text-muted-foreground">{usage.length_stops} 次达到输出上限</span>}
        </div>
      )}
      {loading ? <Skeleton className="h-36" /> : error ? (
        <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
      ) : !records.length ? (
        <Empty><EmptyHeader><EmptyTitle>没有录制记录</EmptyTitle><EmptyDescription>
          {enabled === false ? "开启录制后，新发起的模型请求会出现在这里。" : "当前筛选条件下暂无记录。"}
        </EmptyDescription></EmptyHeader></Empty>
      ) : (
        <Table>
          <TableHeader><TableRow>
            {["时间", "模型", "任务 / 角色", "用途", "Token 输入 / 输出", "缓存命中", "耗时", "状态", "操作"].map((column) => <TableHead key={column}>{column}</TableHead>)}
          </TableRow></TableHeader>
          <TableBody>{records.map((record) => (
            <TableRow key={record.id}>
              <TableCell>{new Date(record.ts).toLocaleString("zh-CN")}</TableCell>
              <TableCell>{record.model}{record.profile_name && <div className="text-xs text-muted-foreground">{record.profile_name}</div>}</TableCell>
              <TableCell>{record.task_id ? `#${record.task_id} · ` : ""}{agentNameForRole(record.worker ?? "") ?? record.worker}{record.intent_id != null ? ` #${record.intent_id}` : ""}</TableCell>
              <TableCell>{purposeLabels[record.purpose ?? ""] ?? record.purpose ?? "—"}</TableCell>
              <TableCell>{record.input_tokens.toLocaleString()} / {record.output_tokens.toLocaleString()}</TableCell>
              <TableCell>{record.cache_read_known !== false && record.input_tokens ? (100 * record.cache_read / record.input_tokens).toFixed(1) + "%" : "—"}</TableCell>
              <TableCell>{(record.latency_ms / 1000).toFixed(2)} s</TableCell>
              <TableCell><Badge variant={["failed", "error"].includes(record.status) ? "destructive" : "secondary"}>{statusLabels[record.status] ?? record.status}</Badge></TableCell>
              <TableCell><Button variant="ghost" size="sm" aria-label={`查看录制 ${record.id}`} onClick={() => setSelected(record.id)}>详情</Button></TableCell>
            </TableRow>
          ))}</TableBody>
        </Table>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <span className="text-muted-foreground">共 {total.toLocaleString()} 条 · 第 {page + 1} 页</span>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={loading || page === 0} onClick={() => setPage(page - 1)}>上一页</Button>
          <Button variant="outline" size="sm" disabled={loading || (page + 1) * pageSize >= total} onClick={() => setPage(page + 1)}>下一页</Button>
        </div>
      </div>
      <Sheet open={selected !== null} onOpenChange={(open) => { if (!open) setSelected(null); }}>
        <SheetContent className="overflow-auto sm:max-w-3xl">
          <SheetHeader><SheetTitle>录制 #{selected}</SheetTitle><SheetDescription>HTTP 正文与 PI 解析结果</SheetDescription></SheetHeader>
          {selected !== null && <div className="px-4 pb-4"><RecordingDetail key={selected} id={selected} onDelete={() => setDeleteTarget({ id: selected })} /></div>}
        </SheetContent>
      </Sheet>
      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open && !deleting) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{deleteTarget && "task" in deleteTarget ? `清空任务 #${deleteTarget.task} 的录制？` : "删除这条录制？"}</AlertDialogTitle>
            <AlertDialogDescription>操作将永久删除请求和响应正文。Token 用量和缓存统计仍可查询。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={deleting} onClick={(event) => { event.preventDefault(); void remove(); }}>确认删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}

function RecordsRoute() {
  const value = useSearchParams().get("task") ?? "";
  const task = /^[1-9]\d*$/.test(value) ? value : "";
  return <Recordings key={task} initialTask={task} />;
}

export default function Page() {
  return <Suspense fallback={<Skeleton className="m-6 h-36" />}><RecordsRoute /></Suspense>;
}
