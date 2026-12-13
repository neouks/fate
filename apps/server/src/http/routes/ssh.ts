import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { extractToken } from '../auth.js';
import { SshProfiles, readCredential, readProfileInput, sshError } from '../../ssh/profiles.js';
import { SshSessions, type SshOwner } from '../../ssh/sessions.js';
import { deleteFile, listFiles, makeDirectory, moveFile, readFileStream, readText, remotePath,
  saveText, sftpError, TEXT_LIMIT, uploadFile, UPLOAD_LIMIT } from '../../ssh/files.js';

const prefix = '/api/ssh';
const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
const bodyOf = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
const queryOf = (req: FastifyRequest) => (req.query ?? {}) as Record<string, unknown>;
const loginFor = (req: FastifyRequest) => createHash('sha256').update(extractToken(req)).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const validOriginProtocols = new Set(['http:', 'https:']);

export function isSshTerminalUpgrade(url: string, upgrade: string | undefined) {
  const match = /^\/api\/ssh\/sessions\/([^/]+)\/terminal$/.exec(url.split('?')[0] ?? '');
  return upgrade?.toLowerCase() === 'websocket' && !!match && uuid.test(match[1]!);
}

function browserOrigin(req: FastifyRequest) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const url = new URL(origin);
    if (!validOriginProtocols.has(url.protocol) || url.origin !== origin) return false;
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return false;
    const configured = (process.env.FATE_SSH_BROWSER_ORIGIN ?? process.env.SERIES_SSH_BROWSER_ORIGIN);
    if (configured) return url.origin === new URL(configured).origin;
    const host = req.headers.host;
    return !!host && url.host === new URL(`${url.protocol}//${host}`).host;
  } catch { return false; }
}

function ownerFor(req: FastifyRequest): SshOwner {
  const tab = req.headers['x-ssh-tab'];
  if (typeof tab !== 'string' || !uuid.test(tab)) throw sshError(400, '缺少有效的浏览器会话标识');
  // The root JWT hook already verified the signature and expiry.
  const jwt = extractToken(req);
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp: number };
  return { tab, login: loginFor(req), expiresAt: claims.exp * 1000 };
}

export async function registerSshRoutes(app: FastifyInstance) {
  const profiles = new SshProfiles(app.db, app.dataDir);
  const manager = new SshSessions(profiles);
  // Close SSH and upgraded sockets before Fastify waits for active HTTP streams.
  app.addHook('preClose', async () => manager.close());
  await app.register(websocket, { options: {
    maxPayload: 128 * 1024,
    perMessageDeflate: false,
    handleProtocols: protocols => protocols.has('fate-ssh') ? 'fate-ssh' : false,
  } });
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith(prefix + '/')) return;
    reply.header('Cache-Control', 'no-store');
    reply.header('Referrer-Policy', 'no-referrer');
    if ((req.ws || req.headers.origin) && !browserOrigin(req)) throw sshError(403, '浏览器来源未获授权，远程访问需要 HTTPS');
  });

  const getSession = (req: FastifyRequest) => {
    const { login, tab } = ownerFor(req);
    return manager.get(idOf(req), login, tab);
  };
  const session = `${prefix}/sessions/:id`;
  const files = `${session}/files`;
  const run = async <T>(operation: () => Promise<T>) => {
    try { return await operation(); } catch (error) { throw sftpError(error); }
  };

  app.get(`${prefix}/servers`, () => profiles.list());
  app.post(`${prefix}/servers`, { bodyLimit: 16 * 1024 }, async (req, reply) => {
    return reply.code(201).send(await profiles.create(readProfileInput(req.body)));
  });
  app.put(`${prefix}/servers/:id`, { bodyLimit: 16 * 1024 }, async req => {
    const { profile, loginChanged } = await profiles.update(idOf(req), readProfileInput(req.body));
    if (loginChanged) manager.closeProfile(profile.id);
    return profile;
  });
  app.delete(`${prefix}/servers/:id`, async (req, reply) => {
    await profiles.delete(idOf(req));
    manager.closeProfile(idOf(req));
    return reply.code(204).send();
  });
  app.delete(`${prefix}/servers/:id/credential`, async req => {
    const profile = await profiles.reset(idOf(req), false);
    manager.closeProfile(profile.id);
    return profile;
  });
  app.delete(`${prefix}/servers/:id/host-key`, async req => {
    const profile = await profiles.reset(idOf(req), true);
    manager.closeProfile(profile.id);
    return profile;
  });

  app.post(`${prefix}/servers/:id/sessions`, { bodyLimit: 192 * 1024 }, async (req, reply) => {
    const profile = await profiles.get(idOf(req));
    const owner = ownerFor(req);
    const body = bodyOf(req);
    const saved = body.use_saved === true;
    const credential = saved ? await profiles.recall(profile) : readCredential(body.credential);
    const opened = manager.create(profile, owner, credential, !saved && body.remember === true);
    return reply.code(201).send(opened.dto());
  });
  app.get(session, req => getSession(req).dto());
  app.post(`${session}/trust`, { bodyLimit: 4096 }, async req => {
    const opened = getSession(req);
    await opened.confirm(String(bodyOf(req).fingerprint ?? ''));
    return opened.dto();
  });
  app.delete(session, async (req, reply) => {
    getSession(req).end();
    return reply.code(204).send();
  });
  app.post(`${session}/terminal-ticket`, req => {
    const opened = getSession(req);
    if (opened.status !== 'ready') throw sshError(409, 'SSH 会话未连接');
    return { ticket: manager.ticket('terminal', opened) };
  });
  app.get(`${session}/terminal`, {
    websocket: true,
    preValidation: async req => {
      if (!browserOrigin(req)) throw sshError(403, '浏览器来源未获授权');
    },
  }, (socket, req) => {
    socket.on('error', () => socket.terminate());
    try {
      const protocol = (req.headers['sec-websocket-protocol'] ?? '').split(',').map(value => value.trim());
      const key = protocol.find(value => value.startsWith('ticket.'))?.slice(7) ?? '';
      if (!protocol.includes('fate-ssh')) throw sshError(403, '会话访问凭证无效');
      manager.redeem(key, 'terminal', idOf(req)).session.attach(socket);
    } catch { socket.close(1008, 'Session unavailable'); }
  });

  app.get(files, req => run(() => getSession(req).files(sftp => {
    const input = queryOf(req).path;
    return listFiles(sftp, input === undefined ? undefined : remotePath(input));
  })));
  app.post(`${files}/directory`, { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const body = bodyOf(req);
    await run(() => getSession(req).files(sftp => makeDirectory(sftp, remotePath(body.path), body.name)));
    return reply.code(204).send();
  });
  app.patch(files, { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const body = bodyOf(req);
    await run(() => getSession(req).files(sftp => moveFile(sftp, remotePath(body.from), remotePath(body.to))));
    return reply.code(204).send();
  });
  app.delete(files, async (req, reply) => {
    await run(() => getSession(req).files(sftp => deleteFile(sftp, remotePath(queryOf(req).path))));
    return reply.code(204).send();
  });
  app.get(`${files}/text`, req => run(() => getSession(req).files((sftp, signal) => readText(sftp, remotePath(queryOf(req).path), signal))));
  app.put(`${files}/text`, { bodyLimit: 6 * TEXT_LIMIT + 16 * 1024 }, async (req, reply) => {
    const body = bodyOf(req);
    await run(() => getSession(req).files((sftp, signal) => saveText(sftp, remotePath(body.path), body.text, body.version, signal)));
    return reply.code(204).send();
  });
  app.post(`${files}/upload`, async (req, reply) => {
    const opened = getSession(req);
    const path = remotePath(queryOf(req).path);
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try {
      await run(() => opened.files(async (sftp, signal) => {
        const part = await req.file({ limits: { fileSize: UPLOAD_LIMIT + 1, files: 1, parts: 1 }, throwFileSizeLimit: false });
        if (!part) throw sshError(400, '请选择要上传的文件');
        try { await uploadFile(sftp, path, part.filename, part.file, AbortSignal.any([signal, controller.signal])); }
        finally { if (!part.file.destroyed && !part.file.readableEnded) part.file.resume(); }
      }));
      return reply.code(204).send();
    } finally { reply.raw.off('close', abort); }
  });
  app.post(`${files}/download-ticket`, { bodyLimit: 16 * 1024 }, req => {
    const opened = getSession(req);
    if (opened.status !== 'ready') throw sshError(409, 'SSH 会话未连接');
    const ticket = manager.ticket('download', opened, remotePath(bodyOf(req).path));
    return { url: `${prefix}/sessions/${opened.id}/files/download?ticket=${encodeURIComponent(ticket)}` };
  });
  app.get(`${files}/download`, async (req, reply) => {
    const { session: opened, path } = manager.redeem(String(queryOf(req).ticket ?? ''), 'download', idOf(req), loginFor(req));
    await run(() => opened.files(async (sftp, signal) => {
      const stream = await readFileStream(sftp, path!);
      signal.throwIfAborted();
      const filename = encodeURIComponent(posix.basename(path!)).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
      reply.header('Content-Type', 'application/octet-stream');
      reply.header('Content-Disposition', `attachment; filename="download"; filename*=UTF-8''${filename}`);
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.hijack();
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) reply.raw.setHeader(name, value);
      }
      reply.raw.writeHead(200);
      try { await pipeline(stream, reply.raw, { signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) }); }
      catch { if (!reply.raw.destroyed) reply.raw.destroy(); }
    }));
  });
}
