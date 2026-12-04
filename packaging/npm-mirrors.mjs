import { cp, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const mirrors = new URL('./mirrors.txt', import.meta.url);
const standardRegistries = new Set(['registry.npmjs.org', 'registry.npmmirror.com']);

function registryURL(source) {
  const url = new URL(source);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

export async function npmRegistries() {
  const sources = (await readFile(mirrors, 'utf8')).split(/\r?\n/)
    .filter(line => line.startsWith('npm ')).map(line => line.slice(4));
  const preferred = process.env.FATE_NPM_REGISTRY?.trim();
  if (preferred) sources.unshift(preferred);
  return [...new Set(sources.map(source => registryURL(source).href))];
}

/** npm's registry host replacement drops path prefixes such as /repository/npm/. */
export async function installFromRegistry(cwd, registry, install) {
  const base = registryURL(registry);
  if (base.pathname === '/') {
    await install(cwd, 'always');
    return;
  }

  const temp = await mkdtemp(join(cwd, '.npm-mirror-'));
  let keepBackup = false;
  // Let npm keep the rewritten URLs for this attempt. Keep the source lockfile
  // and its integrity entries intact, and only publish a completed install.
  try {
    await cp(join(cwd, 'package.json'), join(temp, 'package.json'));
    const lockfile = JSON.parse(await readFile(join(cwd, 'package-lock.json'), 'utf8'));
    for (const entry of Object.values(lockfile.packages)) {
      if (!/^https?:\/\//i.test(entry.resolved ?? '')) continue;
      const source = new URL(entry.resolved);
      if (!standardRegistries.has(source.host)) continue;
      entry.resolved = new URL(source.pathname.slice(1) + source.search, base).href;
    }
    await writeFile(join(temp, 'package-lock.json'), JSON.stringify(lockfile));
    await install(temp, 'never');

    const modules = join(cwd, 'node_modules');
    const backup = join(temp, 'old-node_modules');
    let hadModules = false;
    try {
      await rename(modules, backup);
      hadModules = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await rename(join(temp, 'node_modules'), modules);
    } catch (error) {
      if (hadModules) {
        try {
          await rename(backup, modules);
        } catch {
          keepBackup = true;
          throw new Error(`恢复原有依赖失败，原有依赖保存在 ${backup}`, { cause: error });
        }
      }
      throw error;
    }
  } finally {
    if (!keepBackup) await rm(temp, { recursive: true, force: true });
  }
}
