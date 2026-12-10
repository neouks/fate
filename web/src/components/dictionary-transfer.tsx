"use client";

import * as React from "react";

import { Download, FolderOpen, Upload } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { auth } from "@/lib/auth";
import { entryAwareFetch } from "@/lib/http-auth";

type ImportResult = {
  items: { id: number; path: string; created: boolean; inserted: number; duplicates: number }[];
  skipped: string[];
  inserted: number;
  duplicates: number;
};
async function transfer(path: string, init?: RequestInit) {
  const response = await entryAwareFetch(`/api/dictionaries/${path}`, {
    ...init,
    headers: { "X-Fate-Token": auth.getToken() ?? "" },
    cache: "no-store",
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error ?? error.message ?? `操作失败 (${response.status})`);
  }
  return response;
}
export function DictionaryTransfer({
  disabled,
  categories,
  onImported,
}: {
  disabled: boolean;
  categories: { id: number; name: string }[];
  onImported: () => Promise<void>;
}) {
  const [open, setOpen] = React.useState(false),
    [exportOpen, setExportOpen] = React.useState(false);
  const [files, setFiles] = React.useState<File[]>([]),
    [scope, setScope] = React.useState("all");
  const [busy, setBusy] = React.useState(false),
    [result, setResult] = React.useState<ImportResult | null>(null),
    [error, setError] = React.useState("");
  const fileInput = React.useRef<HTMLInputElement>(null),
    folderInput = React.useRef<HTMLInputElement>(null);
  function selectFiles(selected: FileList | null) {
    setFiles(Array.from(selected ?? []));
    setError("");
    setResult(null);
  }
  async function importFiles() {
    if (disabled || busy || !files.length) return;
    if (files.length > 512 || files.reduce((n, file) => n + file.size, 0) > 32 * 1024 * 1024) {
      setError("单次最多 512 个文件，上传总大小不超过 32 MB");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const body = new FormData();
      for (const file of files) body.append("files", file, file.webkitRelativePath || file.name);
      const imported: ImportResult = await (await transfer("import", { method: "POST", body })).json();
      setResult(imported);
      setFiles([]);
      await onImported();
      toast.success(`已导入 ${imported.items.length} 个文件，新增 ${imported.inserted} 条`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function exportFiles() {
    setBusy(true);
    setError("");
    try {
      const response = await transfer(`export${scope === "all" ? "" : `?category_id=${scope}`}`);
      const url = URL.createObjectURL(await response.blob()),
        link = document.createElement("a");
      link.href = url;
      link.download = "dictionaries.zip";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button
        variant="outline"
        disabled={disabled || busy}
        onClick={() => {
          setOpen(true);
          setError("");
          setResult(null);
          setFiles([]);
        }}
      >
        <Upload data-icon="inline-start" />
        导入
      </Button>
      <Button
        variant="outline"
        disabled={busy}
        onClick={() => {
          setExportOpen(true);
          setError("");
        }}
      >
        <Download data-icon="inline-start" />
        导出
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!busy) setOpen(value);
        }}
      >
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>导入字典</DialogTitle>
            <DialogDescription>
              文件的直接父文件夹作为分类，文件名（不含扩展名）作为字典名；根文件进入未分类。同分类同名字典追加去重，不覆盖已有条目。
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <p className="text-muted-foreground text-xs">
              支持 TXT、DIC、LIST、LST、CSV、TSV（每行一条），以及 ZIP、TAR、TAR.GZ、TGZ、GZ。自动识别 UTF-8、带 BOM 的
              UTF-16 和 GB18030。忽略隐藏文件及其他格式，不展开嵌套压缩包。
            </p>
            <div className="flex gap-2">
              <Button variant="outline" disabled={busy} onClick={() => fileInput.current?.click()}>
                <Upload data-icon="inline-start" />
                选择文件 / 压缩包
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => folderInput.current?.click()}>
                <FolderOpen data-icon="inline-start" />
                选择文件夹
              </Button>
            </div>
            <input
              ref={fileInput}
              aria-label="导入文件"
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                selectFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <input
              ref={(element) => {
                folderInput.current = element;
                element?.setAttribute("webkitdirectory", "");
              }}
              aria-label="导入文件夹"
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                selectFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <p className="text-muted-foreground text-xs">
              上传合计 ≤32 MB；展开合计 ≤64 MB、≤512 个文件；单文件 ≤16 MB、≤25 万行；单批次 ≤50
              万行。整批校验通过后写入。
            </p>
            {files.length > 0 && (
              <div className="max-h-48 overflow-auto rounded-md border p-3 text-xs">
                <p className="mb-2">已选 {files.length} 个文件</p>
                {files.map((file, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: immutable file-selection snapshot, replaced as a whole.
                  <p key={i} className="break-all">
                    {file.webkitRelativePath || file.name}
                  </p>
                ))}
              </div>
            )}
            {result && (
              <div className="flex max-h-64 flex-col gap-2 overflow-auto rounded-md border p-3 text-sm" role="status">
                <p>
                  新增 {result.inserted} 条 · 重复 {result.duplicates} 条 · 跳过 {result.skipped.length} 个文件
                </p>
                {result.items.map((item, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: immutable batch receipts may repeat paths across archives.
                  <p key={i} className="break-all text-xs">
                    {item.path} · {item.created ? "新建" : "合并"} · 新增 {item.inserted} / 重复 {item.duplicates}
                  </p>
                ))}
                {result.skipped.map((file, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: immutable skipped-file snapshot may repeat paths.
                  <p key={`skip-${i}`} className="break-all text-muted-foreground text-xs">
                    已跳过：{file}
                  </p>
                ))}
              </div>
            )}
            {error && (
              <p role="alert" className="text-destructive text-sm">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              关闭
            </Button>
            <Button disabled={disabled || busy || !files.length} onClick={importFiles}>
              {busy ? "导入中…" : "开始导入"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={exportOpen}
        onOpenChange={(value) => {
          if (!busy) setExportOpen(value);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>导出字典</DialogTitle>
            <DialogDescription>
              按分类文件夹打包为 ZIP，每个字典保存为 UTF-8
              文本，可重新导入。导出已保存的内容，文件名中的路径与特殊字符会转义。
            </DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor="dictionary-export-scope">导出范围</FieldLabel>
            <Select value={scope} disabled={busy} onValueChange={setScope}>
              <SelectTrigger id="dictionary-export-scope">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">全部字典</SelectItem>
                  <SelectItem value="0">未分类</SelectItem>
                  {categories.map((category) => (
                    <SelectItem key={category.id} value={String(category.id)}>
                      {category.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setExportOpen(false)}>
              取消
            </Button>
            <Button disabled={busy} onClick={exportFiles}>
              {busy ? "导出中…" : "下载 ZIP"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
