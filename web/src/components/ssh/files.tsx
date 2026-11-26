'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUp, Download, FilePenLine, FileText, Folder, FolderPlus, Link2, RefreshCw, Trash2, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { WorkspaceEmpty } from '@/components/workspace';
import { ssh, type RemoteDirectory, type RemoteEntry } from '@/lib/ssh';

type Operation = { type: 'mkdir' } | { type: 'move' | 'delete' | 'edit'; path: string };
const title = { mkdir: '新建目录', move: '移动或重命名', delete: '删除远端条目', edit: '编辑文本' };
const kind = { directory: '目录', file: '文件', link: '符号链接', special: '特殊文件' };
const size = (value: number) => value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)} MiB` : value >= 1024 ? `${(value / 1024).toFixed(1)} KiB` : `${value} B`;
const message = (error: unknown) => error instanceof Error ? error.message : '文件操作失败';

export function SshFiles({ id }: { id: string }) {
  const [directory, setDirectory] = useState<RemoteDirectory>();
  const [location, setLocation] = useState('');
  const [error, setError] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [busy, setBusy] = useState(false);
  const [operation, setOperation] = useState<Operation>();
  const [value, setValue] = useState('');
  const [version, setVersion] = useState('');
  const uploadInput = useRef<HTMLInputElement>(null);
  const transfer = useRef<AbortController | null>(null);
  const request = useRef(0);

  const load = useCallback(async (path?: string) => {
    const current = ++request.current;
    setBusy(true); setError('');
    try {
      const result = await ssh.list(id, path);
      if (current !== request.current) return;
      setDirectory(result); setLocation(result.path);
    } catch (err) { if (current === request.current) setError(message(err)); }
    finally { if (current === request.current) setBusy(false); }
  }, [id]);

  useEffect(() => {
    void load();
    return () => { request.current++; transfer.current?.abort(); };
  }, [load]);

  function begin(next: Operation) {
    setDialogError(''); setVersion(''); setValue(next.type === 'move' ? next.path : '');
    setOperation(next);
    if (next.type === 'edit') void reloadText(next.path);
  }

  async function reloadText(path: string) {
    setBusy(true); setDialogError('');
    try {
      const text = await ssh.readText(id, path);
      setValue(text.text); setVersion(text.version);
    } catch (err) { setDialogError(message(err)); }
    finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!operation || busy) return;
    setBusy(true); setDialogError('');
    try {
      switch (operation.type) {
        case 'mkdir': if (directory) await ssh.mkdir(id, directory.path, value); break;
        case 'move': await ssh.move(id, operation.path, value); break;
        case 'delete': await ssh.remove(id, operation.path); break;
        case 'edit': await ssh.saveText(id, operation.path, value, version); break;
      }
      setOperation(undefined);
      await load(directory?.path);
    } catch (err) { setDialogError(message(err)); }
    finally { setBusy(false); }
  }

  async function upload(file?: File) {
    if (!file || !directory) return;
    setError('');
    if (file.size > 100 * 1024 * 1024) { setError('上传文件不能超过 100 MiB'); return; }
    const controller = new AbortController();
    transfer.current = controller;
    setBusy(true);
    try { await ssh.upload(id, directory.path, file, controller.signal); await load(directory.path); }
    catch (err) { setError(controller.signal.aborted ? '上传已取消' : message(err)); }
    finally { transfer.current = null; setBusy(false); }
  }

  async function download(entry: RemoteEntry) {
    if (!entry.path) return;
    setBusy(true); setError('');
    try {
      const { url } = await ssh.download(id, entry.path);
      const link = document.createElement('a');
      link.href = url; link.download = entry.name; link.referrerPolicy = 'no-referrer';
      document.body.append(link); link.click(); link.remove();
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }

  return <div className="flex flex-col gap-3">
    <form className="flex flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); if (location) void load(location); }}>
      <Button type="button" size="icon" variant="outline" aria-label="上一级目录" disabled={busy || !directory?.parent} onClick={() => void load(directory?.parent ?? undefined)}><ArrowUp /></Button>
      <Input className="min-w-44 flex-1 font-mono" aria-label="远端路径" value={location} onChange={event => setLocation(event.target.value)} placeholder="/远端路径" />
      <Button type="submit" size="sm" variant="outline" disabled={busy || !location}>转到</Button>
      <Button type="button" size="icon" variant="outline" aria-label="刷新目录" disabled={busy} onClick={() => void load(directory?.path)}><RefreshCw /></Button>
      <Button type="button" size="sm" variant="outline" disabled={busy || !directory} onClick={() => begin({ type: 'mkdir' })}><FolderPlus data-icon="inline-start" />新建目录</Button>
      <Button type="button" size="sm" variant="outline" disabled={busy || !directory} onClick={() => uploadInput.current?.click()}><Upload data-icon="inline-start" />上传</Button>
      {busy && transfer.current && <Button type="button" size="sm" variant="outline" onClick={() => transfer.current?.abort()}>取消上传</Button>}
      <input ref={uploadInput} className="hidden" type="file" onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; void upload(file);
      }} />
    </form>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!directory && busy && <p role="status" className="text-sm text-muted-foreground">正在打开 SFTP…</p>}
    {directory?.limited && <p className="text-sm text-muted-foreground">目录超过 10,000 项。可直接输入子目录的完整路径。</p>}
    {directory && (directory.entries.length === 0 ? <WorkspaceEmpty title="目录为空" /> :
      <div className="max-h-[62vh] overflow-auto rounded-md border">
        <Table>
          <TableHeader><TableRow><TableHead>名称</TableHead><TableHead>类型</TableHead><TableHead>大小</TableHead><TableHead>修改时间</TableHead><TableHead>操作</TableHead></TableRow></TableHeader>
          <TableBody>{directory.entries.map(entry => <TableRow key={entry.name}>
            <TableCell className="max-w-60 whitespace-normal break-all">
              {entry.kind === 'directory' && entry.path
                ? <Button variant="link" size="sm" className="h-auto whitespace-normal p-0 text-left" disabled={busy} onClick={() => void load(entry.path!)}><Folder data-icon="inline-start" />{entry.name}</Button>
                : <span className="flex items-center gap-2">{entry.kind === 'link' ? <Link2 className="size-4 shrink-0" /> : <FileText className="size-4 shrink-0" />}{entry.name}</span>}
            </TableCell>
            <TableCell>{kind[entry.kind]}</TableCell><TableCell>{entry.kind === 'file' ? size(entry.size) : '—'}</TableCell>
            <TableCell>{entry.modified_at ? new Date(entry.modified_at).toLocaleString() : '—'}</TableCell>
            <TableCell><div className="flex items-center gap-1">
              {entry.path && (entry.kind === 'file' || entry.kind === 'directory') && <>
                {entry.kind === 'file' && <>
                  <Button size="icon-sm" variant="ghost" aria-label={`下载 ${entry.name}`} title="下载" disabled={busy} onClick={() => void download(entry)}><Download /></Button>
                  <Button size="icon-sm" variant="ghost" aria-label={`编辑 ${entry.name}`} title="编辑文本" disabled={busy || entry.size > 1024 * 1024} onClick={() => begin({ type: 'edit', path: entry.path! })}><FilePenLine /></Button>
                </>}
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => begin({ type: 'move', path: entry.path! })}>移动</Button>
                <Button size="icon-sm" variant="ghost" aria-label={`删除 ${entry.name}`} title="删除" disabled={busy} onClick={() => begin({ type: 'delete', path: entry.path! })}><Trash2 /></Button>
              </>}
            </div></TableCell>
          </TableRow>)}</TableBody>
        </Table>
      </div>)}
    <Dialog open={!!operation} onOpenChange={open => { if (!open && !busy) setOperation(undefined); }}>
      {operation && <DialogContent className={operation.type === 'edit' ? 'sm:max-w-3xl' : undefined}>
        <DialogHeader><DialogTitle>{title[operation.type]}</DialogTitle><DialogDescription className="break-all">
          {operation.type === 'mkdir' ? directory?.path : operation.path}
        </DialogDescription></DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-4">
          {operation.type !== 'delete' && <FieldGroup><Field>
            <FieldLabel htmlFor="ssh-file-value">{operation.type === 'edit' ? '文件内容' : operation.type === 'mkdir' ? '目录名称' : '远端目标路径'}</FieldLabel>
            {operation.type === 'edit' ? <Textarea id="ssh-file-value" value={value} disabled={busy || !version} rows={15} spellCheck={false} className="max-h-[55vh] font-mono" onChange={event => setValue(event.target.value)} />
              : <Input id="ssh-file-value" required value={value} disabled={busy} onChange={event => setValue(event.target.value)} />}
          </Field></FieldGroup>}
          {dialogError && <p role="alert" className="text-sm text-destructive">{dialogError}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setOperation(undefined)}>取消</Button>
            {operation.type === 'edit' && dialogError && <Button type="button" variant="outline" disabled={busy} onClick={() => void reloadText(operation.path)}>重新加载</Button>}
            <Button type="submit" variant={operation.type === 'delete' ? 'destructive' : 'default'} disabled={busy || operation.type === 'edit' && !version}>
              {operation.type === 'delete' ? '确认删除' : '保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>}
    </Dialog>
  </div>;
}
