import { pipeline, Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { Header, Pax } from 'tar';
import type { Database } from '../../db/index.js';
import { LLM_RECORD_BODY_LIMIT, restoreRecording } from '../../db/recording-storage.js';
import { authorizedEvidenceIDs, type EvidenceOwner } from '../../evidence/authorization.js';
import { packetMetadata } from '../../evidence/packets.js';
import { createHash } from 'node:crypto';
import { readBlobRange } from '../../evidence/blobs.js';
import { authorizationFingerprint } from '../../evidence/tool-outputs.js';

const groups = ['llm', 'http', 'temporary'] as const;
type Group = typeof groups[number];
export function logGroups(value: unknown) {
  if (value === undefined) return new Set(groups);
  const parts = typeof value === 'string' ? value.split(',') : [];
  if (!parts.length || parts.some(part => !groups.some(group => group === part))) {
    throw Object.assign(new Error('请选择有效的日志类型'), { statusCode: 400 });
  }
  return new Set(parts as Group[]);
}

export type TemporaryEntry = { path: string; size: number; mtime: Date; open: () => AsyncIterable<Buffer> };
export type ExportSource = {
  db: Database;
  taskID: number;
  explorationID: string;
  include: Set<Group>;
  temporary: (estimate?: boolean) => AsyncIterable<TemporaryEntry | null>;
  full?: boolean;
  compression?: number;
  progress?: (stage: string, count: number) => void;
  warnings?: string[];
  started?: Date;
};

// Emit regular files only. PAX preserves Unicode paths, long names and large sizes.
// An unexpected short read must fail the download, never shift the next tar header.
async function* entry(path: string, data: Buffer | TemporaryEntry) {
  const size = Buffer.isBuffer(data) ? data.length : data.size;
  const mtime = Buffer.isBuffer(data) ? new Date() : data.mtime;
  const header = new Header({ path, size, mtime, type: 'File', mode: 0o600 });
  if (header.encode()) yield new Pax({ path, size, mtime }).encode();
  yield header.block!;
  if (Buffer.isBuffer(data)) {
    if (size) yield data;
  } else if (size) {
    let remaining = size;
    for await (const chunk of data.open()) {
      remaining -= chunk.length;
      if (remaining < 0) throw new ExportError('导出期间文件大小已变化，请重试');
      yield chunk;
    }
    if (remaining) throw new ExportError('导出期间文件已截断，请重试');
  }
  if (size % 512) yield Buffer.alloc(512 - size % 512);
}

function json(path: string, value: unknown) {
  return entry(path, Buffer.from(JSON.stringify(value) + '\n'));
}

function maskHeaders(head: unknown) {
  return String(head).replace(/^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-fate-token):[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/gim, '$1: [redacted]');
}

const activityFilter = `exploration_id=$1 AND kind IN ('user','text','result','tool_use','tool_result')
  AND (worker IS DISTINCT FROM 'system' OR kind IN ('tool_use','tool_result'))
  AND exploration_activity_readable($1,node_id,metadata)`;
const activityBody = `CASE WHEN kind IN ('tool_use','tool_result') THEN detail ELSE COALESCE(NULLIF(detail,''),summary) END`;
const trafficFrom = `FROM traffic_exchanges e JOIN traffic_evidence_snapshots s ON s.id=e.id AND s.task_id=e.task_id`;
const outputFilter = `task_id=$1 AND conversation_id IS NULL AND authorization_hash=$2
  AND (node_id IS NULL OR exploration_node_readable($3,node_id))`;
const receiptFilter = 'task_id=$1 AND exploration_node_readable($2,intent_id) AND result IS NOT NULL';
const GiB = 1024 ** 3;
export const confirmationBytes = GiB;
export const maxFiles = 100_000;

export async function estimateLogs(source: ExportSource) {
  const { db, taskID, explorationID, include, full } = source;
  let llm = 0, http = 0, temporary = 0, files = 0;
  if (include.has('llm')) {
    const sum = async (sql: string, params: unknown[]) => Number((await db.query(sql, params)).rows[0]?.n ?? 0);
    llm += await sum(`SELECT sum(512+COALESCE(octet_length(${activityBody}),0)) n FROM activity WHERE ${activityFilter}`, [explorationID]);
    llm += await sum(`SELECT sum(octet_length(body)+512) n FROM tool_output_artifacts WHERE ${outputFilter}`,
      [taskID, await authorizationFingerprint(db, taskID), explorationID]);
    llm += await sum(`SELECT sum(512+pg_column_size(result)) n FROM worker_operations WHERE ${receiptFilter}`, [taskID, explorationID]);
    // The Brotli frame has no raw length outside the compressed payload. Use its
    // maximum expanded size rather than decoding every recording during preview.
    llm += await sum(`SELECT sum(1024+${full ? `CASE WHEN r.body_pack IS NOT NULL THEN ${4 * LLM_RECORD_BODY_LIMIT} ELSE
      COALESCE(octet_length(r.request_body)+octet_length(r.raw_request)+octet_length(r.response_body)+octet_length(r.raw_response),0) END` : '0'}) n
      FROM llm_request_attempts a LEFT JOIN llm_recordings r ON r.audit_id=a.id
      LEFT JOIN llm_usage_ledger l ON l.audit_id=a.id WHERE a.task_id=$1
        AND (l.intent_id IS NULL OR exploration_node_readable($2,l.intent_id))`, [taskID, explorationID]);
  }
  if (include.has('http')) {
    const { rows } = await db.query(`WITH visible AS (
      SELECT s.req_hash,s.resp_hash,s.req_len,s.resp_len,octet_length(s.req_head)+octet_length(s.resp_head)+2048 AS overhead
      ${trafficFrom} WHERE e.task_id=$1 AND (s.intent_id IS NULL OR exploration_node_readable($2,s.intent_id))
    ), bodies AS (SELECT req_hash,req_len FROM visible UNION SELECT resp_hash,resp_len FROM visible)
    SELECT COALESCE((SELECT sum(overhead) FROM visible),0)+COALESCE((SELECT sum(req_len) FROM bodies),0) n`, [taskID, explorationID]);
    http = Number(rows[0]?.n ?? 0);
  }
  if (include.has('temporary')) {
    for await (const file of source.temporary(true)) {
      if (++files > maxFiles) throw new ExportError('临时文件超过 10 万个，请先清理或取消勾选临时文件');
      temporary += (file?.size ?? 0) + 1024;
      source.progress?.('estimating', files);
    }
  }
  return { llm, http, temporary, files, total: llm + http + temporary };
}

export class ExportError extends Error {}

// PostgreSQL text offsets are characters, tar lengths are bytes. Page only at
// character boundaries, guarding every read against a changed or revoked row.
function textEntry(db: Database, name: string, size: number, query: string, args: unknown[]) {
  return entry(name, {
    size, mtime: new Date(), path: name,
    async *open() {
      let left = size;
      for (let start = 1; left > 0; start += 131072) {
        const text = (await db.query(query, [start, ...args])).rows[0]?.part;
        if (typeof text !== 'string' || !text) throw new ExportError('导出期间日志内容或可见范围已变化，请重试');
        const chunk = Buffer.from(text);
        left -= chunk.length;
        yield chunk;
      }
    },
  });
}

async function* toolOriginals({ db, taskID, explorationID, started }: ExportSource) {
  const fingerprint = await authorizationFingerprint(db, taskID);
  const params = [taskID, fingerprint, explorationID];
  let cursor = '', originals = 0;
  for (;;) {
    const { rows } = await db.query(`SELECT id,tool,tool_call_id,node_id,created_at,octet_length(body) bytes
      FROM tool_output_artifacts WHERE ${outputFilter} AND id>$4 AND created_at<=$5 ORDER BY id LIMIT 64`,
      [...params, cursor, started ?? new Date()]);
    if (!rows.length) break;
    const index = [];
    for (const row of rows) {
      cursor = String(row.id);
      const path = `llm/outputs/${++originals}.json`;
      yield* textEntry(db, path, Number(row.bytes), `SELECT substring(body FROM $1 FOR 131072) part
        FROM tool_output_artifacts WHERE id=$2 AND task_id=$3 AND authorization_hash=$4 AND conversation_id IS NULL
        AND (node_id IS NULL OR exploration_node_readable($5,node_id))`, [cursor, ...params]);
      index.push({ ...row, path });
    }
    yield* json(`llm/outputs/index-${originals}.json`, index);
  }
  return originals;
}

// A text activity cannot represent structured result blocks or details. Keep
// the receipt separate and retain the execution ID even for reused call IDs.
async function* toolReceipts({ db, taskID, explorationID, started }: ExportSource) {
  const body = `CASE WHEN result->>'encoding'='fate.operation-result.json-string.v1'
    THEN result->>'json' ELSE result::text END`;
  let cursor = '0', receipts = 0;
  for (;;) {
    const { rows } = await db.query(`SELECT id,intent_id,execution_id,tool_call_id,tool_name,status,is_error,replayed,
        started_at,finished_at,xmin::text revision,octet_length(${body}) bytes
      FROM worker_operations WHERE ${receiptFilter} AND id>$3 AND started_at<=$4 ORDER BY id LIMIT 32`,
      [taskID, explorationID, cursor, started]);
    if (!rows.length) break;
    const index = [];
    for (const { revision, ...row } of rows) {
      cursor = String(row.id);
      const path = `llm/receipts/${cursor}.json`;
      yield* textEntry(db, path, Number(row.bytes), `SELECT substring((${body}) FROM $1 FOR 131072) part
        FROM worker_operations WHERE id=$2 AND task_id=$3 AND exploration_node_readable($4,intent_id) AND xmin::text=$5`,
        [cursor, taskID, explorationID, revision]);
      index.push({ ...row, path });
      receipts++;
    }
    yield* json(`llm/receipts/index-${cursor}.json`, index);
  }
  return receipts;
}

async function* modelLogs(source: ExportSource) {
  const { db, taskID, explorationID, full } = source;
  const stats = { messages: 0, attempts: 0, unrecorded: 0, truncated: 0, unreadable: 0,
    tool_uses: 0, tool_results: 0, missing_details: 0, missing_outputs: 0, originals: 0, receipts: 0,
    missing_arguments: 0, missing_results: 0 };
  const [end] = (await db.query(`SELECT
    (SELECT max(id) FROM activity WHERE exploration_id=$1) AS message_id,
    (SELECT max(id) FROM llm_request_attempts WHERE task_id=$2) AS attempt_id`, [explorationID, taskID])).rows;
  const fingerprint = await authorizationFingerprint(db, taskID);
  const [pairs] = (await db.query(`SELECT count(*) FILTER(WHERE NOT has_use) missing_arguments,
      count(*) FILTER(WHERE NOT has_result) missing_results FROM (
      SELECT bool_or(kind='tool_use') has_use,bool_or(kind='tool_result') has_result FROM activity
      WHERE exploration_id=$1 AND id<=$2 AND kind IN ('tool_use','tool_result')
        AND exploration_activity_readable($1,node_id,metadata)
      GROUP BY tool,tool_call_rollup_identity('task',exploration_id,worker,node_id,main_seg,metadata->>'turn_id',tool_use_id,metadata,id)
    ) pairs`, [explorationID, end?.message_id])).rows;
  stats.missing_arguments = Number(pairs?.missing_arguments ?? 0);
  stats.missing_results = Number(pairs?.missing_results ?? 0);
  let cursor = '0';
  while (end?.message_id) {
    // Keep each page below 1 MiB of inline text. Large values go to separate
    // members; never substitute the 300-character UI preview for a tool payload.
    const { rows } = await db.query(`SELECT id,created_at,worker,main_seg,node_id,kind,is_error,tool,tool_use_id,
      metadata->>'turn_id' AS turn_id,metadata->>'channel' AS channel,metadata->>'duration_ms' AS duration_ms,
      metadata->>'event_type' AS event_type,metadata#>>'{native_event,runtime_id}' AS runtime_id,
      metadata#>>'{native_event,call_key}' AS call_key,xmin::text AS revision,
      octet_length(${activityBody}) AS bytes,
      CASE WHEN octet_length(${activityBody})<=32768 THEN ${activityBody} END AS content
      FROM activity WHERE ${activityFilter} AND id>$2 AND id<=$3 ORDER BY id LIMIT 32`, [explorationID, cursor, end.message_id]);
    if (!rows.length) break;
    const lines = [];
    for (const row of rows) {
      const { revision, ...event } = row;
      const use = row.kind === 'tool_use', result = row.kind === 'tool_result';
      if (use) stats.tool_uses++;
      else if (result) stats.tool_results++;
      else stats.messages++;
      if (Number(row.bytes) > 32768) {
        const path = `llm/content/${row.id}.txt`;
        yield* textEntry(db, path, Number(row.bytes), `SELECT substring(${activityBody} FROM $1 FOR 131072) part
          FROM activity WHERE id=$2 AND exploration_id=$3 AND xmin::text=$4 AND exploration_activity_readable($3,node_id,metadata)`,
          [row.id, explorationID, revision]);
        event.content_path = path;
      } else if ((use || result) && !row.content) {
        stats.missing_details++;
        event.missing_detail = true;
      } else if (result && typeof row.content === 'string' && row.content.includes('output_ref')) {
        let ref: unknown;
        try { ref = JSON.parse(row.content)?.output_ref; } catch { /* plain text */ }
        if (typeof ref === 'string') {
          const valid = (await db.query(`SELECT 1 FROM tool_output_artifacts WHERE ${outputFilter}
            AND id=$4 AND tool_call_id=$5 AND tool=$6 AND node_id IS NOT DISTINCT FROM $7 AND created_at<=$8`,
            [taskID, fingerprint, explorationID, ref, row.tool_use_id, row.tool, row.node_id, source.started ?? new Date()])).rowCount;
          if (valid) event.output_ref = ref;
          else { stats.missing_outputs++; event.missing_output = true; }
        }
      }
      lines.push(JSON.stringify(event));
    }
    yield* entry(`llm/messages/${String(rows[0]!.id).padStart(19, '0')}.jsonl`, Buffer.from(lines.join('\n') + '\n'));
    cursor = String(rows.at(-1)!.id);
    source.progress?.('messages', stats.messages + stats.tool_uses + stats.tool_results);
  }
  stats.originals = yield* toolOriginals(source);
  stats.receipts = yield* toolReceipts(source);
  cursor = '0';
  while (end?.attempt_id) {
    const { rows } = await db.query(`SELECT a.id,a.request_id,a.created_at,a.finished_at,a.role,a.purpose,
      a.model,a.status,a.error,a.usage,a.conversation_id,l.intent_id,l.turn_id,l.main_seg,l.profile_name,
      r.audit_id IS NOT NULL AS recorded,r.http_status,r.response_content_type,r.truncated
      ${full ? ',r.request_body,r.response_body,r.raw_request,r.raw_response,r.body_pack' : ''}
      FROM llm_request_attempts a LEFT JOIN llm_usage_ledger l ON l.audit_id=a.id
      LEFT JOIN llm_recordings r ON r.audit_id=a.id
      JOIN tasks t ON t.id=a.task_id AND t.deleted_at IS NULL AND t.archived_at IS NULL
      WHERE a.task_id=$1 AND a.id>$2 AND a.id<=$3
        AND (l.intent_id IS NULL OR exploration_node_readable($4,l.intent_id))
      ORDER BY a.id LIMIT ${full ? 1 : 32}`, [taskID, cursor, end.attempt_id, explorationID]);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = String(row.id);
      stats.attempts++;
      if (!row.recorded) stats.unrecorded++;
      if (Array.isArray(row.truncated) && row.truncated.length) stats.truncated++;
      if (full) {
        try { await restoreRecording(row); }
        catch { delete row.body_pack; row.export_error = '模型录制无法解压或校验失败'; stats.unreadable++; }
      }
      yield* json(`llm/calls/${cursor}.json`, row);
    }
    source.progress?.('calls', stats.attempts);
  }
  return stats;
}

async function* httpLogs(source: ExportSource, started: Date) {
  const { db, taskID } = source;
  const stats = { exchanges: 0, incomplete_packets: 0, missing_packets: 0, unique_bodies: 0, reused_bytes: 0 };
  const stored = new Map<string, number>();
  let cursor = '', capturedAt = '0';
  for (;;) {
    const { rows } = await db.query<EvidenceOwner & { id: string } & Record<string, unknown>>(
      `SELECT s.* ${trafficFrom} WHERE e.task_id=$1 AND (s.captured_at,s.id)>($2,$3) AND s.captured_at<=$4
       ORDER BY s.captured_at,s.id LIMIT 16`, [taskID, capturedAt, cursor, started.getTime()]);
    if (!rows.length) break;
    cursor = rows.at(-1)!.id;
    capturedAt = String(rows.at(-1)!.captured_at);
    const allowed = new Set(await authorizedEvidenceIDs(db, rows));
    for (const row of rows) {
      if (!allowed.has(row.id)) continue;
      const capture = packetMetadata(row);
      const packets: Record<string, unknown> = {};
      for (const side of ['request', 'response'] as const) {
        if (capture[side] !== 'complete') stats.incomplete_packets++;
        const prefix = side === 'request' ? 'req' : 'resp';
        const hash = String(row[prefix + '_hash']), size = Number(row[prefix + '_len']);
        const head = maskHeaders(row[prefix + '_head']);
        const path = `http/bodies/${hash}.bin`;
        if (!stored.has(hash) && /^[a-f0-9]{64}$/.test(hash)) {
          if (stored.size >= 250000) throw new ExportError('去重后正文超过 25 万份，请缩小导出范围');
          const block = 256 * 1024;
          const first = await readBlobRange(db, hash, 0, block).catch(error => {
            if (error.statusCode === 404 || error.code === 'ENOENT') return null;
            throw error;
          });
          if (first && first.total === size) {
            const digest = createHash('sha256');
            yield* entry(path, {
              path, size, mtime: started,
              async *open() {
                for (let offset = 0; offset < size; offset += block) {
                  const page = offset === 0 ? first : await readBlobRange(db, hash, offset, block);
                  if (page.total !== size || page.bytes.length !== Math.min(block, size - offset))
                    throw new ExportError('流量正文大小已变化，请重试');
                  digest.update(page.bytes);
                  yield page.bytes;
                }
              },
            });
            if (digest.digest('hex') !== hash) throw new ExportError('流量正文校验失败，已终止打包');
            stored.set(hash, size);
            stats.unique_bodies++;
          }
        } else if (stored.get(hash) === size) stats.reused_bytes += size;
        const missing = stored.get(hash) !== size;
        if (missing) stats.missing_packets++;
        packets[side] = { head, body: missing ? null : path, missing };
      }
      const { id, captured_at, intent_id, method, url, status } = row;
      yield* json(`http/exchanges/${String(++stats.exchanges).padStart(8, '0')}.json`,
        { id, captured_at, intent_id, method, url, status, capture, ...packets });
      source.progress?.('http', stats.exchanges);
    }
  }
  return stats;
}

async function* archive(source: ExportSource) {
  const { taskID, include } = source;
  const started_at = source.started ??= new Date();
  const llm = include.has('llm') ? yield* modelLogs(source) : undefined;
  const http = include.has('http') ? yield* httpLogs(source, started_at) : undefined;
  const temporary = include.has('temporary') ? { files: 0, bytes: 0, skipped: 0 } : undefined;
  if (temporary) {
    for await (const file of source.temporary()) {
      if (temporary.files + temporary.skipped >= maxFiles) throw new ExportError('临时文件超过 10 万个，请缩小导出范围');
      if (!file) { temporary.skipped++; continue; }
      yield* entry('temporary/' + file.path, file);
      temporary.files++;
      temporary.bytes += file.size;
      source.progress?.('temporary', temporary.files);
    }
  }
  const warnings = source.warnings ?? [];
  if (llm) {
    if (llm.missing_arguments || llm.missing_results)
      warnings.push(`工具活动中有 ${llm.missing_arguments} 次缺少参数记录，${llm.missing_results} 次尚无结果记录。`);
    if (llm.missing_details || llm.missing_outputs)
      warnings.push(`有 ${llm.missing_details} 条工具活动正文为空，${llm.missing_outputs} 份工具原文无法读取。`);
    if (source.full && (llm.unrecorded || llm.truncated || llm.unreadable))
      warnings.push(`模型调用中有 ${llm.unrecorded} 次未录制，${llm.truncated} 次录制被截断，${llm.unreadable} 次无法还原。`);
  }
  if (http && (http.missing_packets || http.incomplete_packets))
    warnings.push(`有 ${http.missing_packets} 份 HTTP 正文不可用，${http.incomplete_packets} 份报文采集不完整或未经核实。`);
  if (temporary?.skipped) warnings.push(`已跳过 ${temporary.skipped} 份不可读、发生变化或路径不兼容的临时文件。`);
  yield* json('manifest.json', { format: 2, task_id: taskID, started_at, finished_at: new Date(),
    mode: source.full ? 'full' : 'compact', llm, http, temporary, warnings,
    notes: [
      'llm/messages 按活动编号排序。tool_use 是参数，tool_result 是执行结果。按 runtime_id 和 call_key 或会话、轮次与 tool_use_id 关联。',
      '长内容见 content_path。output_ref 对应 llm/outputs/index-*.json 中的 id，path 指向留存原文。缺失或无权限的内容不会补写。',
      'llm/receipts 保存 Worker 已留存的结构化回执，按意图、执行编号和工具调用编号区分。missing_arguments 和 missing_results 统计未配对的活动，运行中的调用也可能尚未返回。',
      'http/exchanges 按时间排列，head 为已遮蔽常见认证头的请求或响应头，body 指向去重的二进制正文，分块传输已去除分块帧。',
      '网址、对话、正文和临时文件仍可能包含敏感信息，请妥善保管。',
    ] });
  yield Buffer.alloc(1024);
}

export function taskLogStream(source: ExportSource) {
  const gzip = createGzip({ level: source.compression ?? 3, chunkSize: 64 * 1024 });
  pipeline(Readable.from(archive(source), { objectMode: false }), gzip, () => {});
  return gzip;
}
