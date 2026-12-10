"use client";

import * as React from "react";

import { DownloadIcon } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { auth } from "@/lib/auth";
import { entryAwareFetch } from "@/lib/http-auth";

export function PacketDownloadButton({
  task,
  id,
  side,
  disabled = false,
}: {
  task?: string;
  id: string;
  side: "request" | "response";
  disabled?: boolean;
}) {
  const [busy, setBusy] = React.useState(false);
  const controller = React.useRef<AbortController | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing the packet must cancel its download.
  React.useEffect(() => {
    setBusy(false);
    return () => {
      controller.current?.abort();
      controller.current = null;
    };
  }, [task, id, side]);
  const label = side === "request" ? "请求" : "响应";
  async function download() {
    if (controller.current || disabled) return;
    const active = new AbortController();
    controller.current = active;
    setBusy(true);
    try {
      const query = new URLSearchParams({ side, format: "packet", download: "1" });
      if (task) query.set("task", task);
      const response = await entryAwareFetch(`/api/traffic/exchange/${encodeURIComponent(id)}/body?${query}`, {
        headers: { "X-Fate-Token": auth.getToken() ?? "" },
        signal: active.signal,
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.error || error?.message || `下载失败（${response.status}）`);
      }
      const blob = await response.blob();
      if (active.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${id.replace(/[^\w-]/g, "_")}-${side}.http`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (!active.signal.aborted) toast.error((error as Error).message);
    } finally {
      if (controller.current === active) controller.current = null;
      if (!active.signal.aborted) setBusy(false);
    }
  }
  const title = disabled ? `原始${label}采集不完整，无法下载完整包` : `下载完整${label}包`;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={title}
      title={title}
      disabled={busy || disabled}
      onClick={() => void download()}
    >
      {busy ? <Spinner /> : <DownloadIcon />}
    </Button>
  );
}
