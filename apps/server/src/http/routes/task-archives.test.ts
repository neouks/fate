import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { openDatabase } from "../../db/index.js";
import { registerTaskArchiveRoutes } from "./task-archives.js";

const testDSN = process.env.FATE_ARCHIVE_TEST_DSN;

test("archived tasks can be deleted directly and interrupted file cleanup can be retried", {
  skip: !testDSN,
  timeout: 30_000,
}, async (t) => {
  process.env.FATE_PG_DSN = testDSN;
  const db = await openDatabase();
  const dataDir = await mkdtemp(join(tmpdir(), "fate-archive-test-"));
  const app = Fastify();
  app.decorate("db", db);
  app.decorate("dataDir", dataDir);
  registerTaskArchiveRoutes(app);
  t.after(async () => {
    await app.close();
    await db.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const createTask = async (source?: number) => db.transaction(async tx => {
    const exp = await tx.createExploration("Archive deletion fixture", "Fixture");
    const task = Number((await tx.query(
      "INSERT INTO tasks(description,goal,exploration_id,paused) VALUES ('Fixture','Fixture',$1,true) RETURNING id", [exp],
    )).rows[0]!.id);
    if (source) await tx.query("INSERT INTO task_relations(task_id,source_task_id) VALUES ($1,$2)", [task, source]);
    return task;
  });
  const archiveTask = async (task: number) => {
    const response = await app.inject({ method: "POST", url: `/api/tasks/${task}/archive` });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ id: number; phase: string; deletable: boolean }>();
  };
  const archivePath = (id: number) => `/api/task-archives/${id}`;
  const deleteArchive = (id: number) => app.inject({ method: "DELETE", url: archivePath(id) });

  const source = await createTask();
  const dependent = await createTask(source);
  const workspace = join(dataDir, "tasks", String(source));
  const retainedWorkspace = join(dataDir, "tasks", String(dependent));
  await mkdir(workspace, { recursive: true });
  await mkdir(retainedWorkspace);
  await writeFile(join(workspace, "fixture.txt"), Buffer.alloc(256 * 1024, 65));
  await writeFile(join(retainedWorkspace, "fixture.txt"), "a");
  const dependentArchive = await archiveTask(dependent);
  const sourceArchive = await archiveTask(source);
  assert.equal(dependentArchive.phase, "retained");
  assert.equal(sourceArchive.phase, "workspace_compressed");
  assert.equal(sourceArchive.deletable, true);
  const bundleName = (await db.query("SELECT archive_path FROM task_archives WHERE id=$1", [sourceArchive.id])).rows[0]!.archive_path;
  const bundle = join(dataDir, "tasks", ".fate-archives", bundleName);
  assert.equal((await deleteArchive(sourceArchive.id)).statusCode, 409);
  assert.equal((await stat(bundle)).isDirectory(), true);
  assert.equal((await deleteArchive(dependentArchive.id)).statusCode, 200);
  await assert.rejects(stat(retainedWorkspace), { code: "ENOENT" });

  // Simulate a workspace validation failure after the deletion intent commits.
  await writeFile(workspace, "This is a file rather than a directory");
  assert.equal((await deleteArchive(sourceArchive.id)).statusCode, 409);
  const failed = (await app.inject(archivePath(sourceArchive.id))).json();
  assert.equal(failed.state, "delete_failed");
  assert.equal(failed.restorable, false);
  assert.equal(failed.deletable, true);
  assert.equal((await app.inject({ method: "POST", url: archivePath(sourceArchive.id) + "/restore" })).statusCode, 409);
  assert.equal((await stat(bundle)).isDirectory(), true);

  await rm(workspace);
  const deleted = await deleteArchive(sourceArchive.id);
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual(deleted.json(), { deleted: true, archive_id: sourceArchive.id, task_id: source });
  assert.equal((await app.inject(archivePath(sourceArchive.id))).statusCode, 404);
  assert.equal((await deleteArchive(sourceArchive.id)).statusCode, 404);
  assert.equal((await app.inject("/api/task-archives?page=2&size=1")).json().total, 0);
  assert.equal((await db.query("SELECT deleted_at IS NOT NULL AS deleted FROM tasks WHERE id=$1", [source])).rows[0]!.deleted, true);
  await assert.rejects(stat(bundle), { code: "ENOENT" });
});
