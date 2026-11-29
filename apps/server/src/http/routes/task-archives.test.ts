import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDatabase } from "../../db/index.js";
import { Coordinator } from "../../engine/coordinator.js";
import type { Engine } from "../../engine/engine.js";
import { buildApp } from "../app.js";
import { signJWT } from "../auth.js";

const dsn = process.env.TEST_TASK_ARCHIVES_DSN;
test("task archive and rollback through the authenticated application", { skip: !dsn && "requires isolated PostgreSQL" }, async t => {
  assert.match(new URL(dsn!).pathname, /^\/test_[a-z0-9_]+$/);
  process.env.SERIES_PG_DSN = dsn;
  const db = await openDatabase();
  t.after(() => db.close());
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "fate-archives-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const secret = "task-archives-test-only";
  const engine = {
    admitTask: () => assert.fail("Archive or rollback requested task admission"),
    stop: () => assert.fail("Archive or rollback requested task stop"),
  } as unknown as Engine;
  const app = buildApp({ db, engine, jwtKey: secret, version: "test", startedAt: Date.now(), dataDir, skillsRoot: dataDir });
  t.after(() => app.close());
  const headers = { "x-series-token": signJWT(secret) };
  const request = async (method: "GET" | "POST" | "DELETE", url: string, status = 200, payload?: object) => {
    const res = await app.inject({ method, url, headers, payload });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  };
  const fixture = async (name: string, status = "running", paused = true) => {
    const { rows } = await db.query<{id: string; exploration_id: string}>(`WITH e AS (
      INSERT INTO explorations (description,goal) VALUES ($1,'fixture') RETURNING id
    ) INSERT INTO tasks (name,description,goal,exploration_id,status,paused)
      SELECT $1,$1,'fixture',id,$2,$3 FROM e RETURNING id,exploration_id`, [name, status, paused]);
    return rows[0]!;
  };
  const archive = (task: { id: string }, status = 200) => request("POST", `/api/tasks/${task.id}/archive`, status);
  const restore = (id: number, status = 200) => request("POST", `/api/task-archives/${id}/restore`, status);

  await t.test("rollback preserves task identity, pause state, workspace, and history", async t => {
    const task = await fixture("字面量_100%");
    const work = path.join(dataDir, "tasks", task.id);
    await mkdir(work, { recursive: true });
    const original = "original\n".repeat(20_000);
    const temp = path.join(work, ".tmp");
    await mkdir(temp);
    await writeFile(path.join(temp, "临时文件.txt"), original);
    await db.exploration(Number(task.exploration_id)).appendActivity({
      worker: "system", kind: "status", summary: "original",
    });
    await db.platform().setSetting("active_task", task.id);
    assert.equal((await app.inject({ method: "POST", url: `/api/tasks/${task.id}/archive` })).statusCode, 401);

    const [first, duplicate] = await Promise.all([archive(task), archive(task)]);
    assert.equal(first.id, duplicate.id);
    assert.equal(first.original_status, "paused");
    assert.equal(first.restorable, true);
    const listing = await request("GET", "/api/task-archives?page=99&size=1&q=%5F100%25");
    assert.equal(listing.page, 1);
    assert.deepEqual(listing.items.map((row: { id: number }) => row.id), [first.id]);
    const compressed = listing.items[0];
    assert.equal(compressed.phase, "workspace_compressed");
    assert.equal(compressed.original_size, Buffer.byteLength(original));
    assert.ok(compressed.compressed_size > 0 && compressed.compressed_size < compressed.original_size / 10);
    t.diagnostic(`Fixture file bytes: ${compressed.original_size} -> ${compressed.compressed_size}`);
    assert.equal(compressed.data_counts.workspace_files, 1);
    await assert.rejects(access(work), { code: "ENOENT" });
    assert.equal((await request("GET", `/api/task-archives/${first.id}`)).task_id, Number(task.id));
    assert.equal((await request("GET", "/api/tasks")).tasks.length, 0);
    assert.equal((await request("GET", "/api/tasks?page=1")).tasks.length, 0);
    assert.equal((await request("GET", "/api/tasks/summary")).total, 0);
    assert.equal(await db.platform().getSetting("active_task"), null);
    await request("GET", `/api/tasks/${task.id}`, 404);
    await request("GET", `/api/tasks/${task.id}/files`, 404);
    await request("DELETE", `/api/tasks/${task.id}`, 404);
    const coordination = new Coordinator(db, 1);
    assert.equal(await coordination.acquire(Number(task.id)), undefined);
    await assert.rejects(db.transaction(tx => coordination.admit(tx, Number(task.id))), { statusCode: 404 });
    await assert.rejects(db.tasks().createTaskWithOptions("copy", "fixture", { sourceTaskIDs: [Number(task.id)] }), /not found/);

    assert.equal((await restore(first.id)).restorable, false);
    await restore(first.id, 404);
    const restored = await request("GET", `/api/tasks/${task.id}`);
    assert.equal(restored.id, task.id);
    assert.equal(restored.status, "paused");
    assert.equal(await readFile(path.join(temp, "临时文件.txt"), "utf8"), original);
    const history = await db.query("SELECT summary FROM activity WHERE exploration_id=$1", [task.exploration_id]);
    assert.deepEqual(history.rows.map(row => row.summary), ["original"]);
  });

  await t.test("corrupt packages and conflicting destinations keep the archive recoverable", async () => {
    const task = await fixture("corruption");
    const work = path.join(dataDir, "tasks", task.id);
    await mkdir(work);
    const content = "Keep the original text.\n".repeat(10_000);
    await writeFile(path.join(work, "test.txt"), content);
    const archived = await archive(task);
    const { rows: [row] } = await db.query("SELECT archive_path FROM task_archives WHERE id=$1", [archived.id]);
    const bundleDir = path.join(dataDir, "tasks", ".fate-archives", row!.archive_path);
    const file = path.join(bundleDir, "workspace.tar.gz");
    const valid = await readFile(file);
    await writeFile(file, "invalid archive");
    await restore(archived.id, 409);
    await assert.rejects(access(work), { code: "ENOENT" });
    assert.equal((await request("GET", `/api/task-archives/${archived.id}`)).restorable, true);
    await writeFile(file, valid);
    await mkdir(work);
    await writeFile(path.join(work, "test.txt"), "unexpected");
    await restore(archived.id, 409);
    assert.equal(await readFile(path.join(work, "test.txt"), "utf8"), "unexpected");
    await rm(work, { recursive: true });
    await restore(archived.id);
    assert.equal(await readFile(path.join(work, "test.txt"), "utf8"), content);
    await assert.rejects(access(bundleDir), { code: "ENOENT" });
  });

  await t.test("failed batch changes no tasks and source dependencies can be moved together", async () => {
    const source = await fixture("source", "failed", false);
    const child = await fixture("child");
    for (const id of [source.id, child.id]) {
      const work = path.join(dataDir, "tasks", id);
      await mkdir(work);
      await writeFile(path.join(work, "test.txt"), "document data\n".repeat(20_000));
    }
    await db.query("INSERT INTO task_relations(task_id,source_task_id) VALUES ($1,$2)", [child.id, source.id]);
    await archive(source, 409);
    const batch = (task_ids: string[], status = 200) => request("POST", "/api/tasks/archive/batch", status, { task_ids });
    await db.query(`INSERT INTO engine_task_leases(task_id,owner,token,expires_at)
      VALUES ($1,'test','test',now()+interval '15 minutes')`, [child.id]);
    await batch([source.id, child.id], 409);
    await request("GET", `/api/tasks/${source.id}`);
    await db.query("DELETE FROM engine_task_leases WHERE task_id=$1", [child.id]);
    await db.query("INSERT INTO runtime_task_commands(task_id,command) VALUES ($1,'pause')", [child.id]);
    await batch([source.id, child.id], 409);
    await db.query("DELETE FROM runtime_task_commands WHERE task_id=$1", [child.id]);
    const { items } = await batch([source.id, child.id]);
    assert.equal(items.length, 2);
    const [sourceArchive, childArchive] = items.map((item: { archive_id: number }) => item.archive_id);
    await restore(childArchive, 409);
    const { rows: [childRow] } = await db.query("SELECT archive_path FROM task_archives WHERE id=$1", [childArchive]);
    const childPackage = path.join(dataDir, "tasks", ".fate-archives", childRow!.archive_path, "workspace.tar.gz");
    const valid = await readFile(childPackage);
    await writeFile(childPackage, "corrupt");
    await request("POST", "/api/task-archives/restore/batch", 409, { archive_ids: [childArchive, sourceArchive] });
    await assert.rejects(access(path.join(dataDir, "tasks", source.id)), { code: "ENOENT" });
    await writeFile(childPackage, valid);
    await request("POST", "/api/task-archives/restore/batch", 200, { archive_ids: [childArchive, sourceArchive] });
    const restored = await request("GET", `/api/tasks/${child.id}`);
    assert.deepEqual(restored.source_task_ids, [source.id]);
    assert.equal(restored.status, "paused");
  });

  await t.test("workspaces too small to benefit keep their original contents", async () => {
    const task = await fixture("tiny");
    const work = path.join(dataDir, "tasks", task.id);
    await mkdir(work);
    const file = path.join(work, "tiny.txt");
    await writeFile(file, "a");
    const archived = await archive(task);
    assert.equal(archived.phase, "retained");
    assert.equal(await readFile(file, "utf8"), "a");
    await restore(archived.id);
    assert.equal(await readFile(file, "utf8"), "a");
  });

  await t.test("legacy packages are listed without changing or importing them", async () => {
    const task = await fixture("legacy");
    await db.query("UPDATE tasks SET archived_at=now() WHERE id=$1", [task.id]);
    const { rows } = await db.query(`INSERT INTO task_archives(task_id,state,archive_path,task_name)
      VALUES ($1,'ready','legacy.tar.zst','legacy') RETURNING id`, [task.id]);
    const legacyID = Number(rows[0]!.id);
    const result = await request("GET", "/api/task-archives?q=legacy");
    assert.equal(result.items[0].restorable, false);
    await restore(legacyID, 409);
    await archive(task, 409);
    assert.equal((await db.query("SELECT archive_path FROM task_archives WHERE id=$1", [legacyID])).rows[0]?.archive_path, "legacy.tar.zst");
  });
});
