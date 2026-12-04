import path from 'node:path';

export function isWindowsFileName(name: string): boolean {
  if (!name || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name)) return false;
  const stem = name.split('.', 1)[0]!.trimEnd();
  return !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i.test(stem);
}

export function sameNativePath(left: string, right: string, platform = process.platform) {
  if (platform === 'win32') {
    const normalized = (value: string) => path.win32.toNamespacedPath(path.win32.normalize(value)).toLowerCase();
    return normalized(left) === normalized(right);
  }
  return left === right;
}
