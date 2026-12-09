"use client";

import * as React from "react";

import { Download, FileUp, RefreshCw, Save, Search } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { http } from "@/lib/api";
import { auth } from "@/lib/auth";
import { entryAwareFetch } from "@/lib/http-auth";

type Document = {
  content: string;
  version: string;
  entry_count: number;
  editable: boolean;
  offset: number;
  next_offset: number;
  has_more: boolean;
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob),
    anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function DictionaryEditor({
  id,
  name,
  onSaved,
  onDirtyChange,
  onBusyChange,
}: {
  id: number;
  name: string;
  onSaved: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const [document, setDocument] = React.useState<Document | null>(null),
    [draft, setDraft] = React.useState("");
  const [loading, setLoading] = React.useState(true),
    [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState("");
  const [query, setQuery] = React.useState(""),
    [confirmReload, setConfirmReload] = React.useState(false);
  const editor = React.useRef<HTMLTextAreaElement>(null),
    gutter = React.useRef<HTMLPreElement>(null),
    file = React.useRef<HTMLInputElement>(null);
  const controller = React.useRef<AbortController | null>(null),
    lastQuery = React.useRef("");
  const dirty = !!document && draft !== document.content;
  const filename = `${name.replace(/[^\w\u4e00-\u9fff-]/g, "_")}.txt`;
  const lines = Math.max(1, draft.split("\n").length);
  const lineNumbers = React.useMemo(
    () => Array.from({ length: lines }, (_, i) => (document?.offset ?? 0) + i + 1).join("\n"),
    [lines, document?.offset],
  );
  const accept = React.useCallback((next: Document) => {
    setDocument(next);
    setDraft(next.content);
    lastQuery.current = "";
    if (editor.current) editor.current.scrollTop = 0;
    if (gutter.current) gutter.current.scrollTop = 0;
  }, []);
  const load = React.useCallback(
    async (offset = 0) => {
      controller.current?.abort();
      const current = new AbortController();
      controller.current = current;
      setLoading(true);
      setError("");
      try {
        const next = await http<Document>(`/dictionaries/${id}/content?offset=${offset}`, { signal: current.signal });
        if (!current.signal.aborted) accept(next);
      } catch (e) {
        if (!current.signal.aborted) setError(message(e));
      } finally {
        if (!current.signal.aborted) setLoading(false);
      }
    },
    [id, accept],
  );
  React.useEffect(() => {
    void load();
    return () => controller.current?.abort();
  }, [load]);
  React.useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);
  React.useEffect(() => {
    onBusyChange(busy || loading);
  }, [busy, loading, onBusyChange]);
  React.useEffect(
    () => () => {
      onDirtyChange(false);
      onBusyChange(false);
    },
    [onDirtyChange, onBusyChange],
  );
  React.useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  async function save() {
    if (!document?.editable || !dirty || busy || loading) return;
    setBusy(true);
    setError("");
    try {
      const next = await http<Document & { duplicates: number }>(`/dictionaries/${id}/content`, {
        method: "PUT",
        body: JSON.stringify({ content: draft, version: document.version }),
      });
      accept(next);
      toast.success(`已保存 ${next.entry_count} 条${next.duplicates ? `，合并 ${next.duplicates} 条重复内容` : ""}`);
      await onSaved();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function importFile(value: File) {
    if (busy || dirty || loading) return;
    if (value.size > 4 * 1024 * 1024) {
      toast.error("单个 TXT 文件不得超过 4 MB");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const content = await value.text();
      const result = await http<{ inserted: number; duplicates: number }>(`/dictionaries/${id}/import`, {
        method: "POST",
        body: JSON.stringify({ content }),
      });
      await load();
      await onSaved();
      toast.success(`已导入 ${result.inserted} 条，跳过 ${result.duplicates} 条重复内容`);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
      if (file.current) file.current.value = "";
    }
  }
  async function exportFile() {
    try {
      const response = await entryAwareFetch(`/api/dictionaries/${id}/export`, {
        headers: { "X-Fate-Token": auth.getToken() ?? "" },
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`导出失败 (${response.status})`);
      download(await response.blob(), filename);
    } catch (e) {
      toast.error(message(e));
    }
  }
  function findNext() {
    const element = editor.current;
    if (!query || !element) return;
    const from = lastQuery.current === query ? element.selectionEnd : 0;
    const content = draft.toLowerCase(),
      needle = query.toLowerCase();
    let at = content.indexOf(needle, from);
    if (at < 0) at = content.indexOf(needle);
    if (at < 0) {
      toast.info("没有找到匹配内容");
      return;
    }
    lastQuery.current = query;
    element.focus();
    element.setSelectionRange(at, at + query.length);
    element.scrollTop = Math.max(0, (draft.slice(0, at).split("\n").length - 2) * 24);
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy || loading || !document?.editable || !dirty} onClick={() => void save()}>
          <Save data-icon="inline-start" />
          {busy ? "处理中…" : "保存内容"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || loading}
          onClick={() => (dirty ? setConfirmReload(true) : void load(document?.offset ?? 0))}
        >
          <RefreshCw data-icon="inline-start" />
          重新读取
        </Button>
        <input
          ref={file}
          type="file"
          accept=".txt,text/plain"
          className="hidden"
          onChange={(e) => {
            const value = e.target.files?.[0];
            if (value) void importFile(value);
          }}
        />
        <Button size="sm" variant="outline" disabled={busy || loading || dirty} onClick={() => file.current?.click()}>
          <FileUp data-icon="inline-start" />
          导入 TXT
        </Button>
        <Button size="sm" variant="outline" onClick={() => void exportFile()}>
          <Download data-icon="inline-start" />
          导出 TXT
        </Button>
        {dirty && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => download(new Blob([draft], { type: "text/plain;charset=utf-8" }), `未保存-${filename}`)}
          >
            下载当前编辑
          </Button>
        )}
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-muted-foreground text-xs" role="status">
          {loading ? "正在读取字典…" : dirty ? "有未保存修改" : `共 ${document?.entry_count ?? 0} 条`}
        </span>
        <div className="flex w-full max-w-sm gap-2">
          <Input
            aria-label="查找字典内容"
            placeholder="查找内容…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                findNext();
              }
            }}
          />
          <Button variant="outline" size="sm" disabled={!query || loading} onClick={findNext}>
            <Search data-icon="inline-start" />
            下一个
          </Button>
        </div>
      </div>
      {document && !document.editable && (
        <Alert>
          <AlertDescription>
            此字典超过 4 MB 或 50,000 条，按连续文本分页查看。可导入、导出；当前片段不会作为全文保存。
          </AlertDescription>
        </Alert>
      )}
      <div className="relative min-w-0 overflow-hidden rounded-lg border bg-background focus-within:ring-2 focus-within:ring-ring/50">
        <pre
          ref={gutter}
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 m-0 w-14 overflow-hidden border-r bg-muted/40 px-2 py-3 text-right font-mono text-muted-foreground text-sm leading-6 select-none"
        >
          {lineNumbers}
        </pre>
        <Textarea
          ref={editor}
          aria-label="字典内容"
          spellCheck={false}
          wrap="off"
          autoCapitalize="off"
          autoCorrect="off"
          className="h-[min(60vh,36rem)] min-h-64 max-h-none resize-none rounded-none border-0 py-3 pr-3 pl-16 font-mono text-sm leading-6 field-sizing-fixed focus-visible:ring-0"
          value={draft}
          readOnly={busy || loading || !document?.editable}
          placeholder={loading ? "读取中…" : "在此输入或粘贴字典内容，每行一个条目"}
          onChange={(e) => setDraft(e.target.value)}
          onScroll={(e) => {
            if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              void save();
            }
          }}
        />
      </div>
      <p className="text-muted-foreground text-xs">每行一个条目，保存时忽略空行并合并重复内容。Ctrl / ⌘ + S 保存。</p>
      {document && !document.editable && (
        <div className="flex flex-wrap items-center justify-end gap-2 text-sm">
          <span>
            {document.offset + 1}–{document.next_offset} / {document.entry_count}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || busy || document.offset === 0}
            onClick={() => void load(Math.max(0, document.offset - 1000))}
          >
            上一页
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || busy || !document.has_more}
            onClick={() => void load(document.next_offset)}
          >
            下一页
          </Button>
        </div>
      )}
      <AlertDialog open={confirmReload} onOpenChange={setConfirmReload}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的修改？</AlertDialogTitle>
            <AlertDialogDescription>
              重新读取服务器内容会替换当前编辑，可先下载当前编辑作为备份。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>继续编辑</AlertDialogCancel>
            <AlertDialogAction onClick={() => void load()}>放弃并重新读取</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
