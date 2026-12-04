import path from 'node:path';

export function sameNativePath(left: string, right: string, platform = process.platform) {
  if (platform === 'win32') {
    const normalized = (value: string) => path.win32.toNamespacedPath(path.win32.normalize(value)).toLowerCase();
    return normalized(left) === normalized(right);
  }
  return left === right;
}
