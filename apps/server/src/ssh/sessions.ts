import { createHash, randomUUID } from 'node:crypto';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import { WebSocket } from 'ws';
import { type Credential, type Profile, SshProfiles, sshError } from './profiles.js';

const RECONNECT_MS = 60_000;
const OUTPUT_LIMIT = 256 * 1024;
const MAX_SESSIONS = 8;
const CONNECT_MS = 15_000;
const PASSWORD_PROMPT = /^(?:(?:[^\s:]+['’]s )?password(?: for [^:\r\n]+)?|密码|口令)\s*[:：]?\s*$/iu;

function transportError(error: NodeJS.ErrnoException & { level?: string }, authenticated: boolean) {
  switch (error.code) {
    case 'ECONNREFUSED': return '目标拒绝 SSH 连接。请检查地址、SSH 端口及服务是否监听';
    case 'ENOTFOUND':
    case 'EAI_AGAIN': return 'Fate 后端无法解析 SSH 主机名';
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH': return 'Fate 后端无法到达目标 SSH 端口';
    case 'ECONNRESET': return '目标或中间网络重置了 SSH 连接';
  }
  if (error.level === 'protocol' && !authenticated) return 'SSH 在认证前中断。请检查服务器 SSH 服务、访问限制及连接日志';
  if (error.level === 'handshake') return 'SSH 握手失败。请检查端口是否提供 SSH，以及服务器是否支持常用的 SSH 算法';
  return 'SSH 连接中断。请检查服务器的 SSH 服务和网络';
}

type Status = 'connecting' | 'verify_host' | 'ready' | 'closed' | 'error';
export type SshOwner = { login: string; tab: string; expiresAt: number };
export type Ticket = { scope: 'terminal' | 'download'; session: string; path?: string; expiresAt: number };

export class SshSession {
  readonly id = randomUUID();
  readonly client = new Client();
  readonly signal = new AbortController();
  status: Status = 'connecting';
  fingerprint?: string;
  error?: string;
  warning?: string;
  private verify?: (accepted: boolean) => void;
  private verifying = false;
  private terminal?: ClientChannel;
  private sftpPromise?: Promise<SFTPWrapper>;
  private socket?: WebSocket;
  private timer?: NodeJS.Timeout;
  private ping?: NodeJS.Timeout;
  private expiration?: NodeJS.Timeout;
  private output: Buffer[] = [];
  private outputSize = 0;
  private portAlive = true;
  private busy = false;
  private authenticationError?: string;
  private authenticated = false;

  constructor(readonly profile: Profile, readonly owner: SshOwner, private readonly profiles: SshProfiles,
    private readonly release: (session: SshSession) => void) {}

  dto() {
    return { id: this.id, server_id: this.profile.id, name: this.profile.name, status: this.status,
      fingerprint: this.fingerprint, error: this.error, warning: this.warning };
  }

  private setDeadline(ms: number, action: () => void) {
    clearTimeout(this.timer);
    this.timer = setTimeout(action, ms).unref();
  }

  private authentication(credential: Credential): ConnectConfig {
    let attempted = false;
    let sentPassword = false;
    const authHandler: ConnectConfig['authHandler'] = (methods, partial) => {
      if (!methods) return 'none';
      if (partial) {
        this.authenticationError = '服务器要求额外的认证步骤，当前连接无法完成该组合认证';
        return false;
      }
      if (attempted) return false;
      attempted = true;
      if (credential.type === 'private_key') {
        if (methods.includes('publickey')) return 'publickey';
        this.authenticationError = '服务器未提供公钥认证，请检查 SSH 认证配置';
        return false;
      }
      if (methods.includes('password')) return 'password';
      if (methods.includes('keyboard-interactive')) return 'keyboard-interactive';
      this.authenticationError = '服务器未提供密码认证，请检查 SSH 认证配置或使用获准的私钥';
      return false;
    };
    if (credential.type === 'private_key') {
      return { privateKey: credential.private_key, passphrase: credential.passphrase, authHandler };
    }
    this.client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
      if (this.signal.signal.aborted) return;
      if (prompts.length === 0) { finish([]); return; }
      const prompt = prompts[0];
      if (prompts.length === 1 && !sentPassword && prompt?.echo === false && PASSWORD_PROMPT.test(prompt.prompt.trim())) {
        sentPassword = true;
        finish([credential.password]);
        return;
      }
      this.end(sentPassword
        ? '服务器要求再次输入密码或完成额外验证，请检查服务器认证策略'
        : '服务器要求交互式验证，未提供单独的隐藏密码输入');
    });
    this.client.on('change password', () => this.end('服务器要求先修改 SSH 密码，请通过服务器管理渠道完成后重试'));
    return { password: credential.password, tryKeyboard: true, authHandler };
  }

  start(credential: Credential, remember: boolean) {
    this.setDeadline(CONNECT_MS, () => this.end('连接 SSH 服务器超时'));
    this.expiration = setTimeout(() => this.end('登录已过期，请重新登录'), Math.max(0, this.owner.expiresAt - Date.now())).unref();
    this.client.on('error', (error: NodeJS.ErrnoException & {level?: string}) => {
      this.end(error.level === 'client-authentication'
        ? this.authenticationError ?? '服务器拒绝 SSH 认证，请检查用户名、凭据及账号登录策略'
        : transportError(error, this.authenticated));
    });
    this.client.once('close', () => this.end(this.status === 'ready' ? undefined : 'SSH 服务器关闭了连接'));
    this.client.once('ready', () => {
      this.authenticated = true;
      void this.openShell(credential, remember).catch(() => this.end('无法打开 SSH 终端，或连接配置已变化'));
    });
    try {
      this.client.connect({
        host: this.profile.host, port: this.profile.port, username: this.profile.username,
        ...this.authentication(credential),
        readyTimeout: 100_000, keepaliveInterval: 15_000, keepaliveCountMax: 2,
        hostVerifier: (key: Buffer, accept: (valid: boolean) => void) => {
          void this.verifyKey(key, accept).catch(() => {
            this.end('无法验证 SSH 主机指纹');
            accept(false);
          });
          return undefined;
        },
      });
    } catch {
      this.end('SSH 凭据格式无效，或私钥口令不正确');
    }
  }

  private async verifyKey(key: Buffer, accept: (valid: boolean) => void) {
    const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
    const profile = await this.profiles.checkRevision(this.profile);
    if (this.signal.signal.aborted) return accept(false);
    if (profile.host_key) {
      if (profile.host_key !== fingerprint) {
        this.end('SSH 主机指纹已变化。请核对服务器身份后重置指纹');
        return accept(false);
      }
      this.setDeadline(CONNECT_MS, () => this.end('SSH 认证超时'));
      accept(true);
      return;
    }
    this.fingerprint = fingerprint;
    this.status = 'verify_host';
    this.verify = accept;
    this.setDeadline(RECONNECT_MS, () => this.end('等待确认主机指纹超时'));
  }

  async confirm(fingerprint: string) {
    if (this.status !== 'verify_host' || !this.verify || this.verifying || fingerprint !== this.fingerprint) {
      throw sshError(409, '当前连接没有可确认的主机指纹');
    }
    this.verifying = true;
    try {
      await this.profiles.trust(this.profile, fingerprint);
      if (!this.verify) throw sshError(409, '连接已关闭');
      const accept = this.verify;
      this.verify = undefined;
      this.status = 'connecting';
      this.setDeadline(CONNECT_MS, () => this.end('SSH 认证超时'));
      accept(true);
    } finally { this.verifying = false; }
  }

  private async openShell(credential: Credential, remember: boolean) {
    this.setDeadline(CONNECT_MS, () => this.end('SSH 认证已通过，但等待交互终端超时'));
    await this.profiles.checkRevision(this.profile);
    if (this.signal.signal.aborted) return;
    if (remember) {
      try { await this.profiles.remember(this.profile, credential); }
      catch { this.warning = 'SSH 认证成功，但凭据未能保存'; }
    }
    await this.profiles.checkRevision(this.profile);
    if (this.signal.signal.aborted) return;
    this.client.shell({ term: 'xterm-256color', cols: 100, rows: 28 }, (error, channel) => {
      if (error) return this.end('服务器未能分配交互终端');
      if (this.signal.signal.aborted) { channel.close(); return; }
      this.terminal = channel;
      this.status = 'ready';
      this.awaitReconnect();
      channel.on('data', (data: Buffer) => this.writeOutput(data));
      channel.stderr.on('data', (data: Buffer) => this.writeOutput(data));
      channel.once('close', () => this.end());
      channel.once('error', () => this.end('远端终端异常关闭'));
    });
  }

  private writeOutput(data: Buffer) {
    const chunk = data.length > OUTPUT_LIMIT ? data.subarray(-OUTPUT_LIMIT) : data;
    this.output.push(chunk);
    this.outputSize += chunk.length;
    while (this.outputSize > OUTPUT_LIMIT) this.outputSize -= this.output.shift()!.length;
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 2 * OUTPUT_LIMIT) socket.terminate();
    else socket.send(data, { binary: true });
  }

  private awaitReconnect() {
    this.setDeadline(RECONNECT_MS, () => this.end());
  }

  attach(socket: WebSocket) {
    if (this.status !== 'ready' || !this.terminal || this.socket?.readyState === WebSocket.OPEN) {
      socket.close(1008, 'Session unavailable');
      return;
    }
    const channel = this.terminal;
    this.socket = socket;
    this.portAlive = true;
    clearTimeout(this.timer);
    socket.on('error', () => socket.terminate());
    socket.on('pong', () => { this.portAlive = true; });
    this.ping = setInterval(() => {
      if (!this.portAlive) socket.terminate();
      else { this.portAlive = false; if (socket.readyState === WebSocket.OPEN) socket.ping(); }
    }, 8000).unref();
    socket.on('close', () => {
      if (this.socket !== socket) return;
      clearInterval(this.ping);
      this.socket = undefined;
      if (this.status === 'ready') this.awaitReconnect();
    });
    socket.on('message', (data, binary) => {
      if (this.socket !== socket || this.status !== 'ready') return;
      if (binary || !Buffer.isBuffer(data)) { socket.close(1003, 'Expected JSON'); return; }
      try {
        const input = JSON.parse(data.toString('utf8'));
        if (input.type === 'input' && typeof input.data === 'string' && input.data.length <= 32768) {
          if (channel.writableLength > OUTPUT_LIMIT) socket.close(1013, 'Terminal busy');
          else channel.write(input.data);
        } else if (input.type === 'resize' && Number.isInteger(input.rows) && Number.isInteger(input.cols) &&
          input.rows >= 2 && input.rows <= 300 && input.cols >= 2 && input.cols <= 500) {
          channel.setWindow(input.rows, input.cols, 0, 0);
        }
      } catch { socket.close(1003, 'Invalid terminal message'); }
    });
    socket.send(JSON.stringify({ type: 'attached' }));
    for (const chunk of this.output) socket.send(chunk, { binary: true });
  }

  async files<T>(operation: (sftp: SFTPWrapper, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.status !== 'ready') throw sshError(409, 'SSH 会话未连接');
    if (this.busy) throw sshError(409, '另一个文件操作正在进行');
    this.busy = true;
    try {
      const sftp = await (this.sftpPromise ??= new Promise<SFTPWrapper>((resolve, reject) => {
        this.client.sftp((error, channel) => {
          if (error) reject(sshError(502, '服务器未能打开 SFTP'));
          else {
            channel.on('error', () => { this.sftpPromise = undefined; });
            channel.once('close', () => { this.sftpPromise = undefined; });
            resolve(channel);
          }
        });
      }).catch(error => { this.sftpPromise = undefined; throw error; }));
      return await operation(sftp, this.signal.signal);
    } finally { this.busy = false; }
  }

  end(error?: string) {
    if (this.signal.signal.aborted) return;
    this.signal.abort();
    this.status = error ? 'error' : 'closed';
    this.error = error;
    clearTimeout(this.timer);
    clearTimeout(this.expiration);
    clearInterval(this.ping);
    const verify = this.verify;
    this.verify = undefined;
    verify?.(false);
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'closed', error }));
      this.socket.close(1000);
    }
    this.client.destroy();
    this.output = [];
    this.outputSize = 0;
    this.release(this);
  }
}

export class SshSessions {
  private readonly sessions = new Map<string, SshSession>();
  private readonly tickets = new Map<string, Ticket>();
  constructor(private readonly profiles: SshProfiles) {}

  create(profile: Profile, owner: SshOwner, credential: Credential, remember: boolean) {
    if ([...this.sessions.values()].filter(session => !session.signal.signal.aborted).length >= MAX_SESSIONS) {
      throw sshError(429, '最多同时打开 8 个 SSH 会话');
    }
    const session = new SshSession(profile, owner, this.profiles, closed => {
      // A short-lived status entry gives the UI an explanation after a failed handshake.
      setTimeout(() => this.sessions.delete(closed.id), RECONNECT_MS).unref();
    });
    if (this.sessions.size >= 64) {
      const oldestClosed = [...this.sessions.values()].find(item => item.signal.signal.aborted);
      if (oldestClosed) this.sessions.delete(oldestClosed.id);
    }
    this.sessions.set(session.id, session);
    session.start(credential, remember);
    return session;
  }

  get(id: string, login: string, tab?: string) {
    const session = this.sessions.get(id);
    if (!session || session.owner.login !== login || (tab !== undefined && session.owner.tab !== tab)) {
      throw sshError(404, 'SSH 会话不存在或已过期');
    }
    return session;
  }

  ticket(scope: Ticket['scope'], session: SshSession, file?: string) {
    for (const [key, ticket] of this.tickets) if (ticket.expiresAt <= Date.now()) this.tickets.delete(key);
    if (this.tickets.size >= 128) throw sshError(429, '连接请求过多，请稍后重试');
    const key = randomUUID();
    this.tickets.set(key, { scope, session: session.id, path: file, expiresAt: Date.now() + 20_000 });
    return key;
  }

  redeem(key: string, scope: Ticket['scope'], id: string, login?: string) {
    const ticket = this.tickets.get(key);
    const session = this.sessions.get(id);
    if (!ticket || ticket.scope !== scope || ticket.session !== id || ticket.expiresAt <= Date.now() ||
        (scope === 'download' && login === undefined) ||
        !session || (login !== undefined && session.owner.login !== login) || session.status !== 'ready') {
      throw sshError(403, '会话访问凭证无效或已过期');
    }
    this.tickets.delete(key);
    return { session, path: ticket.path };
  }

  closeProfile(id: string, revision?: string) {
    for (const session of this.sessions.values()) {
      if (session.profile.id === id && session.profile.revision !== revision) session.end();
    }
  }

  close() {
    for (const session of this.sessions.values()) session.end();
    this.sessions.clear();
    this.tickets.clear();
  }
}
