"use client";
import * as React from "react";

import { CopyIcon, DownloadIcon, LoaderCircleIcon } from "lucide-react";
import { toast } from "sonner";

import { FindingTraffic } from "@/components/finding-traffic";
import { HttpPacketText } from "@/components/http-code-block";
import { Markdown } from "@/components/markdown";
import { PacketDownloadButton } from "@/components/packet-download-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { api, http } from "@/lib/api";
import { auth } from "@/lib/auth";
import type { Finding, FindingReproductionDetail, FindingStep, FindingStepImage } from "@/lib/types";

const reportLink = (href: string) => /^https?:\/\//i.test(href);
const reportFormats = [
  { label: "PDF", format: "pdf" },
  { label: "Word (.docx)", format: "docx" },
  { label: "Markdown ZIP", format: "md-zip" },
] as const;
function ReportText({ text }: { text: string }) {
  return <Markdown text={text} allowLink={reportLink} />;
}
function isRunning(job: FindingReproductionDetail["job"]) {
  return job?.status === "running" || job?.status === "queued";
}

export function FindingReproductionPanel({
  finding,
  contextTask,
  readOnly,
  onChanged,
  workspace,
}: {
  finding: Finding;
  contextTask?: string;
  readOnly: boolean;
  onChanged: () => void;
  workspace?: boolean;
}) {
  const base = `/exploration/findings/${finding.finding_id}`,
    q = contextTask ? `?context_task=${encodeURIComponent(contextTask)}` : "";
  const [data, setData] = React.useState<FindingReproductionDetail>(),
    [error, setError] = React.useState("");
  const [mutating, setMutating] = React.useState(false);
  const [exportFormat, setExportFormat] = React.useState<(typeof reportFormats)[number]["format"] | null>(null);
  const exporting = exportFormat !== null;
  const busy = mutating || exporting;
  const detailURL = `${base}/reproduction${q}`;
  const generateURL = `${base}/analyze${q}`;
  const load = React.useCallback(
    async (signal?: AbortSignal) => {
      const value = await http<FindingReproductionDetail>(detailURL, { signal });
      signal?.throwIfAborted();
      setData(value);
      setError("");
      return value;
    },
    [detailURL],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: Parent version changes invalidate the saved report and its attachments.
  React.useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch((e) => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, [load, finding.report_revision, finding.report_evidence_version, finding.evidence_version]);
  const running = isRunning(data?.job);
  const watching = running || exporting;
  const notifyChanged = React.useEffectEvent(onChanged);
  React.useEffect(() => {
    if (!watching || !finding.finding_id) return;
    const id = finding.finding_id;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let waitingFor: string | undefined;
    async function poll() {
      try {
        const current = await load(signal);
        const { job } = current;
        if (waitingFor && String(job?.id) !== waitingFor) throw new Error("报告生成任务已更换，请重新导出");
        if (job && isRunning(job)) {
          if (exporting) waitingFor = String(job.id);
          timer = setTimeout(poll, 1500);
          return;
        }
        if (exportFormat) {
          if (!waitingFor && !current.report_complete) {
            if (readOnly) throw new Error("请在来源任务中生成完整报告后再导出");
            const started = await http<{ id: string | number }>(generateURL, { method: "POST", signal });
            signal.throwIfAborted();
            waitingFor = String(started.id);
            timer = setTimeout(poll, 0);
            return;
          }
          if ((waitingFor && job?.status !== "completed") || !current.report_complete) {
            const reasons: Record<string, string> = {
              stale: "报告依据已更新",
              stopped: "生成已停止",
              failed: "报告生成失败",
            };
            const reason =
              job?.error || reasons[job?.status ?? ""] || current.report_issues?.[0]?.reason || "未生成完整报告";
            throw new Error(`${reason}，未导出文件`);
          }
          await api.exportFindings({
            format: exportFormat,
            scope: "selected",
            ids: [id],
            contextTask,
            reportRevision: current.report_revision,
            signal,
          });
          if (signal.aborted) return;
          toast.success("完整报告已开始下载");
          setExportFormat(null);
        }
        if (!exporting || waitingFor) notifyChanged();
      } catch (e) {
        if (signal.aborted) return;
        if (exporting) {
          setExportFormat(null);
          toast.error((e as Error).message);
        } else setError((e as Error).message);
      }
    }
    timer = setTimeout(poll, exporting ? 0 : 1500);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [watching, exporting, exportFormat, load, generateURL, finding.finding_id, contextTask, readOnly]);
  async function act(fn: () => Promise<unknown>) {
    setMutating(true);
    try {
      await fn();
      await load();
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setMutating(false);
    }
  }
  const repro = data ? data.reproduction : finding.reproduction;
  const traffic = data?.traffic ?? [];
  const captures = new Map(traffic.map((binding) => [binding.snapshot_id, binding.snapshot.capture]));
  const packetTask = finding.source_task_id ?? finding.task_id ?? contextTask;
  const imageRevision = data ? `${data.report_revision}-${data.evidence_version}` : undefined;
  const stepIssues = new Map(data?.report_issues?.map((issue) => [issue.step_id, issue.reason]));
  function isPartial(step: FindingStep, side: "request" | "response") {
    if (step.truncated || stepIssues.has(step.id)) return true;
    return side === "request"
      ? (step.request_excerpted ?? step.packet_download)
      : step.response_excerpted === true || step.packet_download === true;
  }
  const jobStatus = data?.job?.status;
  const sections = data?.report_sections ?? finding.report_sections;
  const descriptionText = sections?.description || finding.summary || "暂无描述。";
  const discovery = (
    [
      ["vulnerability", "漏洞发现思路"],
      ["asset", "资产发现思路"],
    ] as const
  ).map(([key, label]) => {
    const value = sections?.discovery?.[key];
    return value?.trim() ? (
      <section className="task-finding-section" key={key}>
        <h2>{label}</h2>
        <ReportText text={value} />
      </section>
    ) : null;
  });
  const exportProgress = running ? "生成后自动导出" : "正在导出…";
  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      {!readOnly && (
        <Button
          variant="outline"
          disabled={busy || running}
          onClick={() => void act(() => http(generateURL, { method: "POST" }))}
        >
          {finding.report?.trim() || data?.report_revision ? "重新生成报告" : "生成报告"}
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button disabled={busy || !data} aria-busy={exporting} title="导出完整报告，需要时自动生成">
            {exporting ? <LoaderCircleIcon className="animate-spin" /> : <DownloadIcon />}
            {exporting ? exportProgress : "导出报告"}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align={workspace ? "start" : "end"} className="min-w-40">
          {reportFormats.map(({ format, label }) => (
            <DropdownMenuItem key={format} onSelect={() => setExportFormat(format)}>
              {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
  const sectionList = (values: string[]) => (
    <ul className="list-disc space-y-2 pl-5 marker:text-muted-foreground">
      {values.map((value, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Read-only report lines can be identical and have no persistent ID.
        <li key={i}>
          <ReportText text={value} />
        </li>
      ))}
    </ul>
  );
  const contents = (
    <>
      {error && (
        <Alert>
          <AlertDescription>
            {error}
            <Button variant="ghost" disabled={busy} onClick={() => void load().catch((e) => setError(e.message))}>
              重试
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {data?.job && (
        <Alert>
          <AlertDescription>
            {(
              {
                queued: "排队等待 Reporter",
                running: "Reporter 正在读取证据、整理报告并保存",
                completed: data.report_complete ? "完整报告已保存" : "报告尚不完整",
                incomplete: "报告已保存，材料不完整",
                stale: "报告依据已更新",
                failed: "报告整理失败，请查看原因后重新生成",
                stopped: "报告整理已停止",
              } as Record<string, string>
            )[jobStatus ?? ""] ?? "正在准备报告"}
            {data.job.error && `：${data.job.error}`}
          </AlertDescription>
        </Alert>
      )}
      <section className="task-finding-section">
        <h2>漏洞描述</h2>
        <ReportText text={descriptionText} />
      </section>
      {discovery}
      {sections?.impact.length ? (
        <section className="task-finding-section">
          <h2>具体影响</h2>
          {sectionList(sections.impact)}
        </section>
      ) : null}
      {!sections && finding.report?.trim() && <ReportText text={finding.report} />}
      <section className="task-finding-section">
        <h2>复现步骤</h2>
        {stepIssues.has(null) && (
          <Alert>
            <AlertDescription>{stepIssues.get(null)}</AlertDescription>
          </Alert>
        )}
        {data && (
          <FindingTraffic
            key={base + q}
            base={base}
            contextTask={contextTask}
            task={finding.source_task_id ?? finding.task_id ?? contextTask}
            bindings={traffic}
            used={new Set(repro?.steps.flatMap((step) => (step.traffic_id ? [step.traffic_id] : [])) ?? [])}
            version={data.evidence_version}
            readOnly={readOnly}
            busy={busy || running}
            mutate={act}
          />
        )}
        {repro && (
          <>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <strong className="font-semibold">入口</strong>
              <ReportText text={repro.entry_point || "未记录"} />
            </div>
            {repro.prerequisites.length > 0 && (
              <>
                <strong className="font-semibold">前置条件</strong>
                {sectionList(repro.prerequisites)}
              </>
            )}
            {repro.steps.map((step, i) => (
              <section key={step.id} className="flex min-w-0 flex-col gap-3 py-2">
                <h3 className="flex items-center gap-3">
                  <Badge variant="info" className="px-3 font-semibold text-sm">
                    步骤 {i + 1}
                  </Badge>
                  <Separator className="min-w-0 flex-1" />
                </h3>
                <div className="font-medium">
                  <ReportText text={step.action || "验证"} />
                </div>
                {step.expected && (
                  <div className="space-y-1">
                    <strong className="text-muted-foreground text-sm">预期结果</strong>
                    <ReportText text={step.expected} />
                  </div>
                )}
                {step.proves && (
                  <div className="space-y-1 border-border border-t pt-2.5">
                    <h4 className="font-semibold text-sm">结论</h4>
                    <ReportText text={step.proves} />
                  </div>
                )}
                {stepIssues.has(step.id) && (
                  <Alert>
                    <AlertDescription>{stepIssues.get(step.id)}</AlertDescription>
                  </Alert>
                )}
                {step.packet_note && step.packet_note !== stepIssues.get(step.id) && (
                  <p className="text-muted-foreground text-sm">{step.packet_note}</p>
                )}
                <Packet
                  label="请求 / 命令"
                  value={step.request}
                  httpPacket={isHttpStep(step)}
                  partial={isPartial(step, "request")}
                  task={packetTask}
                  trafficId={step.verified ? step.traffic_id : undefined}
                  side="request"
                  complete={
                    captures.get(step.traffic_id ?? "")?.request === "complete" || step.packet_state === "complete"
                  }
                />
                <Packet
                  label="响应 / 输出"
                  value={step.response}
                  httpPacket={isHttpStep(step)}
                  partial={isPartial(step, "response")}
                  task={packetTask}
                  trafficId={step.verified ? step.traffic_id : undefined}
                  side="response"
                  complete={
                    captures.get(step.traffic_id ?? "")?.response === "complete" || step.packet_state === "complete"
                  }
                />
                <Images
                  images={data?.images.filter((im) => im.step_id === step.id) ?? []}
                  base={base}
                  q={q}
                  revision={imageRevision}
                  disabled={busy || readOnly}
                  mutate={(fn) => act(fn)}
                />
              </section>
            ))}
            {!sections?.discovery && repro.provenance && (
              <>
                <strong className="font-semibold">发现来源</strong>
                <ReportText text={repro.provenance} />
              </>
            )}
          </>
        )}
        <Images
          images={data?.images.filter((im) => !im.step_id || !repro?.steps.some((s) => s.id === im.step_id)) ?? []}
          base={base}
          q={q}
          disabled={busy || readOnly}
          mutate={(fn) => act(fn)}
        />
      </section>
      {sections?.remediation.length ? (
        <section className="task-finding-section">
          <h2>修复建议</h2>
          {sectionList(sections.remediation)}
        </section>
      ) : null}
    </>
  );
  if (workspace)
    return (
      <>
        {actions}
        {contents}
      </>
    );
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>漏洞报告</CardTitle>
          {actions}
        </div>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">{contents}</CardContent>
    </Card>
  );
}
function isHttpStep(step: FindingStep) {
  return (
    Boolean(step.traffic_id) ||
    /^[A-Z][A-Z0-9-]*\s+\S+\s+HTTP\/\S+(?:\r?\n|$)/.test(step.request) ||
    /^HTTP\/\S+\s+\d{3}\b/.test(step.response)
  );
}

function Packet({
  label,
  value,
  httpPacket,
  partial,
  task,
  trafficId,
  side,
  complete,
}: {
  label: string;
  value: string;
  httpPacket: boolean;
  partial?: boolean;
  task?: string;
  trafficId?: string;
  side: "request" | "response";
  complete: boolean;
}) {
  const copyLabel = partial ? "复制当前片段" : "复制报文";
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="font-semibold text-sm">
        {label}
        {value && partial && "（节选）"}
        {!value && "（原始证据缺失）"}
      </p>
      {value && (
        <div className="relative min-w-0 overflow-hidden rounded-md bg-muted">
          <pre className="min-w-0 overflow-x-auto whitespace-pre-wrap break-words p-3 pr-20 pb-10 text-xs">
            {httpPacket ? <HttpPacketText raw={value} /> : value}
          </pre>
          <div className="absolute right-2 bottom-2 flex items-center gap-1 rounded-md bg-muted">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={copyLabel}
              title={copyLabel}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(value);
                  toast.success(partial ? "已复制当前片段" : "已复制报文");
                } catch {
                  toast.error("复制失败");
                }
              }}
            >
              <CopyIcon />
            </Button>
            {trafficId && <PacketDownloadButton task={task} id={trafficId} side={side} disabled={!complete} />}
          </div>
        </div>
      )}
    </div>
  );
}
function Images({
  images,
  base,
  q,
  revision,
  disabled,
  mutate,
}: {
  images: FindingStepImage[];
  base: string;
  q: string;
  revision?: string;
  disabled: boolean;
  mutate: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  if (!images.length) return null;
  return (
    <div className="flex flex-col gap-2">
      {images.map((image) =>
        image.generated ? (
          <EvidenceImage
            key={image.id}
            src={`/api${base}/images/${image.id}${q}${q ? "&" : "?"}revision=${revision ?? ""}`}
            caption="HTTP 请求与响应截图"
          />
        ) : (
          <figure className="flex flex-col gap-2" key={image.id}>
            <EvidenceImage src={`/api${base}/images/${image.id}${q}`} caption={image.caption} />
            <Input
              aria-label="证据图注"
              disabled={disabled}
              defaultValue={image.caption}
              onBlur={(e) => {
                if (e.target.value !== image.caption)
                  void mutate(() =>
                    http(`${base}/images/${image.id}${q}`, {
                      method: "PATCH",
                      body: JSON.stringify({ caption: e.target.value }),
                    }),
                  );
              }}
            />
            {!disabled && (
              <div className="flex gap-2">
                <Button
                  variant="ghost"
                  onClick={() => void mutate(() => http(`${base}/images/${image.id}${q}`, { method: "DELETE" }))}
                >
                  删除截图
                </Button>
                <Button
                  variant="ghost"
                  onClick={() =>
                    void mutate(() =>
                      http(`${base}/images/${image.id}${q}`, {
                        method: "PATCH",
                        body: JSON.stringify({ position: Math.max(0, image.position - 1) }),
                      }),
                    )
                  }
                >
                  前移截图
                </Button>
              </div>
            )}
          </figure>
        ),
      )}
    </div>
  );
}
function EvidenceImage({ src, caption }: { src: string; caption: string }) {
  const [url, setURL] = React.useState("");
  React.useEffect(() => {
    const controller = new AbortController();
    let object = "";
    fetch(src, { headers: { "X-Fate-Token": auth.getToken() ?? "" }, signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error("图片不可用");
        return r.blob();
      })
      .then((blob) => {
        if (controller.signal.aborted) return;
        object = URL.createObjectURL(blob);
        setURL(object);
      })
      .catch(() => {
        if (!controller.signal.aborted) setURL("");
      });
    return () => {
      controller.abort();
      if (object) URL.revokeObjectURL(object);
    };
  }, [src]);
  return url ? (
    // biome-ignore lint/performance/noImgElement: This authenticated image uses a temporary local blob URL.
    <img className="max-h-96 max-w-full self-start object-contain" src={url} alt={caption || "漏洞证据截图"} />
  ) : (
    <p>截图加载中或不可用</p>
  );
}
