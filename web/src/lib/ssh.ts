import { http } from './api';
import { auth } from './auth';
import { entryAwareFetch } from './http-auth';

export type ServerInput = { name: string; host: string; port: number; username: string };
export type SshServer = ServerInput & { id: string; host_key: string | null; auth_type: 'password' | 'private_key' | null; has_credential: boolean };
export type SshSession = { id: string; server_id: string; name: string; status: 'connecting' | 'verify_host' | 'ready' | 'closed' | 'error'; fingerprint?: string; error?: string; warning?: string };
export type SshCredential = { type: 'password'; password: string } | { type: 'private_key'; private_key: string; passphrase?: string };
export type RemoteEntry = { name: string; path: string | null; kind: 'directory' | 'file' | 'link' | 'special'; size: number; modified_at: number };
export type RemoteDirectory = { path: string; parent: string | null; limited: boolean; entries: RemoteEntry[] };
export type RemoteText = { text: string; version: string };

const tabKey = 'fate-ssh-tab';
export const sessionStorageKey = 'fate-ssh-sessions';
function tabId() {
  const existing = sessionStorage.getItem(tabKey);
  if (existing) return existing;
  const id = crypto.randomUUID();
  sessionStorage.setItem(tabKey, id);
  return id;
}
function request<T>(path: string, method = 'GET', body?: unknown) {
  return http<T>(`/ssh${path}`, { method, headers: { 'X-SSH-Tab': tabId() }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
}
const session = (id: string) => `/sessions/${encodeURIComponent(id)}`;
const server = (id: string) => `/servers/${encodeURIComponent(id)}`;
const pathQuery = (path: string) => '?' + new URLSearchParams({ path });
const files = (id: string) => `${session(id)}/files`;

export const ssh = {
  servers: () => request<SshServer[]>('/servers'),
  saveServer: (input: ServerInput, id?: string) => id ? request<SshServer>(server(id), 'PUT', input) : request<SshServer>('/servers', 'POST', input),
  deleteServer: (id: string) => request<void>(server(id), 'DELETE'),
  clearCredential: (id: string) => request<SshServer>(`${server(id)}/credential`, 'DELETE'),
  resetHost: (id: string) => request<SshServer>(`${server(id)}/host-key`, 'DELETE'),
  connect: (id: string, input: { use_saved: true } | { credential: SshCredential; remember: boolean }) => request<SshSession>(`${server(id)}/sessions`, 'POST', input),
  getSession: (id: string) => request<SshSession>(session(id)),
  confirm: (id: string, fingerprint: string) => request<SshSession>(`${session(id)}/trust`, 'POST', { fingerprint }),
  close: (id: string) => request<void>(session(id), 'DELETE'),
  async terminal(id: string) {
    const { ticket } = await request<{ ticket: string }>(`${session(id)}/terminal-ticket`, 'POST');
    const url = new URL(`/api/ssh${session(id)}/terminal`, location.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return new WebSocket(url, ['fate-ssh', `ticket.${ticket}`]);
  },
  list: (id: string, path?: string) => request<RemoteDirectory>(`${files(id)}${path ? pathQuery(path) : ''}`),
  mkdir: (id: string, path: string, name: string) => request<void>(`${files(id)}/directory`, 'POST', { path, name }),
  move: (id: string, from: string, to: string) => request<void>(files(id), 'PATCH', { from, to }),
  remove: (id: string, path: string) => request<void>(`${files(id)}${pathQuery(path)}`, 'DELETE'),
  readText: (id: string, path: string) => request<RemoteText>(`${files(id)}/text${pathQuery(path)}`),
  saveText: (id: string, path: string, text: string, version: string) => request<void>(`${files(id)}/text`, 'PUT', { path, text, version }),
  download: (id: string, path: string) => request<{ url: string }>(`${files(id)}/download-ticket`, 'POST', { path }),
  async upload(id: string, path: string, file: File, signal: AbortSignal) {
    const data = new FormData();
    data.append('file', file);
    const token = auth.getToken();
    const response = await entryAwareFetch(`/api/ssh${files(id)}/upload${pathQuery(path)}`, {
      method: 'POST', body: data, signal, headers: { 'X-SSH-Tab': tabId(), ...(token ? { 'X-Series-Token': token } : {}) },
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(detail?.error ?? `上传失败（${response.status}）`);
    }
  },
};
