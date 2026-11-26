'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { FolderOpen, Pencil, Plus, Server, Terminal } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { PageHeading, WorkspaceEmpty, WorkspaceError } from '@/components/workspace';
import { SshFiles } from '@/components/ssh/files';
import { SshTerminal } from '@/components/ssh/terminal';
import { sessionStorageKey, ssh, type ServerInput, type SshServer, type SshSession } from '@/lib/ssh';

const blankServer: ServerInput = { name: '', host: '', port: 22, username: '' };
const statusText = { connecting: '连接中', verify_host: '待验证指纹', ready: '已连接', closed: '已断开', error: '连接失败' };
const errorText = (error: unknown) => error instanceof Error ? error.message : '操作失败';
const endpoint = (server: SshServer) => `${server.username}@${server.host.includes(':') ? `[${server.host}]` : server.host}:${server.port}`;
type Danger = 'delete' | 'clear' | 'reset';
const actionTitle = { delete: '删除服务器', clear: '清除凭据', reset: '重置主机指纹' };
type Modal = { type: 'profile'; server?: SshServer } | { type: 'connect'; server: SshServer } | { type: 'danger'; action: Danger; server: SshServer };

export default function ServersPage() {
  const [servers, setServers] = useState<SshServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [sessionError, setSessionError] = useState('');
  const [sessions, setSessions] = useState<SshSession[]>([]);
  const [activeId, setActiveId] = useState('');
  const [restored, setRestored] = useState(false);
  const [view, setView] = useState('terminal');
  const [modal, setModal] = useState<Modal>();
  const [verifying, setVerifying] = useState(false);
  const active = sessions.find(item => item.id === activeId);

  const reload = useCallback(async () => {
    setError(''); setLoading(true);
    try { setServers(await ssh.servers()); }
    catch (err) { setError(errorText(err)); }
    finally { setLoading(false); }
  }, []);

  const updateSession = useCallback((id: string, update: Partial<SshSession>) => {
    setSessions(items => items.map(item => item.id === id ? { ...item, ...update } : item));
  }, []);

  useEffect(() => {
    void reload();
    let mounted = true;
    void (async () => {
      try {
        const saved = JSON.parse(sessionStorage.getItem(sessionStorageKey) ?? '{}') as { ids?: string[]; active?: string };
        const states = await Promise.allSettled((saved.ids ?? []).slice(0, 8).map(ssh.getSession));
        if (!mounted) return;
        const items = states.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
        setSessions(items);
        setActiveId(items.find(item => item.id === saved.active)?.id ?? items[0]?.id ?? '');
      } catch { /* Storage may be unavailable. The page still accepts fresh connections. */ }
      finally { if (mounted) setRestored(true); }
    })();
    return () => { mounted = false; };
  }, [reload]);

  useEffect(() => {
    if (!restored) return;
    const ids = sessions.filter(item => item.status !== 'closed' && item.status !== 'error').map(item => item.id);
    sessionStorage.setItem(sessionStorageKey, JSON.stringify({ ids, active: activeId }));
  }, [restored, sessions, activeId]);

  const pending = sessions.filter(item => item.status === 'connecting' || item.status === 'verify_host').map(item => item.id).join(',');
  useEffect(() => {
    if (!pending) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      await Promise.all(pending.split(',').map(async id => {
        try {
          const state = await ssh.getSession(id);
          if (!stopped) { updateSession(id, state); if (state.status === 'ready') void reload(); }
        } catch (err) {
          if (!stopped && (err as { status?: number }).status === 404) updateSession(id, { status: 'error', error: 'SSH 会话已过期' });
        }
      }));
      if (!stopped) timer = setTimeout(() => void refresh(), 600);
    }
    timer = setTimeout(() => void refresh(), 300);
    return () => { stopped = true; clearTimeout(timer); };
  }, [pending, reload, updateSession]);

  function openSession(session: SshSession) {
    setSessions(items => [...items.slice(-15), session]);
    setActiveId(session.id); setView('terminal'); setModal(undefined); setSessionError('');
  }

  async function closeSession(session: SshSession) {
    setSessionError('');
    try { await ssh.close(session.id); }
    catch (err) {
      if ((err as { status?: number }).status !== 404) { setSessionError(errorText(err)); return; }
    }
    const next = sessions.filter(item => item.id !== session.id);
    setSessions(items => items.filter(item => item.id !== session.id));
    if (activeId === session.id) setActiveId(next.at(-1)?.id ?? '');
  }

  async function confirmHost(session: SshSession) {
    if (!session.fingerprint) return;
    setSessionError(''); setVerifying(true);
    try { updateSession(session.id, await ssh.confirm(session.id, session.fingerprint)); }
    catch (err) { setSessionError(errorText(err)); }
    finally { setVerifying(false); }
  }

  return <div className="flex min-h-0 flex-col gap-5 p-4 lg:p-6">
    <PageHeading title="服务器交互" actions={<Button disabled={!restored} onClick={() => setModal({ type: 'profile' })}><Plus data-icon="inline-start" />添加服务器</Button>} />
    <div className="grid min-w-0 gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
      <aside aria-label="服务器列表" className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3">
        <h2 className="text-sm font-medium">服务器</h2>
        {error && <WorkspaceError error={error} onRetry={() => void reload()} />}
        {loading && !servers.length && <p role="status" className="text-sm text-muted-foreground">正在读取服务器…</p>}
        {!loading && !error && !servers.length && <WorkspaceEmpty title="暂无服务器" description="添加服务器后可打开 SSH 终端。" />}
        {servers.map(server => <div key={server.id} className="flex min-w-0 flex-col gap-2 rounded-md border p-3">
          <div className="flex min-w-0 items-center gap-2"><Server className="size-4 shrink-0 text-muted-foreground" /><span className="truncate font-medium" title={server.name}>{server.name}</span></div>
          <p className="break-all font-mono text-xs text-muted-foreground">{endpoint(server)}</p>
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={!restored} onClick={() => setModal({ type: 'connect', server })}>连接</Button>
            <Button size="icon-sm" variant="outline" aria-label={`编辑 ${server.name}`} onClick={() => setModal({ type: 'profile', server })}><Pencil /></Button>
            {server.has_credential && <Badge variant="secondary">已记住凭据</Badge>}
          </div>
        </div>)}
      </aside>
      <section aria-label="SSH 会话" className="flex min-h-80 min-w-0 flex-col gap-3 rounded-lg border bg-card p-3 sm:p-4">
        {sessions.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2">
          <Tabs value={activeId} onValueChange={id => { setActiveId(id); setSessionError(''); }} className="min-w-0">
            <TabsList aria-label="SSH 会话标签" className="h-auto max-w-full flex-wrap justify-start">
              {sessions.map(item => <TabsTrigger key={item.id} value={item.id} className="max-w-52"><span className="truncate">{item.name}</span><span className="text-xs text-muted-foreground">{statusText[item.status]}</span></TabsTrigger>)}
            </TabsList>
          </Tabs>
          {active && <Button size="sm" variant="outline" onClick={() => void closeSession(active)}>{active.status === 'closed' || active.status === 'error' ? '关闭标签' : '断开会话'}</Button>}
        </div>}
        {sessionError && <p role="alert" className="text-sm text-destructive">{sessionError}</p>}
        {!active && <WorkspaceEmpty title="暂无 SSH 会话" description="选择服务器并连接。每次连接会打开一个新标签。" />}
        {active?.status === 'verify_host' && <div className="flex flex-col items-start gap-3 rounded-md border p-4">
          <h2 className="font-medium">确认 SSH 主机指纹</h2>
          <p className="text-sm text-muted-foreground">请通过可信渠道核对 {servers.find(server => server.id === active.server_id)?.host ?? active.name} 的主机指纹。确认后才会向服务器提交登录凭据。</p>
          <code className="max-w-full break-all rounded bg-muted p-2 text-sm">{active.fingerprint}</code>
          <div className="flex flex-wrap gap-2"><Button disabled={verifying} onClick={() => void confirmHost(active)}>信任并连接</Button><Button variant="outline" onClick={() => void closeSession(active)}>取消连接</Button></div>
        </div>}
        {active?.status === 'connecting' && <p role="status" className="text-sm text-muted-foreground">正在建立 SSH 连接…</p>}
        {active && (active.status === 'closed' || active.status === 'error') && <p role={active.error ? 'alert' : 'status'} className="text-sm">{active.error ?? 'SSH 会话已断开'}</p>}
        {active?.warning && <p role="status" className="text-sm text-muted-foreground">{active.warning}</p>}
        {active?.status === 'ready' && <Tabs value={view} onValueChange={setView}>
          <TabsList><TabsTrigger value="terminal"><Terminal />终端</TabsTrigger><TabsTrigger value="files"><FolderOpen />文件管理</TabsTrigger></TabsList>
        </Tabs>}
        {sessions.filter(item => item.status === 'ready').map(item => <SshTerminal key={item.id} id={item.id} visible={item.id === activeId && view === 'terminal'} onState={updateSession} />)}
        {active?.status === 'ready' && view === 'files' && <SshFiles key={active.id} id={active.id} />}
      </section>
    </div>
    {modal && <ServerDialog key={`${modal.type}:${modal.server?.id ?? 'new'}`} modal={modal} onClose={() => setModal(undefined)}
      onChange={next => { setModal(next); }} onSaved={() => { setModal(undefined); void reload(); }} onConnect={openSession} />}
  </div>;
}

function ServerDialog({ modal, onClose, onChange, onSaved, onConnect }: {
  modal: Modal; onClose: () => void; onChange: (next: Modal) => void; onSaved: () => void; onConnect: (session: SshSession) => void;
}) {
  const server = modal.server;
  const [input, setInput] = useState<ServerInput>(server ? { name: server.name, host: server.host, port: server.port, username: server.username } : blankServer);
  const [authType, setAuthType] = useState(server?.has_credential ? 'saved' : 'password');
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = modal.type === 'connect' ? '连接 SSH' : modal.type === 'danger' ? actionTitle[modal.action] : server ? '编辑服务器' : '添加服务器';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try {
      if (modal.type === 'connect') {
        const next = await ssh.connect(modal.server.id, authType === 'saved' ? { use_saved: true } : {
          credential: authType === 'password' ? { type: 'password', password } : { type: 'private_key', private_key: privateKey, passphrase },
          remember,
        });
        onConnect(next);
      } else if (modal.type === 'danger') {
        if (modal.action === 'delete') await ssh.deleteServer(modal.server.id);
        else if (modal.action === 'clear') await ssh.clearCredential(modal.server.id);
        else await ssh.resetHost(modal.server.id);
        onSaved();
      } else { await ssh.saveServer(input, server?.id); onSaved(); }
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent>
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription className="break-all">{server ? endpoint(server) : '填写 Fate 后端可以直接访问的 SSH 地址。'}</DialogDescription></DialogHeader>
      <form className="flex flex-col gap-4" onSubmit={submit} autoComplete="off">
        {modal.type === 'profile' && <FieldGroup className="gap-3">
          <Field><FieldLabel htmlFor="ssh-name">服务器名称</FieldLabel><Input id="ssh-name" required maxLength={100} value={input.name} disabled={busy} onChange={event => setInput({ ...input, name: event.target.value })} /></Field>
          <Field>
            <FieldLabel htmlFor="ssh-host">主机名或 IP</FieldLabel>
            <Input id="ssh-host" required maxLength={253} value={input.host} disabled={busy} onChange={event => setInput({ ...input, host: event.target.value })} />
            <FieldDescription>地址从 Fate 后端访问。127.0.0.1 指向 Fate 后端所在机器。</FieldDescription>
          </Field>
          <Field><FieldLabel htmlFor="ssh-port">端口</FieldLabel><Input id="ssh-port" required type="number" min={1} max={65535} value={input.port || ''} disabled={busy} onChange={event => setInput({ ...input, port: Number(event.target.value) })} /></Field>
          <Field><FieldLabel htmlFor="ssh-user">用户名</FieldLabel><Input id="ssh-user" required maxLength={128} value={input.username} disabled={busy} onChange={event => setInput({ ...input, username: event.target.value })} /></Field>
          {server?.host_key && <Field><FieldLabel>已信任的主机指纹</FieldLabel><FieldDescription className="break-all font-mono">{server.host_key}</FieldDescription></Field>}
          {server && <div className="flex flex-wrap gap-2">{(['clear', 'reset', 'delete'] as const).map(action => <Button type="button" key={action} size="sm" variant="outline" disabled={busy || action === 'clear' && !server.has_credential || action === 'reset' && !server.host_key} onClick={() => onChange({ type: 'danger', action, server })}>{actionTitle[action]}</Button>)}</div>}
        </FieldGroup>}
        {modal.type === 'connect' && <FieldGroup className="gap-3">
          <Field><FieldLabel htmlFor="ssh-auth-type">认证方式</FieldLabel>
            <Select value={authType} onValueChange={setAuthType} disabled={busy}>
              <SelectTrigger id="ssh-auth-type"><SelectValue /></SelectTrigger>
              <SelectContent><SelectGroup>{server?.has_credential && <SelectItem value="saved">已保存的凭据</SelectItem>}
                <SelectItem value="password">密码</SelectItem><SelectItem value="private_key">私钥</SelectItem>
              </SelectGroup></SelectContent>
            </Select>
          </Field>
          {authType === 'password' && <Field><FieldLabel htmlFor="ssh-password">SSH 密码</FieldLabel><Input id="ssh-password" type="password" autoComplete="new-password" required maxLength={4096} disabled={busy} value={password} onChange={event => setPassword(event.target.value)} />
            {!server?.host_key && <FieldDescription>首次连接时，打开终端后还需要核对主机指纹。</FieldDescription>}
          </Field>}
          {authType === 'private_key' && <>
            <Field><FieldLabel htmlFor="ssh-key">私钥内容</FieldLabel><Textarea id="ssh-key" required rows={6} maxLength={65536} spellCheck={false} disabled={busy} value={privateKey} onChange={event => setPrivateKey(event.target.value)} /></Field>
            <Field><FieldLabel htmlFor="ssh-passphrase">私钥口令（如有）</FieldLabel><Input id="ssh-passphrase" type="password" autoComplete="new-password" maxLength={4096} disabled={busy} value={passphrase} onChange={event => setPassphrase(event.target.value)} /></Field>
          </>}
          {authType !== 'saved' && <Field orientation="horizontal"><Checkbox id="ssh-remember" checked={remember} onCheckedChange={value => setRemember(value === true)} disabled={busy} /><FieldLabel htmlFor="ssh-remember">记住凭据</FieldLabel></Field>}
        </FieldGroup>}
        {modal.type === 'danger' && <p className="text-sm text-muted-foreground">{modal.action === 'delete' ? '删除后将断开此服务器的全部会话。' : modal.action === 'reset' ? '将清除主机指纹和凭据，并断开全部会话。下次连接需重新核对指纹。' : '将删除已保存凭据并断开全部会话。'}</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button disabled={busy} type="submit" variant={modal.type === 'danger' ? 'destructive' : 'default'}>{busy ? '处理中…' : modal.type === 'connect' ? '打开终端' : modal.type === 'danger' ? actionTitle[modal.action] : '保存'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
