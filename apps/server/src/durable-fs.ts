import { open } from "node:fs/promises";
import path from "node:path";

export async function syncDirectory(directory: string): Promise<void> {
  // Windows does not support fsync on directory handles.
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function syncCreatedDirectoryParents(directory: string, created: string | undefined): Promise<void> {
  if (!created || process.platform === "win32") return;
  const stop = path.dirname(path.resolve(created));
  let parent = path.dirname(path.resolve(directory));
  for (;;) {
    await syncDirectory(parent);
    if (parent === stop) return;
    const next = path.dirname(parent);
    if (next === parent) return;
    parent = next;
  }
}
