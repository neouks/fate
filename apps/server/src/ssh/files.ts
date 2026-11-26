import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2';
import { sshError } from './profiles.js';

export const UPLOAD_LIMIT = 100 * 1024 * 1024;
export const TEXT_LIMIT = 1024 * 1024;
const DIRECTORY_LIMIT = 10_000;

function remote<T>(call: (callback: (error?: Error | null, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => call((error, value) => error ? reject(error) : resolve(value as T)));
}

function errorCode(error: unknown) { return (error as { code?: number })?.code; }

export function sftpError(error: unknown) {
  if ((error as { statusCode?: number })?.statusCode) return error;
  if (errorCode(error) === 2) return sshError(404, '远端路径不存在');
  if (errorCode(error) === 3) return sshError(403, 'SSH 用户没有此文件操作的权限');
  return sshError(502, '远端 SFTP 操作失败');
}

export function remotePath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\x00-\x1f\x7f]/.test(value) || Buffer.byteLength(value) > 4096 ||
      value.split('/').some(part => part === '..' || part === '.')) throw sshError(400, '请输入有效的远端绝对路径');
  return posix.normalize(value).replace(/\/$/, '') || '/';
}

function childPath(directory: string, value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('/') || value === '.' || value === '..') throw sshError(400, '文件名无效');
  return remotePath(posix.join(directory, value));
}

const lstat = (sftp: SFTPWrapper, file: string) => remote<Stats>(cb => sftp.lstat(file, cb));
const realpath = (sftp: SFTPWrapper, file: string) => remote<string>(cb => sftp.realpath(file, cb));

async function directory(sftp: SFTPWrapper, path: string) {
  if (remotePath(await realpath(sftp, path)) !== path || !(await lstat(sftp, path)).isDirectory()) {
    throw sshError(403, '不能进入符号链接或非目录路径');
  }
  return path;
}

async function entry(sftp: SFTPWrapper, file: string) {
  if (file === '/') throw sshError(400, '不能操作远端根目录');
  await directory(sftp, posix.dirname(file));
  const stat = await lstat(sftp, file);
  if (!stat.isFile() && !stat.isDirectory()) throw sshError(403, '不支持操作符号链接或特殊文件');
  return stat;
}

async function ensureAbsent(sftp: SFTPWrapper, file: string) {
  try { await lstat(sftp, file); }
  catch (error) { if (errorCode(error) === 2) return; throw error; }
  throw sshError(409, '目标路径已经存在');
}

export async function listFiles(sftp: SFTPWrapper, input?: string) {
  const path = await directory(sftp, input ?? remotePath(await realpath(sftp, '.')));
  const handle = await remote<Buffer>(cb => sftp.opendir(path, cb));
  const list: FileEntryWithStats[] = [];
  try {
    while (list.length < DIRECTORY_LIMIT) {
      const items = await remote<FileEntryWithStats[] | false>(cb => sftp.readdir(handle, cb)).catch(error => {
        if (errorCode(error) === 1) return false as const;
        throw error;
      });
      if (!items || !items.length) break;
      list.push(...items.filter(item => !['.', '..'].includes(item.filename)));
    }
  } finally { await remote(cb => sftp.close(handle, cb)); }
  return { path, parent: path === '/' ? null : posix.dirname(path), limited: list.length >= DIRECTORY_LIMIT,
    entries: list.slice(0, DIRECTORY_LIMIT).map(item => {
      const kind = item.attrs.isDirectory() ? 'directory' : item.attrs.isFile() ? 'file' : item.attrs.isSymbolicLink() ? 'link' : 'special';
      // Do not emit an actionable path for an entry our path parser cannot address.
      let target: string | null = null;
      try { target = childPath(path, item.filename); } catch { /* Display only. */ }
      return { name: item.filename, path: target, kind, size: item.attrs.size, modified_at: item.attrs.mtime * 1000 };
    }).sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name)) };
}

export async function makeDirectory(sftp: SFTPWrapper, parent: string, name: unknown) {
  const file = childPath(await directory(sftp, parent), name);
  await ensureAbsent(sftp, file);
  await remote(cb => sftp.mkdir(file, cb));
}

async function renameNew(sftp: SFTPWrapper, from: string, to: string) {
  await ensureAbsent(sftp, to);
  try { await remote(cb => sftp.rename(from, to, cb)); }
  catch (error) { await ensureAbsent(sftp, to); throw error; }
}

export async function moveFile(sftp: SFTPWrapper, from: string, to: string) {
  await entry(sftp, from);
  if (to === '/') throw sshError(409, '目标路径已经存在');
  if (to.startsWith(from + '/')) throw sshError(400, '不能移动到自身目录下');
  await directory(sftp, posix.dirname(to));
  await renameNew(sftp, from, to);
}

export async function deleteFile(sftp: SFTPWrapper, file: string) {
  const stat = await entry(sftp, file);
  if (stat.isFile()) await remote(cb => sftp.unlink(file, cb));
  else {
    try { await remote(cb => sftp.rmdir(file, cb)); }
    catch (error) { if (errorCode(error) === 4) throw sshError(409, '目录非空或无法删除'); throw error; }
  }
}

export async function readFileStream(sftp: SFTPWrapper, file: string) {
  const stat = await entry(sftp, file);
  if (!stat.isFile()) throw sshError(400, '只能下载普通文件');
  return sftp.createReadStream(file);
}

async function stageFile(sftp: SFTPWrapper, file: string, bytes: Readable, signal: AbortSignal,
  limit: number, commit: (temporary: string) => Promise<void>) {
  const temporary = posix.join(posix.dirname(file), `.fate-upload-${randomUUID()}`);
  let size = 0;
  const bounded = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    size += chunk.length;
    callback(size > limit ? sshError(413, '文件超过大小限制') : null, chunk);
  } });
  const output = sftp.createWriteStream(temporary, { flags: 'wx', mode: 0o600 });
  const transfer = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
  try {
    await pipeline(bytes, bounded, output, { signal: transfer });
    if ((bytes as Readable & { truncated?: boolean }).truncated) throw sshError(413, '文件超过大小限制');
    transfer.throwIfAborted();
    await commit(temporary);
  } finally { await remote(cb => sftp.unlink(temporary, cb)).catch(() => undefined); }
}

export async function uploadFile(sftp: SFTPWrapper, parent: string, name: string, bytes: Readable, signal: AbortSignal) {
  const file = childPath(await directory(sftp, parent), name);
  await ensureAbsent(sftp, file);
  await stageFile(sftp, file, bytes, signal, UPLOAD_LIMIT, temp => renameNew(sftp, temp, file));
}

async function readBytes(sftp: SFTPWrapper, file: string, signal: AbortSignal) {
  const stat = await entry(sftp, file);
  if (!stat.isFile()) throw sshError(400, '只能编辑普通文件');
  if (stat.size > TEXT_LIMIT) throw sshError(413, '只支持在线编辑 1 MiB 以内的文本');
  const stream = sftp.createReadStream(file, { end: TEXT_LIMIT, signal });
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > TEXT_LIMIT) throw sshError(413, '只支持在线编辑 1 MiB 以内的文本');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const version = createHash('sha256').update(bytes).update(`:${stat.mtime}:${stat.mode}:${stat.uid}:${stat.gid}`).digest('hex');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw sshError(415, '此文件不是 UTF-8 文本'); }
  if (text.includes('\0')) throw sshError(415, '此文件不是 UTF-8 文本');
  return { text, version, stat };
}

export async function readText(sftp: SFTPWrapper, file: string, signal: AbortSignal) {
  const { text, version } = await readBytes(sftp, file, signal);
  return { text, version };
}

export async function saveText(sftp: SFTPWrapper, file: string, text: unknown, version: unknown, signal: AbortSignal) {
  if (typeof text !== 'string' || text.includes('\0') || typeof version !== 'string') throw sshError(400, '文本或版本无效');
  if (Buffer.byteLength(text) > TEXT_LIMIT) throw sshError(413, '只支持在线编辑 1 MiB 以内的文本');
  const original = await readBytes(sftp, file, signal);
  if (original.version !== version) throw sshError(409, '远端文件已修改，请重新加载再保存');
  await stageFile(sftp, file, Readable.from([Buffer.from(text)]), signal, TEXT_LIMIT, async temp => {
    const staged = await lstat(sftp, temp);
    if (staged.uid !== original.stat.uid || staged.gid !== original.stat.gid) {
      await remote(cb => sftp.chown(temp, original.stat.uid, original.stat.gid, cb));
    }
    await remote(cb => sftp.chmod(temp, original.stat.mode & 0o7777, cb));
    if ((await readBytes(sftp, file, signal)).version !== version) throw sshError(409, '远端文件已修改，请重新加载再保存');
    try { await remote(cb => sftp.ext_openssh_rename(temp, file, cb)); }
    catch { throw sshError(409, '服务器未能安全替换该文件，原文件未由 Fate 修改'); }
  });
}
