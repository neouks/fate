import { open, statfs } from 'node:fs/promises';
import path from 'node:path';
import { ExportError, confirmationBytes } from './task-log-export.js';

export const exportBudget = 8 * confirmationBytes;
const reserve = 512 * 1024 ** 2;

export async function writeVolumes(directory: string, chunks: AsyncIterable<Buffer>, budget: number,
  report: (bytes: number) => void, volumeSize = confirmationBytes) {
  const parts: number[] = [];
  let handle, total = 0, checkAt = 0;
  try {
    for await (const chunk of chunks) {
      if (total + chunk.length > budget) throw new ExportError('导出缓存达到 8 GiB 上限，请清理已生成的包或分类型导出');
      if (total >= checkAt) {
        const fs = await statfs(directory);
        if (fs.bavail * fs.bsize < reserve + 16 * 1024 ** 2) throw new ExportError('服务器可用空间不足，需保留 512 MiB 空闲空间');
        checkAt = total + 16 * 1024 ** 2;
      }
      let offset = 0;
      while (offset < chunk.length) {
        if (!handle) {
          parts.push(0);
          handle = await open(path.join(directory, String(parts.length)), 'wx', 0o600);
        }
        const index = parts.length - 1;
        const { bytesWritten } = await handle.write(chunk, offset, Math.min(volumeSize - parts[index]!, chunk.length - offset));
        if (!bytesWritten) throw new ExportError('导出文件写入失败');
        parts[index] = parts[index]! + bytesWritten;
        offset += bytesWritten;
        total += bytesWritten;
        if (parts[index] === volumeSize) { await handle.close(); handle = undefined; }
      }
      report(total);
    }
    return parts;
  } finally { await handle?.close(); }
}
