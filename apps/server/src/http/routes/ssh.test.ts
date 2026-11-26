import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { request as sendHttp } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { WebSocket } from 'ws';
import { openDatabase } from '../../db/index.js';
import { requireJWT, signJWT } from '../auth.js';
import { registerSshRoutes } from './ssh.js';

const dsn = process.env.TEST_SSH_DSN;
const port = Number(process.env.TEST_SSH_PORT);
const keyFile = process.env.TEST_SSH_KEY_FILE;

test('opens local OpenSSH sessions, resumes the PTY and manages remote files', {
  skip: !dsn || !port || !keyFile ? 'requires isolated PostgreSQL and local OpenSSH fixture' : false,
  timeout: 120_000,
}, async t => {
  assert.match(new URL(dsn!).pathname, /^\/test_ssh_[a-z0-9]+$/);
  process.env.SERIES_PG_DSN = dsn;
  const db = await openDatabase();
  const dir = await mkdtemp(join(tmpdir(), 'fate-ssh-test-'));
  const app = Fastify();
  const sockets = new Set<WebSocket>();
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await app.close(); await db.close(); await rm(dir, { recursive: true, force: true });
  });
  app.decorate('db', db);
  app.decorate('dataDir', dir);
  app.addHook('preHandler', requireJWT('synthetic-jwt'));
  void app.register(multipart);
  void app.register(registerSshRoutes);
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const jwt = signJWT('synthetic-jwt');
  const cookie = { Cookie: `series_token=${jwt}` };
  const headers = { Authorization: `Bearer ${jwt}`, 'X-SSH-Tab': randomUUID() };
  async function request(method: string, path: string, expected: number, body?: object | FormData, extra?: Record<string, string>) {
    const response = await fetch(base + '/api/ssh' + path, {
      method, headers: { ...headers, ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...extra },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
    const value = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(value)}`);
    return value;
  }
  async function until<T>(read: () => T | null | Promise<T | null>, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await read();
      if (result !== null) return result;
      await delay(80);
    }
    assert.fail('timed out waiting for fixture');
  }
  const profile = await request('POST', '/servers', 201, { name: 'Fixture', host: '127.0.0.1', port, username: 'fixture' });
  assert.equal((await fetch(base + '/api/ssh/servers')).status, 401);
  await request('GET', '/servers', 403, undefined, { Origin: 'https://untrusted.invalid' });
  const server = `/servers/${profile.id}`;
  const credential = { type: 'password', password: 'local-fixture-password' };
  const keyCredential = { type: 'private_key', private_key: await readFile(keyFile!, 'utf8'), passphrase: 'fixture-key-passphrase' };
  const open = (body: object) => request('POST', `${server}/sessions`, 201, body);
  const session = (id: string) => `/sessions/${id}`;
  const info = (id: string, expected: string, timeoutMs?: number) => until(async () => {
    const state = await request('GET', session(id), 200);
    if (state.status === 'error' && expected !== 'error') assert.fail(state.error);
    return state.status === expected ? state : null;
  }, timeoutMs);
  const socketFor = async (id: string, origin: string) => {
    const { ticket } = await request('POST', `${session(id)}/terminal-ticket`, 200);
    const socket = new WebSocket(base.replace('http:', 'ws:') + `/api/ssh${session(id)}/terminal`,
      ['fate-ssh', `ticket.${ticket}`], { headers: { ...cookie, Origin: origin } });
    sockets.add(socket);
    let output = '';
    socket.on('message', (data, binary) => { if (binary) output += data.toString(); });
    return { socket, output: () => output, input: (data: string) => socket.send(JSON.stringify({ type: 'input', data })) };
  };

  const opened = await open({ credential, remember: true });
  const waiting = await info(opened.id, 'verify_host');
  assert.match(waiting.fingerprint, /^SHA256:/);
  assert.equal((await request('GET', '/servers', 200))[0].has_credential, false);
  await request('GET', session(opened.id), 404, undefined, { 'X-SSH-Tab': randomUUID() });
  await request('POST', `${session(opened.id)}/trust`, 409, { fingerprint: 'wrong' });
  await request('POST', `${session(opened.id)}/trust`, 200, { fingerprint: waiting.fingerprint });
  await info(opened.id, 'ready');
  const saved = (await request('GET', '/servers', 200))[0];
  assert.equal(saved.auth_type, 'password');
  assert.equal(saved.has_credential, true);
  assert.doesNotMatch(JSON.stringify(saved), /local-fixture-password|"credential"/);
  assert.equal((await stat(join(dir, 'ssh-credentials.key'))).mode & 0o777, 0o600);
  const encrypted = (await db.query('SELECT credential FROM ssh_servers WHERE id=$1', [profile.id])).rows[0]!.credential;
  assert.equal(typeof encrypted, 'string');
  assert.ok(!String(encrypted).includes(credential.password));

  const foreign = await socketFor(opened.id, 'https://untrusted.invalid');
  const rejected = await new Promise<number>((resolve, reject) => {
    foreign.socket.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode!); });
    foreign.socket.once('error', reject);
    foreign.socket.once('open', () => reject(new Error('cross-site socket opened')));
  });
  assert.equal(rejected, 403);
  foreign.socket.on('error', () => {});
  foreign.socket.terminate();
  const first = await socketFor(opened.id, base);
  await once(first.socket, 'open');
  const marker = 'LOCAL_FIXTURE_' + Date.now();
  first.socket.send(JSON.stringify({ type: 'resize', rows: 42, cols: 111 }));
  first.input(`printf '${marker}=%s\\n' "$(stty size)"\n`);
  await until(() => first.output().includes(`${marker}=42 111`) || null);
  first.socket.close();
  await once(first.socket, 'close');
  const resumed = await socketFor(opened.id, base);
  await once(resumed.socket, 'open');
  await until(() => resumed.output().includes(`${marker}=42 111`) || null);
  resumed.input("printf '%s%s\\n' 'session-' 'resumed'\n");
  await until(() => resumed.output().includes('session-resumed') || null);

  const files = `${session(opened.id)}/files`;
  const home = await request('GET', files, 200);
  assert.equal(home.path, '/home/fixture');
  const name = 'fate-check-' + randomUUID();
  const folder = `${home.path}/${name}`;
  await request('POST', `${files}/directory`, 204, { path: home.path, name });
  const sample = `${folder}/文本.txt`;
  const form = new FormData(); form.append('file', new Blob(['original\n']), '文本.txt');
  const path = (file: string) => '?' + new URLSearchParams({ path: file });
  const stoppedName = 'interrupted.txt';
  const boundary = randomUUID();
  const interrupted = sendHttp(base + '/api/ssh' + files + '/upload' + path(folder), {
    method: 'POST',
    headers: { ...headers, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
  });
  interrupted.on('error', () => {});
  interrupted.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${stoppedName}"\r\n\r\n`);
  interrupted.write(Buffer.alloc(64 * 1024, 97));
  await delay(150);
  interrupted.destroy();
  await until(async () => {
    const response = await fetch(base + '/api/ssh' + files + path(folder), { headers });
    if (response.status === 409) return null;
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).entries, []);
    return true;
  });
  await request('POST', `${files}/upload${path(folder)}`, 204, form);
  await request('POST', `${files}/upload${path(folder)}`, 409, form);
  assert.equal((await request('GET', `${files}${path(folder)}`, 200)).entries[0].name, '文本.txt');
  const content = await request('GET', `${files}/text${path(sample)}`, 200);
  assert.equal(content.text, 'original\n');
  await request('PUT', `${files}/text`, 204, { path: sample, text: 'edited\n', version: content.version });
  await request('PUT', `${files}/text`, 409, { path: sample, text: 'stale\n', version: content.version });
  const download = await request('POST', `${files}/download-ticket`, 200, { path: sample });
  const downloaded = await fetch(base + download.url, { headers: cookie });
  assert.equal(downloaded.status, 200);
  assert.equal(await downloaded.text(), 'edited\n');
  assert.match(downloaded.headers.get('content-disposition')!, /attachment/);
  assert.equal((await fetch(base + download.url, { headers: cookie })).status, 403);
  await request('DELETE', `${files}${path(folder)}`, 409);
  const moved = `${home.path}/${name}.txt`;
  await request('PATCH', files, 204, { from: sample, to: moved });
  await request('POST', `${files}/directory`, 403, { path: '/root', name });
  await request('DELETE', `${files}${path(moved)}`, 204);
  await request('DELETE', `${files}${path(folder)}`, 204);

  const recalled = await open({ use_saved: true });
  await info(recalled.id, 'ready');
  const key = await open({ credential: keyCredential, remember: true });
  await info(key.id, 'ready');
  assert.equal((await request('GET', '/servers', 200))[0].auth_type, 'private_key');
  const recalledKey = await open({ use_saved: true });
  await info(recalledKey.id, 'ready');
  for (const id of [key.id, recalledKey.id]) await request('DELETE', session(id), 204);
  await request('POST', `${session(recalledKey.id)}/terminal-ticket`, 409);

  await db.query("UPDATE ssh_servers SET host_key='SHA256:changed' WHERE id=$1", [profile.id]);
  const mismatch = await open({ credential, remember: true });
  assert.match((await info(mismatch.id, 'error')).error, /指纹已变化/);
  assert.equal((await request('GET', '/servers', 200))[0].auth_type, 'private_key');
  const cleared = await request('DELETE', `${server}/host-key`, 200);
  assert.equal(cleared.host_key, null);
  assert.equal(cleared.has_credential, false);
  await info(opened.id, 'closed');
  const idle = await open({ credential });
  const unconfirmed = await info(idle.id, 'verify_host');
  await request('POST', `${session(idle.id)}/trust`, 200, { fingerprint: unconfirmed.fingerprint });
  await info(idle.id, 'ready');
  await info(idle.id, 'closed', 65_000);
  await request('POST', `${session(idle.id)}/terminal-ticket`, 409);
  await request('DELETE', server, 204);
});
