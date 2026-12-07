import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncCreatedDirectoryParents, syncDirectory } from "./durable-fs.js";

test("directory durability boundary works on the current platform", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "fate-directory-sync-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "record.jsonl"), "{}\n");
  await assert.doesNotReject(syncDirectory(directory));
});

test("created directory parents sync without relying on mkdir path spelling", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fate-directory-parents-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "parent", "child");
  const created = await mkdir(directory, { recursive: true });
  await assert.doesNotReject(syncCreatedDirectoryParents(directory, created));
  await assert.doesNotReject(syncCreatedDirectoryParents(directory, created ? `${created}${path.sep}.` : undefined));
});
