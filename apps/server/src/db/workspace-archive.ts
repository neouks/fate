import { createHash, randomUUID } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { create, extract, list } from "tar";

const PACKAGE = "workspace.tar.gz";
const BUNDLE_NAME = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export interface WorkspacePackage {
  bundle: string;
  sha256: string;
  fingerprint: string;
  originalSize: number;
  compressedSize: number;
  files: number;
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function directory(path: string, make = false) {
  if (make) await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const stat = await statIfPresent(path);
  if (stat && !stat.isDirectory()) throw new Error("任务工作区或归档目录不是普通目录");
  return Boolean(stat);
}

function safeRelative(path: string) {
  return path && !/[\\:\x00-\x1f]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}

async function sha256(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function allocatedBytes(stat: Stats) {
  return typeof stat.blocks === "number" && stat.blocks > 0 ? stat.blocks * 512 : stat.size;
}

async function syncPath(path: string, isDirectory: boolean) {
  if (isDirectory && process.platform === "win32") return;
  const handle = await open(path, process.platform === "win32" ? "r+" : "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

type Entries = Map<string, [kind: "directory" | "file", bytes: number, digest: string]>;

function fingerprint(entries: Entries) {
  const hash = createHash("sha256");
  for (const name of [...entries.keys()].sort()) hash.update(JSON.stringify([name, entries.get(name)]) + "\n");
  return hash.digest("hex");
}

async function workspaceContents(root: string, sync = false) {
  const entries: Entries = new Map();
  let bytes = 0;
  let files = 0;
  let allocated = 0;
  async function walk(relative: string) {
    const fullPath = join(root, relative);
    const stat = await lstat(fullPath);
    if (stat.isDirectory()) {
      if (relative) entries.set(relative, ["directory", 0, ""]);
      for (const name of await readdir(fullPath)) {
        const child = relative ? relative + "/" + name : name;
        if (!safeRelative(child)) throw new Error("工作区包含无法归档的文件名");
        await walk(child);
      }
      if (sync) await syncPath(fullPath, true);
    } else {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("工作区包含链接或特殊文件，原目录已保留");
      entries.set(relative, ["file", stat.size, await sha256(fullPath)]);
      bytes += stat.size;
      allocated += allocatedBytes(stat);
      files++;
      if (sync) await syncPath(fullPath, false);
    }
  }
  await walk("");
  return { fingerprint: fingerprint(entries), bytes, files, allocated };
}

async function verifyContents(file: string, expected: string) {
  const entries: Entries = new Map();
  const seen = new Set<string>();
  let invalid = false;
  await list({
    file,
    strict: true,
    onReadEntry(entry) {
      const name = entry.path.replace(/^\.\//, "").replace(/\/$/, "");
      if ((entry.path === "./" || entry.path === ".") && entry.type === "Directory") return;
      if (!safeRelative(name) || seen.has(name)) {
        invalid = true;
        return;
      }
      seen.add(name);
      if (entry.type === "Directory") {
        entries.set(name, ["directory", 0, ""]);
      } else if (entry.type === "File") {
        const digest = createHash("sha256");
        entry.on("data", chunk => digest.update(chunk));
        entry.on("end", () => entries.set(name, ["file", entry.size, digest.digest("hex")]));
      } else {
        invalid = true;
      }
    },
  });
  if (invalid || fingerprint(entries) !== expected) throw new Error("归档包内容校验失败");
}

async function store(dataDir: string) {
  const tasks = join(dataDir, "tasks");
  await directory(tasks, true);
  const root = join(tasks, ".fate-archives");
  await directory(root, true);
  return root;
}

async function bundleDirectory(dataDir: string, bundle: string) {
  if (!BUNDLE_NAME.test(bundle)) throw new Error("归档包引用无效");
  const dir = join(await store(dataDir), bundle);
  if (!await directory(dir)) throw new Error("找不到任务文件归档包");
  return dir;
}

export async function compressWorkspace(dataDir: string, taskID: number): Promise<WorkspacePackage | undefined> {
  const source = join(dataDir, "tasks", String(taskID));
  await directory(join(dataDir, "tasks"));
  if (!await directory(source)) return;
  const snapshot = await workspaceContents(source);
  if (!snapshot.bytes) return;
  const bundle = randomUUID();
  const dir = join(await store(dataDir), bundle);
  await mkdir(dir, { mode: 0o700 });
  const file = join(dir, PACKAGE);
  let keep = false;
  try {
    await create({ cwd: source, file, gzip: { level: 6 }, strict: true, portable: true }, ["."]);
    const packed = await lstat(file);
    if (packed.size >= snapshot.bytes || (snapshot.allocated > 0 && allocatedBytes(packed) >= snapshot.allocated)) return;
    await verifyContents(file, snapshot.fingerprint);
    const checksum = await sha256(file);
    await syncPath(file, false);
    await syncPath(dir, true);
    await syncPath(join(dataDir, "tasks", ".fate-archives"), true);
    await syncPath(join(dataDir, "tasks"), true);
    keep = true;
    return {
      bundle, sha256: checksum, fingerprint: snapshot.fingerprint,
      originalSize: snapshot.bytes, compressedSize: packed.size, files: snapshot.files,
    };
  } finally {
    if (!keep) await rm(dir, { recursive: true, force: true });
  }
}

async function verifiedPackage(dataDir: string, bundle: string, checksum: string) {
  const dir = await bundleDirectory(dataDir, bundle);
  const file = join(dir, PACKAGE);
  const stat = await statIfPresent(file);
  if (!stat?.isFile() || stat.nlink !== 1 || await sha256(file) !== checksum) {
    throw new Error("任务文件归档包缺失或校验失败");
  }
  return { dir, file };
}

export async function pruneWorkspace(dataDir: string, taskID: number, bundle: string, checksum: string, expected: string) {
  const { dir } = await verifiedPackage(dataDir, bundle, checksum);
  const source = join(dataDir, "tasks", String(taskID));
  const retired = join(dir, "original");
  if (await directory(source)) {
    if (await directory(retired) || (await workspaceContents(source)).fingerprint !== expected) {
      throw new Error("当前工作区已变化，已保留原文件");
    }
    await rename(source, retired);
    await syncPath(dir, true);
    await syncPath(join(dataDir, "tasks"), true);
  }
  // The verified archive and database record already exist, even if removal is interrupted.
  await rm(retired, { recursive: true, force: true });
}

export async function stageWorkspaceRestore(dataDir: string, taskID: number, bundle: string, checksum: string, expected: string) {
  const { dir, file } = await verifiedPackage(dataDir, bundle, checksum);
  const target = join(dataDir, "tasks", String(taskID));
  if (await directory(target)) {
    if ((await workspaceContents(target, true)).fingerprint !== expected) {
      throw new Error("工作区已有不同的文件，未覆盖现有内容");
    }
    await syncPath(join(dataDir, "tasks"), true);
    return;
  }
  const staging = join(dir, "restore-" + randomUUID());
  await mkdir(staging, { mode: 0o700 });
  try {
    await extract({ file, cwd: staging, strict: true, chmod: true, preserveOwner: false });
    if ((await workspaceContents(staging, true)).fingerprint !== expected) throw new Error("解压后的工作区校验失败");
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return {
    async publish() {
      if (await statIfPresent(target)) throw new Error("还原期间目标目录已出现，未覆盖现有内容");
      await rename(staging, target);
      await syncPath(join(dataDir, "tasks"), true);
    },
    async discard() {
      await rm(staging, { recursive: true, force: true });
    },
  };
}

export async function removeWorkspacePackage(dataDir: string, bundle: string) {
  await rm(await bundleDirectory(dataDir, bundle), { recursive: true });
}

export async function removeArchivedWorkspace(dataDir: string, taskID: number, bundle: string) {
  const tasks = join(dataDir, "tasks");
  if (!await directory(tasks)) return;
  const workspace = join(tasks, String(taskID));
  const hasWorkspace = await directory(workspace);
  const archiveRoot = join(tasks, ".fate-archives");
  if (bundle) {
    if (!BUNDLE_NAME.test(bundle)) throw new Error("归档包引用无效");
    if (await directory(archiveRoot)) {
      const packagePath = join(archiveRoot, bundle);
      if (await directory(packagePath)) await rm(packagePath, { recursive: true, force: true });
    }
  }
  if (hasWorkspace) await rm(workspace, { recursive: true, force: true });
}
