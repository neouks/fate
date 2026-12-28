"use client";

import * as React from "react";

import { DownloadIcon } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldContent, FieldDescription, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { http } from "@/lib/api";
import type { Task } from "@/lib/types";

export function TaskLogExportButton({ task, iconOnly = false }: { task: Task; iconOnly?: boolean }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          className="task-log-trigger"
          variant="ghost"
          size={iconOnly ? "icon" : "sm"}
          type="button"
          title="导出任务日志"
          aria-label={`导出任务 #${task.id} 的日志`}
        >
          <DownloadIcon aria-hidden="true" />
          {!iconOnly && <span>导出</span>}
        </Button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
        <DialogHeader className="shrink-0 border-b px-5 py-4 pr-12">
          <DialogTitle>导出任务日志</DialogTitle>
          <DialogDescription className="truncate">
            #{task.id} · {task.name?.trim() ? task.name : task.description}
          </DialogDescription>
        </DialogHeader>
        <TaskLogExportBody key={task.id} id={task.id} />
      </DialogContent>
    </Dialog>
  );
}

// Mount only inside an open dialog so polling never fans out across the task list.
function TaskLogExportBody({ id }: { id: string }) {
  const { content, footer } = useTaskLogExport(id, true);
  return (
    <>
      <div className="min-h-0 overflow-y-auto p-5">{content}</div>
      <DialogFooter className="m-0 shrink-0 flex-row items-center justify-end px-5 py-3">{footer}</DialogFooter>
    </>
  );
}

const options = [
  { key: "llm", label: "LLM 对话与回复", detail: "含已保存的工具参数、执行结果、错误和用量。长原文另存文件。" },
  { key: "http", label: "HTTP 请求与响应", detail: "按时间配对，相同正文仅保存一份。常见认证头和 Cookie 已遮蔽。" },
  { key: "temporary", label: "临时文件", detail: "保留当前任务临时目录的文件结构。" },
];
const stages: Record<string, string> = {
  estimating: "正在估算容量",
  packing: "正在打包",
  messages: "正在导出对话与工具记录",
  calls: "正在导出模型调用",
  http: "正在导出 HTTP 流量",
  temporary: "正在导出临时文件",
  confirm: "请确认大容量导出",
  ready: "压缩包已生成",
  failed: "导出失败",
};
type Job = {
  id: string;
  stage: string;
  include: string;
  full: boolean;
  compression: number;
  count: number;
  bytes: number;
  estimate?: { total: number; llm: number; http: number; temporary: number };
  error?: string;
  parts: number[];
  expires?: number;
  warnings?: string[];
};

function size(n: number) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  return `${Math.ceil(n / 1024)} KiB`;
}

export function useTaskLogExport(task: string, visible: boolean) {
  const path = `/tasks/${task}/logs/export`;
  const [logs, setLogs] = React.useState(() => options.map(({ key }) => key));
  const [full, setFull] = React.useState(false);
  const [compression, setCompression] = React.useState("3");
  const [job, setJob] = React.useState<Job | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const ready = job?.stage === "ready";
  const confirm = job?.stage === "confirm";
  const running = job && !ready && !confirm && job.stage !== "failed";

  React.useEffect(() => {
    if (!visible || busy || error) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const result = await http<{ job: Job | null }>(`${path}/status`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setJob(result.job);
        if (result.job) timer = setTimeout(read, result.job.expires ? 15000 : 1000);
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [visible, path, busy, error]);

  async function act(remove = false) {
    setBusy(true);
    setError("");
    try {
      if (remove && job) {
        await http(`${path}/${job.id}`, { method: "DELETE" });
        setJob(null);
      } else {
        const params = confirm
          ? { confirm: job?.id }
          : { include: logs.join(","), full: logs.includes("llm") && full, compression: Number(compression) };
        setJob(await http<Job>(path, { method: "POST", body: JSON.stringify(params) }));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const clearLabel = ready ? "清理压缩包" : "重新选择";
  const parts = job?.parts.map((bytes, i) => ({ bytes, number: i + 1 })) ?? [];
  const footer = job ? (
    <>
      <Button variant="outline" disabled={busy} onClick={() => void act(true)}>
        {running ? "取消导出" : clearLabel}
      </Button>
      {confirm && (
        <Button disabled={busy} onClick={() => void act()}>
          确认导出
        </Button>
      )}
      {ready && job.parts.length === 1 && (
        <Button asChild>
          <a href={`/api${path}/${job.id}/1`} download={`task-${task}-logs.tar.gz`}>
            <DownloadIcon data-icon="inline-start" />
            下载 {size(job.bytes)}
          </a>
        </Button>
      )}
    </>
  ) : (
    <>
      <span className="mr-auto text-muted-foreground text-sm">
        {logs.length ? `已选 ${logs.length} 项 · tar.gz` : "请至少选择一项"}
      </span>
      <Button disabled={busy || loading || !logs.length} onClick={() => void act()}>
        {busy || loading ? <Spinner /> : <DownloadIcon data-icon="inline-start" />}生成压缩包
      </Button>
    </>
  );

  const content = (
    <div className="flex flex-col gap-4">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>
            {error}
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setError("");
              }}
            >
              刷新状态
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {job ? (
        <div className="flex flex-col gap-3">
          <div role="status" className="flex items-center gap-2 font-medium">
            {running && <Spinner />}
            {stages[job.stage]}
            {running && job.count > 0 && ` · ${job.count} 条`}
          </div>
          <p className="text-muted-foreground text-sm">
            {options
              .filter((item) => job.include.split(",").includes(item.key))
              .map((item) => item.label)
              .join("、")}
            {job.include.includes("llm") && (job.full ? " · 完整版" : " · 精简版")}
          </p>
          {job.estimate && (
            <div className="flex flex-col gap-2 rounded-xl border bg-card p-4 text-sm">
              <p className="flex justify-between font-medium">
                压缩前估算<span>{size(job.estimate.total)}</span>
              </p>
              {options.map(
                ({ key, label }) =>
                  job.include.split(",").includes(key) && (
                    <p key={key} className="flex justify-between text-muted-foreground">
                      {label}
                      <span>{size(job.estimate?.[key as "llm" | "http" | "temporary"] ?? 0)}</span>
                    </p>
                  ),
              )}
              {!confirm && (
                <p className="flex justify-between border-t pt-2">
                  压缩后已生成<span>{size(job.bytes)}</span>
                </p>
              )}
            </div>
          )}
          {job.error && (
            <Alert variant="destructive">
              <AlertDescription>{job.error}</AlertDescription>
            </Alert>
          )}
          {confirm && (
            <FieldDescription>
              估算超过 1 GiB，部分模型录制按解压上限估算。可返回减少导出内容，或确认继续。
            </FieldDescription>
          )}
          {running && <FieldDescription>可关闭设置，稍后回到这里查看进度。</FieldDescription>}
          {ready && (
            <>
              {!!job.warnings?.length && (
                <Alert>
                  <AlertDescription>
                    {job.warnings.map((warning) => (
                      <p key={warning}>{warning}</p>
                    ))}
                  </AlertDescription>
                </Alert>
              )}
              <FieldDescription>请在 15 分钟内下载。下载后可清理服务器上的压缩包，原始记录会保留。</FieldDescription>
              {job.parts.length > 1 && (
                <>
                  <FieldDescription>
                    请下载所有分卷并放在同一目录，按编号合并后解压。可用 7-Zip 从 .001 卷开始合并。
                  </FieldDescription>
                  {parts.map(({ bytes, number }) => (
                    <Button key={`${job.id}-${number}`} variant="outline" asChild>
                      <a href={`/api${path}/${job.id}/${number}`} download>
                        <DownloadIcon />
                        下载分卷 {number} · {size(bytes)}
                      </a>
                    </Button>
                  ))}
                </>
              )}
            </>
          )}
        </div>
      ) : (
        <FieldSet disabled={busy}>
          <FieldLegend>导出内容</FieldLegend>
          <div className="flex flex-col gap-2">
            {options.map(({ key, label, detail }) => (
              <Field key={key} orientation="horizontal" className="rounded-xl border bg-card p-3">
                <Checkbox
                  id={`task-log-${key}`}
                  checked={logs.includes(key)}
                  disabled={busy}
                  onCheckedChange={(checked) =>
                    setLogs((current) => (checked ? [...current, key] : current.filter((item) => item !== key)))
                  }
                />
                <FieldContent>
                  <FieldLabel className="cursor-pointer" htmlFor={`task-log-${key}`}>
                    {label}
                  </FieldLabel>
                  <FieldDescription>{detail}</FieldDescription>
                </FieldContent>
              </Field>
            ))}
          </div>
          {logs.includes("llm") && (
            <Field orientation="horizontal">
              <Checkbox
                id="task-log-full"
                checked={full}
                disabled={busy}
                onCheckedChange={(value) => setFull(value === true)}
              />
              <FieldContent>
                <FieldLabel htmlFor="task-log-full">附带每轮模型请求与回复原文</FieldLabel>
                <FieldDescription>
                  默认精简版会省略重复上下文。完整版仅包含已录制的原文，体积可能显著增加。
                </FieldDescription>
              </FieldContent>
            </Field>
          )}
          <Field orientation="horizontal">
            <FieldLabel htmlFor="log-compression">压缩等级</FieldLabel>
            <Select value={compression} onValueChange={setCompression} disabled={busy}>
              <SelectTrigger id="log-compression">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="1">1 · 最快</SelectItem>
                  <SelectItem value="3">3 · 均衡</SelectItem>
                  <SelectItem value="6">6 · 较小</SelectItem>
                  <SelectItem value="9">9 · 最小</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          <FieldDescription>预计超过 1 GiB 会再次确认。压缩后每卷最多 1 GiB，服务器导出缓存共 8 GiB。</FieldDescription>
        </FieldSet>
      )}
      <FieldDescription>
        对话、网址、正文和文件可能包含敏感信息，请妥善保管。包内 manifest.json 记录数量和缺失情况。
      </FieldDescription>
    </div>
  );
  return { content, footer };
}
