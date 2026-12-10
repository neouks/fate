"use client";

import * as React from "react";
import { PacketDownloadButton } from "@/components/packet-download-button";
import { CopyIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api";
import { appendEvidencePage, evidencePageBytes, type EvidenceText } from "@/lib/evidence-pages";
import type { TrafficPacketState } from "@/lib/types";

type PacketSide = "request" | "response";

function packetText(bytes: Uint8Array, hasMore = false) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: hasMore });
  } catch {
    return null;
  }
}

function base64Packet(bytes: Uint8Array) {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return btoa(binary);
}

function packetPreview(packet: EvidenceText) {
  const text = packetText(packet.bytes, packet.page.next_offset !== null);
  if (text !== null) return text.trim() ? text : "暂无已保存内容";

  const end = packet.bytes.findIndex(
    (byte, index, bytes) =>
      byte === 13 && bytes[index + 1] === 10 && bytes[index + 2] === 13 && bytes[index + 3] === 10,
  );
  const head = end > 0 ? new TextDecoder("latin1").decode(packet.bytes.subarray(0, end + 4)) : "";
  return head + "含二进制数据。复制时使用 Base64。";
}

export function FindingTrafficPacket({
  task,
  id,
  side,
  state,
}: {
  task?: string;
  id: string;
  side: PacketSide;
  state: TrafficPacketState;
}) {
  const label = side === "request" ? "请求" : "响应";
  const controller = React.useRef<AbortController | null>(null);
  const [packet, setPacket] = React.useState<EvidenceText>();
  const [error, setError] = React.useState("");
  const [loading, setLoading] = React.useState(true);
  const [copying, setCopying] = React.useState(false);

  const load = React.useCallback(
    async (signal: AbortSignal, previous?: EvidenceText) => {
      setLoading(true);
      setError("");
      try {
        const page = await api.trafficPacket(task, id, side, previous?.page.next_offset ?? 0, signal);
        if (!signal.aborted) setPacket(appendEvidencePage(previous, page));
      } catch (cause) {
        if (!signal.aborted) setError((cause as Error).message);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [task, id, side],
  );

  React.useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    void load(active.signal);
    return () => active.abort();
  }, [load]);

  async function copy() {
    const signal = controller.current?.signal;
    if (!packet || !signal) return;
    setCopying(true);
    const readText = async () => {
      const bytes = new Uint8Array(packet.page.total);
      bytes.set(packet.bytes);
      let length = packet.bytes.length;
      let offset = packet.page.next_offset;
      while (offset !== null) {
        const page = await api.trafficPacket(task, id, side, offset, signal);
        const chunk = evidencePageBytes(page);
        if (
          page.offset !== length ||
          page.total !== bytes.length ||
          !chunk.length ||
          length + chunk.length > bytes.length ||
          (page.next_offset !== null && page.next_offset !== length + chunk.length)
        ) {
          throw new Error("报文分页数据不完整");
        }
        bytes.set(chunk, length);
        length += chunk.length;
        offset = page.next_offset;
      }
      if (length !== bytes.length) throw new Error("报文分页数据不完整");
      const text = packetText(bytes);
      return { text: text ?? base64Packet(bytes), binary: text === null };
    };
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard) throw new Error("当前浏览器无法写入剪贴板");
      const content = readText();
      const write =
        typeof ClipboardItem !== "undefined" && clipboard.write
          ? clipboard.write([
              new ClipboardItem({ "text/plain": content.then(({ text }) => new Blob([text], { type: "text/plain" })) }),
            ])
          : content.then(({ text }) => clipboard.writeText(text));
      const [{ binary }] = await Promise.all([content, write]);
      if (!signal.aborted) toast.success(binary ? "已复制 Base64 报文" : label + "已复制");
    } catch (cause) {
      if (!signal.aborted) toast.error("复制" + label + "失败", { description: (cause as Error).message });
    } finally {
      if (!signal.aborted) setCopying(false);
    }
  }

  const next = packet?.page.next_offset;
  return (
    <section
      aria-label={label + "报文"}
      className="flex min-w-0 flex-col overflow-hidden rounded-lg border bg-background"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-2">
        <h4 className="font-medium text-sm">{label}</h4>
        {state !== "complete" && (
          <span className="text-muted-foreground text-xs">{state === "truncated" ? "采集已截断" : "完整性未确认"}</span>
        )}
        {packet && <span className="font-mono text-muted-foreground text-xs">{packet.page.total} B</span>}
        <Button size="sm" variant="ghost" className="ml-auto" disabled={!packet || copying} onClick={() => void copy()}>
          {copying ? <Spinner aria-label="正在读取报文" /> : <CopyIcon data-icon="inline-start" />}
          {copying ? "复制中" : "复制" + label}
        </Button>
      </header>
      {packet && (
        <div className="relative min-w-0">
        <pre
          tabIndex={0}
          aria-label={label + "内容"}
          className="max-h-64 overflow-auto bg-muted/40 p-3 pr-12 pb-10 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {packetPreview(packet)}
        </pre>
        <div className="absolute right-2 bottom-2 rounded-md bg-muted"><PacketDownloadButton task={task} id={id} side={side} disabled={state!=="complete"}/></div>
        </div>
      )}
      {error && (
        <p role="alert" className="px-3 pt-2 text-destructive text-sm">
          {error}
        </p>
      )}
      {(loading || error || next != null) && (
        <div className="flex items-center gap-2 px-3 py-2 text-muted-foreground text-xs">
          {loading ? (
            <>
              <Spinner aria-label="正在加载报文" /> 正在读取{label}…
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (controller.current) void load(controller.current.signal, packet);
              }}
            >
              {error ? "重试" : "加载更多"}
            </Button>
          )}
          {packet && next != null && (
            <span>
              已显示 {packet.bytes.length} / {packet.page.total} B
            </span>
          )}
        </div>
      )}
    </section>
  );
}
