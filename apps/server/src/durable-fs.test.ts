import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncDirectory } from "./durable-fs.js";

test("directory durability boundary works on the current platform", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "fate-directory-sync-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "record.jsonl"), "{}\n");
  await assert.doesNotReject(syncDirectory(directory));
});
