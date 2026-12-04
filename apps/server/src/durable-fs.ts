import { open } from "node:fs/promises";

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
