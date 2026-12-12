"use client";

import { useEffect, useState } from "react";
import { ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { api } from "@/lib/api";
import { Markdown } from "@/components/markdown";
import { useSettingsPanelActive } from "@/components/system-settings/panel-scope";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

export default function AboutPanel() {
  const active = useSettingsPanelActive();
  const [data, setData] = useState<Awaited<ReturnType<typeof api.about>>>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [checkRequest, setCheckRequest] = useState(0);
  const [checking, setChecking] = useState(false);
  const [update, setUpdate] = useState<Awaited<ReturnType<typeof api.checkUpdates>>>();
  const [checkError, setCheckError] = useState("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retrying must run the request again.
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setError("");
    api.about(controller.signal).then((result) => {
      if (!controller.signal.aborted) setData(result);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "请稍后重试。");
    });
    return () => controller.abort();
  }, [active, retry]);
  useEffect(() => {
    if (!active || checkRequest === 0) return;
    const controller = new AbortController();
    setChecking(true);
    setCheckError("");
    setUpdate(undefined);
    api.checkUpdates(controller.signal).then((result) => {
      if (!controller.signal.aborted) setUpdate(result);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setCheckError(reason instanceof Error ? reason.message : "检查更新失败，请稍后重试。");
    }).finally(() => {
      if (!controller.signal.aborted) setChecking(false);
    });
    return () => controller.abort();
  }, [active, checkRequest]);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {error && <Alert variant="destructive">
        <AlertTitle>无法读取版本信息</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
        <Button variant="outline" size="sm" onClick={() => setRetry((value) => value + 1)}>重新加载</Button>
      </Alert>}
      {!data && !error && <p role="status" className="text-muted-foreground">正在读取版本信息…</p>}
      {data && <>
        <Card>
          <CardHeader>
            <CardTitle>Fate v{data.version}</CardTitle>
            <CardDescription>当前运行版本{data.releaseDate ? ` · 发布于 ${data.releaseDate}` : ""}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="outline" size="sm" disabled={checking} onClick={() => setCheckRequest((value) => value + 1)}>
                <RefreshCwIcon data-icon="inline-start" className={checking ? "animate-spin" : undefined} />
                {checking ? "正在检查…" : "检查更新"}
              </Button>
              {checking && <span role="status" className="text-muted-foreground text-sm">正在查询发布版本…</span>}
              {update && <span role="status" className="text-sm">
                {update.updateAvailable ? `发现新版本 v${update.latestVersion}` : update.currentAhead
                  ? `当前版本高于最新公开版本 v${update.latestVersion}` : "当前已是最新版"}
              </span>}
              {update?.updateAvailable && <Button variant="link" size="sm" asChild>
                <a href={update.releaseUrl} target="_blank" rel="noopener noreferrer">
                  查看版本 <ExternalLinkIcon data-icon="inline-end" />
                </a>
              </Button>}
              {checkError && <span role="alert" className="text-destructive text-sm">{checkError}</span>}
            </div>
            {update?.updateAvailable && <p className="mt-3 text-muted-foreground text-sm">
              {data.deployment === "docker"
                ? "在部署主机运行交付包的 start.sh --update（Windows 使用 start.bat --update），或从源码启动菜单选择“在线更新 → Docker 部署”。"
                : "停止本地服务后，在 Release 安装目录运行 fate.sh（Windows 使用 fate.bat），选择“在线更新 → 本地源码部署”。"}
            </p>}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>更新日志</CardTitle>
            <CardDescription>了解每个版本新增的功能、调整的体验和修复的问题。</CardDescription>
          </CardHeader>
          <CardContent>
            <Accordion type="multiple" key={data.version} defaultValue={[data.version]}>
              {data.releases.map((release) => <AccordionItem key={release.version} value={release.version}>
                <AccordionTrigger>
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span>Fate v{release.version}</span>
                    <span className="text-muted-foreground">{release.date}</span>
                    {release.version === data.version && <Badge variant="secondary">当前版本</Badge>}
                  </span>
                </AccordionTrigger>
                <AccordionContent><Markdown text={release.body} /></AccordionContent>
              </AccordionItem>)}
            </Accordion>
            {!data.releases.length && <p className="text-muted-foreground">暂无更新记录。</p>}
          </CardContent>
        </Card>
      </>}
    </div>
  );
}
