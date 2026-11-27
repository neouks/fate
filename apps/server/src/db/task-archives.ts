import type { Database } from "./index.js";

// This format keeps task data in place. Never interpret a legacy package as this format.
const RETAINED = "a.format_version=0 AND a.phase='retained' AND a.archive_path=''";
const LOCK = "SELECT pg_advisory_xact_lock(42000, 5)";
const ARCHIVE_COLUMNS = `a.id, a.task_id, a.state, a.phase, a.progress, a.error, a.warnings,
  a.format_version, a.sha256, a.original_size, a.compressed_size, a.task_name,
  a.task_description, a.task_goal, a.original_status, a.category_id_snapshot AS category_id,
  a.category_name_snapshot AS category_name, a.source_task_ids, a.remaining_timeout_seconds,
  a.data_counts, a.aggregate_stats, a.requested_at, a.archived_at, a.created_at, a.updated_at,
  (${RETAINED} AND a.state='ready' AND t.archived_at IS NOT NULL AND t.deleted_at IS NULL) AS restorable`;

export class TaskArchiveError extends Error {
  constructor(message: string, readonly statusCode: 404 | 409) {
    super(message);
  }
}

type ArchiveRow = Record<string, unknown> & {
  id: string;
  task_id: string;
  source_task_ids: string[];
  restorable: boolean;
};

function archiveDTO(row: ArchiveRow) {
  return {
    ...row,
    id: Number(row.id),
    task_id: Number(row.task_id),
    category_id: row.category_id == null ? undefined : Number(row.category_id),
    original_size: Number(row.original_size),
    compressed_size: Number(row.compressed_size),
    remaining_timeout_seconds: Number(row.remaining_timeout_seconds),
    source_task_ids: row.source_task_ids.map(Number),
  };
}

export async function listTaskArchives(db: Database, options: { page: number; size: number; q: string }) {
  const query = options.q ? "%" + options.q.replace(/[\\%_]/g, "\\$&") + "%" : null;
  const filter = `FROM task_archives a JOIN tasks t ON t.id=a.task_id
    WHERE ($1::text IS NULL OR a.task_id::text ILIKE $1 OR a.task_name ILIKE $1 OR a.task_description ILIKE $1)`;
  return db.transaction(async tx => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const total = Number((await tx.query(`SELECT count(*) AS total ${filter}`, [query])).rows[0]?.total);
    const page = Math.min(options.page, Math.max(1, Math.ceil(total / options.size)));
    const { rows } = await tx.query<ArchiveRow>(`SELECT ${ARCHIVE_COLUMNS} ${filter}
      ORDER BY COALESCE(a.archived_at,a.requested_at) DESC, a.id DESC LIMIT $2 OFFSET $3`,
    [query, options.size, (page - 1) * options.size]);
    return { items: rows.map(archiveDTO), total, page, size: options.size };
  });
}

export async function getTaskArchive(db: Database, id: number) {
  const { rows } = await db.query<ArchiveRow>(`SELECT ${ARCHIVE_COLUMNS} FROM task_archives a
    JOIN tasks t ON t.id=a.task_id WHERE a.id=$1`, [id]);
  if (!rows[0]) throw new TaskArchiveError("归档不存在", 404);
  return archiveDTO(rows[0]);
}

export async function archiveTasks(db: Database, ids: number[]) {
  return db.transaction(async tx => {
    await tx.query(LOCK);
    const { rows: tasks } = await tx.query(`SELECT id,archived_at FROM tasks
      WHERE id=ANY($1::bigint[]) AND deleted_at IS NULL ORDER BY id FOR UPDATE`, [ids]);
    const tasksByID = new Map(tasks.map(task => [Number(task.id), task]));
    const { rows: existing } = await tx.query<ArchiveRow>(`SELECT ${ARCHIVE_COLUMNS} FROM task_archives a
      JOIN tasks t ON t.id=a.task_id WHERE a.task_id=ANY($1::bigint[])`, [ids]);
    const archivedByID = new Map(existing.map(row => [Number(row.task_id), archiveDTO(row)]));
    const newIDs = ids.filter(id => {
      const task = tasksByID.get(id);
      if (!task) throw new TaskArchiveError(`任务 #${id} 不存在`, 404);
      const archive = archivedByID.get(id);
      if (archive?.restorable) return false;
      if (archive || task.archived_at) throw new TaskArchiveError(`任务 #${id} 已有其他归档记录`, 409);
      return true;
    });
    if (newIDs.length) {
      const { rows: blocked } = await tx.query(`SELECT id FROM tasks t
        WHERE id=ANY($1::bigint[]) AND (queued
          OR task_display_status(id) NOT IN ('paused','done','failed','timeout')
          OR EXISTS (SELECT 1 FROM engine_task_leases l WHERE l.task_id=t.id AND l.expires_at>clock_timestamp()))
        ORDER BY id LIMIT 1`, [newIDs]);
      if (blocked[0]) {
        throw new TaskArchiveError(`任务 #${blocked[0].id} 必须已完全暂停或结束，且没有有效执行租约`, 409);
      }
      const { rows: dependents } = await tx.query(`SELECT r.source_task_id, r.task_id FROM task_relations r
        JOIN tasks t ON t.id=r.task_id AND t.deleted_at IS NULL AND t.archived_at IS NULL
        WHERE r.source_task_id=ANY($1::bigint[]) AND NOT (r.task_id=ANY($1::bigint[]))
        ORDER BY r.source_task_id, r.task_id LIMIT 1`, [newIDs]);
      if (dependents[0]) {
        const { source_task_id, task_id } = dependents[0];
        throw new TaskArchiveError(`任务 #${source_task_id} 被未归档任务 #${task_id} 继承，请一并归档或先归档依赖任务`, 409);
      }

      await tx.query("UPDATE tasks SET archived_at=now() WHERE id=ANY($1::bigint[])", [newIDs]);
      await tx.query(`INSERT INTO task_archives
        (task_id, state, phase, progress, format_version, task_name, task_description, task_goal,
         original_status, category_id_snapshot, category_name_snapshot, source_task_ids, archived_at)
        SELECT t.id, 'ready', 'retained', 100, 0, t.name, t.description, t.goal, task_display_status(t.id),
          t.category_id, COALESCE(c.name,''), ARRAY(SELECT r.source_task_id FROM task_relations r
          WHERE r.task_id=t.id ORDER BY r.source_task_id), t.archived_at
        FROM tasks t LEFT JOIN task_categories c ON c.id=t.category_id WHERE t.id=ANY($1::bigint[])`, [newIDs]);
      await tx.query("DELETE FROM settings WHERE key='active_task' AND value=ANY($1::text[])", [newIDs.map(String)]);
    }
    const { rows } = await tx.query<ArchiveRow>(`SELECT ${ARCHIVE_COLUMNS} FROM task_archives a JOIN tasks t ON t.id=a.task_id
      WHERE a.task_id=ANY($1::bigint[]) ORDER BY array_position($1::bigint[],a.task_id)`, [ids]);
    return rows.map(archiveDTO);
  });
}

export async function restoreTaskArchives(db: Database, ids: number[]) {
  return db.transaction(async tx => {
    await tx.query(LOCK);
    const { rows } = await tx.query<ArchiveRow>(`SELECT ${ARCHIVE_COLUMNS} FROM task_archives a JOIN tasks t ON t.id=a.task_id
      WHERE a.id=ANY($1::bigint[]) ORDER BY t.id FOR UPDATE OF t,a`, [ids]);
    const byID = new Map(rows.map(row => [Number(row.id), archiveDTO(row)]));
    const archives = ids.map(id => {
      const archive = byID.get(id);
      if (!archive) throw new TaskArchiveError(`归档 #${id} 不存在`, 404);
      if (!archive.restorable) throw new TaskArchiveError(`归档 #${id} 无法通过原位回滚还原`, 409);
      return archive;
    });
    const taskIDs = archives.map(archive => archive.task_id);
    const { rows: sources } = await tx.query(`SELECT r.task_id, r.source_task_id FROM task_relations r
      JOIN tasks t ON t.id=r.source_task_id
      WHERE r.task_id=ANY($1::bigint[]) AND t.archived_at IS NOT NULL
        AND NOT (r.source_task_id=ANY($1::bigint[]))
      ORDER BY r.task_id, r.source_task_id LIMIT 1`, [taskIDs]);
    if (sources[0]) {
      throw new TaskArchiveError(`任务 #${sources[0].task_id} 依赖已归档任务 #${sources[0].source_task_id}，请一并还原或先还原来源任务`, 409);
    }
    await tx.query("UPDATE tasks SET archived_at=NULL WHERE id=ANY($1::bigint[])", [taskIDs]);
    await tx.query("DELETE FROM task_archives WHERE id=ANY($1::bigint[])", [ids]);
    return archives.map(archive => ({ ...archive, restorable: false }));
  });
}
