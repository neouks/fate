import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, lstat, readdir, rm, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { PoolConfig } from 'pg';
import { authorizationFingerprint } from '../../evidence/tool-outputs.js';
import { logGroups, type estimateLogs } from './task-log-export.js';
import { exportBudget } from './task-log-volumes.js';

type Options = { include: string; full: boolean; compression: number };
export type ExportRequest = Options & {
  dataDir: string; taskID: number; directory: string; budget: number; confirmed: boolean;
  connectionString: string; options?: string;
};
type Status = Options & {
  id: string; stage: string; count: number; bytes: number; parts: number[];
  estimate?: Awaited<ReturnType<typeof estimateLogs>>; error?: string; expires?: number; warnings?: string[];
};
type Job = { taskID: number; directory: string; status: Status; fingerprint?: string;
  child?: ChildProcess; done?: Promise<void>; readers: number; cancelled?: boolean };
const fail = (message: string, statusCode = 400): never => { throw Object.assign(new Error(message), { statusCode }); };
const lifetime = 15 * 60_000;
const route = '/api/tasks/:id/logs/export';

export function registerLogExports(app: FastifyInstance, parse: (raw: string) => number, owner: (id: number) => Promise<unknown>) {
  const jobs = new Map<number, Job>();
  let active: Job | undefined;
  const root = path.join(app.dataDir, '.log-exports');

  async function clear(job: Job) {
    if (job.readers) return fail('分卷正在下载，请稍后重试', 409);
    job.cancelled = true;
    job.child?.kill('SIGKILL');
    await job.done;
    await rm(job.directory, { recursive: true, force: true });
    if (jobs.get(job.taskID) === job) jobs.delete(job.taskID);
  }

  async function cleanup() {
    for (const job of jobs.values()) {
      if (!job.readers && job.status.expires && job.status.expires < Date.now()) await clear(job);
    }
    // Also reclaim private directories left by an unclean service exit.
    const info = await lstat(root).catch(() => null);
    if (!info?.isDirectory()) return;
    for (const name of await readdir(root)) {
      const match = /^(\d+)-[a-f0-9-]{36}$/.exec(name);
      if (!match) continue;
      const directory = path.join(root, name);
      if (Number(match[1]) === process.pid) {
        // Containers frequently reuse the same PID after a restart.
        if (![...jobs.values()].some(job => job.directory === directory) &&
            (await lstat(directory)).mtimeMs < Date.now() - process.uptime() * 1000)
          await rm(directory, { recursive: true, force: true });
        continue;
      }
      try { process.kill(Number(match[1]), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') await rm(path.join(root, name), { recursive: true, force: true });
      }
    }
  }
  const sweep = () => { void cleanup().catch(() => app.log.warn('日志导出缓存清理失败')); };
  const timer = setInterval(sweep, 60_000).unref();
  app.addHook('onReady', async () => { sweep(); });
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await Promise.allSettled([...jobs.values()].map(clear));
  });

  async function launch(job: Job, confirmed: boolean) {
    if (active) return fail('已有日志正在导出，请稍后重试', 409);
    if (job.cancelled || (job.status.expires && job.status.expires <= Date.now())) return fail('导出已取消或过期', 409);
    active = job;
    const status = job.status;
    delete status.expires;
    status.stage = 'estimating';
    status.count = 0;
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      if (!(await lstat(root)).isDirectory()) throw Error('invalid export directory');
      if (!confirmed) await mkdir(job.directory, { mode: 0o700 });
      if (job.cancelled) throw Error('cancelled');
      const config = (app.db.pool as unknown as { options: PoolConfig }).options;
      if (!config.connectionString) throw Error('missing export database');
      const source = import.meta.url.endsWith('.ts');
      const child = job.child = fork(new URL(source ? './task-log-child.ts' : './task-log-child.js', import.meta.url), {
        execArgv: ['--max-old-space-size=192', ...(source ? ['--import', import.meta.resolve('tsx')] : [])],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const request: ExportRequest = {
        taskID: job.taskID, dataDir: app.dataDir, directory: job.directory, confirmed,
        connectionString: config.connectionString, options: config.options,
        budget: exportBudget - [...jobs.values()].reduce((total, j) => total + (j.status.stage === 'ready' ? j.status.bytes : 0), 0),
        full: status.full, include: status.include, compression: status.compression,
      };
      job.done = new Promise<void>(resolve => {
        let terminal: Partial<Status> | undefined;
        const timeout = setTimeout(() => {
          child.kill('SIGKILL');
          terminal = { stage: 'failed', error: '打包超过 30 分钟，请缩小导出范围' };
        }, 30 * 60_000).unref();
        child.on('message', ({ fingerprint, ...update }: Partial<Status> & { fingerprint?: string }) => {
          if (job.cancelled || terminal) return;
          if (fingerprint) job.fingerprint = fingerprint;
          if (['ready', 'failed', 'confirm'].includes(update.stage ?? '')) terminal = update;
          else Object.assign(status, update);
        });
        child.on('error', () => { child.kill('SIGKILL'); });
        child.once('close', async code => {
          clearTimeout(timeout);
          job.child = undefined;
          if (!job.cancelled) {
            if (!terminal || code !== 0 && terminal.stage !== 'failed') terminal = { stage: 'failed', error: '导出进程中断，请缩小导出范围后重试' };
            if (terminal.stage === 'failed') await rm(job.directory, { recursive: true, force: true }).catch(() => app.log.warn('导出缓存清理失败'));
            Object.assign(status, terminal, { expires: Date.now() + lifetime });
          }
          active = undefined;
          resolve();
        });
        child.send(request);
      });
    } catch {
      active = undefined;
      await clear(job);
      return fail('无法启动导出，请检查数据库配置和缓存目录', 503);
    }
    return status;
  }

  app.post(route, async req => {
    const id = parse((req.params as { id: string }).id);
    await owner(id);
    const input = (req.body ?? {}) as Record<string, unknown>;
    const previous = jobs.get(id);
    if (previous) {
      if (previous.status.stage === 'confirm' && input.confirm === previous.status.id) return launch(previous, true);
      return fail('本任务已有导出，请查看进度或先清理旧包', 409);
    }
    if (input.confirm !== undefined) return fail('确认已过期，请重新估算', 409);
    if (active) return fail('已有日志正在导出，请稍后重试', 409);
    const include = [...logGroups(input.include)].join(',');
    if (input.full !== undefined && typeof input.full !== 'boolean') return fail('无效的录制选项');
    const compression = input.compression ?? 3;
    if (typeof compression !== 'number' || ![1, 3, 6, 9].includes(compression)) return fail('无效的压缩等级');
    const key = randomUUID();
    const job: Job = { taskID: id, directory: path.join(root, process.pid + '-' + key), readers: 0,
      status: { id: key, stage: 'estimating', count: 0, bytes: 0, parts: [], include, full: input.full === true, compression } };
    jobs.set(id, job);
    return launch(job, false);
  });

  app.get(route + '/status', async (req, reply) => {
    const id = parse((req.params as { id: string }).id);
    await owner(id);
    reply.header('Cache-Control', 'private, no-store');
    return { job: jobs.get(id)?.status ?? null };
  });

  app.delete(route + '/:key', async req => {
    const { id, key } = req.params as { id: string; key: string };
    const job = jobs.get(parse(id));
    if (!job || job.status.id !== key) return fail('导出不存在或已过期', 404);
    await clear(job);
    return { ok: true };
  });

  app.get(route + '/:key/:part', async (req, reply) => {
    const { id, key, part } = req.params as { id: string; key: string; part: string };
    const taskID = parse(id), index = parse(part);
    await owner(taskID);
    const job = jobs.get(taskID);
    if (!job || job.status.id !== key || job.status.stage !== 'ready' || !job.status.parts[index - 1] ||
        !job.status.expires || job.status.expires <= Date.now()) return fail('导出不存在或已过期', 404);
    if (job.fingerprint !== await authorizationFingerprint(app.db, taskID)) return fail('任务授权已变化，请重新导出', 403);
    if (job.cancelled || job.readers) return fail('已有分卷正在下载或导出已取消', 409);
    job.readers++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      job.readers--;
      job.status.expires = Date.now() + lifetime;
    };
    try {
      const file = await open(path.join(job.directory, String(index)), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stream = file.createReadStream();
      stream.once('end', release).once('close', release);
      const split = job.status.parts.length > 1;
      const suffix = split ? '.' + String(index).padStart(3, '0') : '';
      job.status.expires = Date.now() + lifetime;
      return reply.type(split ? 'application/octet-stream' : 'application/gzip')
        .header('Content-Disposition', `attachment; filename="task-${id}-logs.tar.gz${suffix}"`)
        .header('Content-Length', job.status.parts[index - 1]!)
        .header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').send(stream);
    } catch (error) { release(); throw error; }
  });
}
