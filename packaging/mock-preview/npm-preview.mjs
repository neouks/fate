import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { servePreview, validPort } from './serve.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const web = join(root, 'web');
const site = join(root, 'artifacts', 'mock-preview', 'site');
const buildFiles = ['package.json', 'package-lock.json', 'next.config.mjs', 'tsconfig.json', 'postcss.config.mjs'];
const command = process.argv[2];

function checkNode() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    throw new Error('需要 Node.js 22.19 或更新版本（包含 npm）。');
  }
}

async function run(script, args, cwd, env) {
  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env, stdio: 'inherit' });
    child.once('error', rejectRun);
    child.once('exit', (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${basename(script)} 退出：${signal ?? code}`));
    });
  });
}

async function build() {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('请通过 npm run build:mock 或 npm run preview:mock 执行。');
  const temporary = await mkdtemp(join(tmpdir(), 'fate-mock-'));
  const outputDir = dirname(site);
  const incoming = join(outputDir, `.site-new-${process.pid}`);
  const backup = join(outputDir, `.site-backup-${process.pid}`);
  let backupExists = false;
  try {
    for (const file of buildFiles) await cp(join(web, file), join(temporary, file));
    for (const folder of ['src', 'public']) await cp(join(web, folder), join(temporary, folder), { recursive: true });
    const env = { ...process.env, HUSKY: '0', NEXT_EXPORT: '1', NEXT_PUBLIC_MOCK: '1', NEXT_TELEMETRY_DISABLED: '1' };
    delete env.NEXT_DIST_DIR;
    delete env.NEXT_PUBLIC_SSE_BASE;
    delete env.NODE_ENV;
    console.log('正在安装前端依赖...');
    await run(npm, ['ci', '--include=dev', '--no-audit', '--no-fund'], temporary, env);
    console.log('正在编译 Mock 界面...');
    await run(join(temporary, 'node_modules', 'next', 'dist', 'bin', 'next'), ['build', '--webpack'], temporary, env);
    await stat(join(temporary, 'out', 'dashboard', 'index.html'));

    await mkdir(outputDir, { recursive: true });
    await cp(join(temporary, 'out'), incoming, { recursive: true });
    try {
      await stat(site);
      await rename(site, backup);
      backupExists = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await rename(incoming, site);
    } catch (error) {
      if (backupExists) {
        await rename(backup, site);
        backupExists = false;
      }
      throw error;
    }
    if (backupExists) {
      await rm(backup, { recursive: true, force: true });
      backupExists = false;
    }
    console.log(`编译完成：${site}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await rm(incoming, { recursive: true, force: true });
    if (backupExists) console.error(`原预览文件保留在 ${backup}`);
  }
}

function requestedPort(args) {
  if (args.length === 0) return null;
  let value;
  if (args.length === 2 && args[0] === '--port') value = args[1];
  else if (args.length === 1 && args[0].startsWith('--port=')) value = args[0].slice(7);
  else throw new Error('用法：npm run start:mock -- --port 8090');
  if (!validPort(value)) throw new RangeError('端口必须是 1-65535 之间的整数。');
  return Number(value);
}

async function start(args) {
  try {
    await stat(join(site, 'dashboard', 'index.html'));
  } catch {
    throw new Error('尚未编译 Mock 预览，请先运行 npm run build:mock。');
  }
  const explicitPort = requestedPort(args);
  const prompt = process.stdin.isTTY && explicitPort === null
    ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  try {
    while (true) {
      const answer = prompt ? await prompt.question('预览端口 [8789]：') : null;
      const value = explicitPort ?? (answer?.trim() || 8789);
      if (!validPort(value)) {
        console.error('端口必须是 1-65535 之间的整数。');
        continue;
      }
      try {
        await servePreview({ site, port: Number(value) });
        return;
      } catch (error) {
        if (error.code !== 'EADDRINUSE' || !prompt) throw error;
        console.error(`端口 ${value} 已被占用，请选择其他端口。`);
      }
    }
  } finally {
    prompt?.close();
  }
}

try {
  checkNode();
  if (command === 'build') await build();
  else if (command === 'start') await start(process.argv.slice(3));
  else if (command === 'preview') {
    await build();
    await start(process.argv.slice(3));
  } else throw new Error('用法：npm run build:mock | start:mock | preview:mock');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
