import type { FastifyInstance } from "fastify";
import { archiveTasks, deleteTaskArchive, finishWorkspaceArchiveCleanup, getTaskArchive, listTaskArchives, restoreTaskArchives } from "../../db/task-archives.js";

function parseID(value: unknown): number {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) {
    throw Object.assign(new Error("无效的任务或归档 ID"), { statusCode: 400 });
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw Object.assign(new Error("无效的任务或归档 ID"), { statusCode: 400 });
  }
  return id;
}

function parseBatch(values: unknown): number[] {
  if (!Array.isArray(values) || values.length < 1 || values.length > 100) {
    throw Object.assign(new Error("请选择 1 至 100 条记录"), { statusCode: 400 });
  }
  return [...new Set(values.map(parseID))];
}

export function registerTaskArchiveRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { page?: string; size?: string; q?: string } }>("/api/task-archives", async (req) => {
    const page = parseID(req.query.page ?? 1);
    const size = Math.min(100, parseID(req.query.size ?? 20));
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    return listTaskArchives(app.db, { page, size, q });
  });

  app.get<{ Params: { id: string } }>("/api/task-archives/:id", (req) =>
    getTaskArchive(app.db, parseID(req.params.id)),
  );

  app.delete<{ Params: { id: string } }>("/api/task-archives/:id", (req) =>
    deleteTaskArchive(app.db, parseID(req.params.id), app.dataDir),
  );

  app.post<{ Params: { id: string } }>("/api/tasks/:id/archive", async (req) =>
    (await archiveTasks(app.db, [parseID(req.params.id)], app.dataDir))[0],
  );

  app.post<{ Body: { task_ids?: unknown } }>("/api/tasks/archive/batch", async (req) => {
    const archives = await archiveTasks(app.db, parseBatch(req.body?.task_ids), app.dataDir);
    return { items: archives.map(row => ({ id: String(row.task_id), archive_id: row.id, ok: true, queued: false })) };
  });

  app.post<{ Params: { id: string } }>("/api/task-archives/:id/restore", async (req) =>
    (await restoreTaskArchives(app.db, [parseID(req.params.id)], app.dataDir))[0],
  );

  app.post<{ Body: { archive_ids?: unknown } }>("/api/task-archives/restore/batch", async (req) => {
    const archives = await restoreTaskArchives(app.db, parseBatch(req.body?.archive_ids), app.dataDir);
    return { items: archives.map(row => ({ id: String(row.id), archive_id: row.id, ok: true, queued: false })) };
  });

  app.post<{ Params: { id: string } }>("/api/task-archives/:id/cleanup", async (req) => {
    const id = parseID(req.params.id);
    await finishWorkspaceArchiveCleanup(app.db, id, app.dataDir);
    return getTaskArchive(app.db, id);
  });
}
