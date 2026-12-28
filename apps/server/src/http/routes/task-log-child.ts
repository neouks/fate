import { setPriority } from 'node:os';
import pg from 'pg';
import { Database } from '../../db/index.js';
import { configureEvidenceStore } from '../../evidence/blobs.js';
import { authorizationFingerprint } from '../../evidence/tool-outputs.js';
import { taskFileAccess } from './task-files.js';
import { confirmationBytes, estimateLogs, ExportError, logGroups, taskLogStream, type ExportSource } from './task-log-export.js';
import { writeVolumes } from './task-log-volumes.js';
import type { ExportRequest } from './task-log-jobs.js';

// No application bootstrap, schema migration, agents or executors in this process.
process.once('disconnect', () => process.exit(1));
process.once('message', async (request: ExportRequest) => {
  try { setPriority(10); } catch { /* OS may not allow changing process priority. */ }
  const { taskID, dataDir, connectionString, options, directory, budget, full, compression } = request;
  const pool = new pg.Pool({ connectionString, max: 1, application_name: 'fate-log-export',
    connectionTimeoutMillis: 10000, options: (options ?? '') +
      ' -c default_transaction_read_only=on -c statement_timeout=60000 -c lock_timeout=3000 -c work_mem=4096 -c max_parallel_workers_per_gather=0' });
  let result;
  try {
    const client = await pool.connect();
    try {
      if (!(await client.query('SELECT pg_try_advisory_lock(691702, 151) AS acquired')).rows[0].acquired)
        throw new ExportError('已有日志正在导出，请稍后重试');
      const db = new Database(pool, client);
      configureEvidenceStore(db, dataDir);
      const access = taskFileAccess({ db, dataDir });
      const { exploration_id } = await access.owner(taskID);
      const fingerprint = await authorizationFingerprint(db, taskID);
      let bytes = 0, stage = 'estimating', count = 0, last = 0;
      function progress(next = stage, value = count) {
        stage = next;
        count = value;
        if (Date.now() - last < 400) return;
        last = Date.now();
        process.send?.({ stage, count, bytes });
      }
      const source: ExportSource = { db, taskID, explorationID: exploration_id, include: logGroups(request.include), warnings: [],
        temporary: estimate => access.temporaryFiles(taskID, exploration_id, estimate), full, compression, progress };
      const estimate = await estimateLogs(source);
      if (estimate.total > confirmationBytes && !request.confirmed) {
        result = { stage: 'confirm', estimate };
      } else {
        stage = 'packing';
        count = 0;
        process.send?.({ stage, estimate, count });
        const parts = await writeVolumes(directory, taskLogStream(source), budget, size => { bytes = size; progress(); });
        await access.owner(taskID);
        if (fingerprint !== await authorizationFingerprint(db, taskID)) throw new ExportError('任务授权范围已变化，请重新导出');
        result = { stage: 'ready', estimate, bytes, parts, fingerprint, warnings: source.warnings };
      }
    } finally { client.release(true); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    result = { stage: 'failed', error: error instanceof ExportError ? error.message :
      code === 'ENOSPC' ? '磁盘空间不足' : code === '57014' ? '日志查询超时，请缩小导出范围' :
      '未能生成压缩包，请检查日志数据或缩小导出范围后重试' };
    if (!(error instanceof ExportError)) console.error('Task log export failed', taskID, code ?? (error as Error).name);
  } finally { await pool.end(); }
  process.send?.(result, () => process.exit(0));
});
