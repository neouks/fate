"use client";

import { useEffect, useState } from "react";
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
            <p className="text-sm text-muted-foreground">版本号采用主版本.次版本.修订版本：重大变化更新主版本，新增功能更新次版本，问题修复更新修订版本。</p>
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
