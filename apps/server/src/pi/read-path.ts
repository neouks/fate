// The same resolver used by PI read, including Unicode filename variants.
export const { resolveReadPath } = (await import(
  new URL('./core/tools/path-utils.js', import.meta.resolve('@earendil-works/pi-coding-agent')).href
)) as { resolveReadPath: (file: string, cwd: string) => string };
