import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(process.env.FATE_ROOT || path.dirname(fileURLToPath(import.meta.url)));
const configPath = path.resolve(root, (process.env.FATE_CONFIG ?? process.env.SERIES_CONFIG) || 'config.json');
const minimumNode = [22, 19, 0];

function nodeSupported() {
  const current = process.versions.node.split('.').map(Number);
  for (let i = 0; i < minimumNode.length; i++) {
    if (current[i] > minimumNode[i]) return true;
    if (current[i] < minimumNode[i]) return false;
  }
  return true;
}

async function run(command, args, cwd, extraEnv, waitLabel) {
  const started = Date.now();
  const timer = setInterval(() => {
    console.log(`${waitLabel}，已等待 ${Math.floor((Date.now() - started) / 1000)} 秒…`);
  }, 10000);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd, env: { ...process.env, ...extraEnv }, stdio: 'inherit' });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`${path.basename(command)} 退出：${signal ?? code}`));
      });
    });
  } finally {
    clearInterval(timer);
  }
}

function packageManager(name, args, cwd, extraEnv, waitLabel) {
  if (process.platform !== 'win32') return run(name, args, cwd, extraEnv, waitLabel);
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', `${name}-cli.js`);
  if (!existsSync(cli)) throw new Error(`Bundled Node.js is missing npm CLI: ${cli}`);
  return run(process.execPath, [cli, ...args], cwd, extraEnv, waitLabel);
}

async function installDependencies(name, args, cwd, options = {}) {
  const { installFromRegistry, npmRegistries } = await import(pathToFileURL(path.join(root, 'packaging', 'npm-mirrors.mjs')).href);
  const sources = await npmRegistries();
  for (const [index, registry] of sources.entries()) {
    const env = {
      ...options,
      npm_config_registry: registry,
      npm_config_replace_registry_host: 'always',
      npm_config_fetch_retries: '1',
      npm_config_fetch_timeout: '15000',
      npm_config_loglevel: 'http',
    };
    const source = new URL(registry);
    console.log(`正在安装依赖（${source.host}${source.pathname}）…`);
    try {
      if (name === 'npm') {
        await installFromRegistry(cwd, registry, (installDir, replaceHost) =>
          packageManager(name, args, installDir, { ...env, npm_config_replace_registry_host: replaceHost }, '依赖安装进行中'));
      } else {
        await packageManager(name, args, cwd, env, '依赖安装进行中');
      }
      return env;
    } catch (error) {
      if (index === sources.length - 1) throw error;
      console.error('当前 npm 源安装失败，尝试下一来源。');
    }
  }
}

function installServer(release = false) {
  return installDependencies('npx', ['--yes', 'pnpm@12.14.0', 'install', '--frozen-lockfile',
    '--reporter=append-only', ...(release ? ['--prod', '--node-linker=hoisted'] : []),
    '--filter', '@fate/server...'], root);
}

async function build() {
  const registry = await installServer();
  console.log('正在编译后端…');
  await packageManager('npx', ['--yes', 'pnpm@12.14.0', '--dir', 'apps/server', 'build'], root, registry, '后端编译进行中');
  await installDependencies('npm', ['ci', '--no-audit', '--no-fund', '--foreground-scripts'],
    path.join(root, 'web'), { HUSKY: '0' });
  // Set export mode through the environment: POSIX VAR=value syntax fails in cmd.exe.
  console.log('正在编译前端…');
  await packageManager('npm', ['run', 'build'], path.join(root, 'web'), {
    NEXT_EXPORT: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_MOCK: '0',
  }, '前端编译进行中');
  if (!existsSync(path.join(root, 'apps/server/dist/index.js')) ||
      !existsSync(path.join(root, 'web/out/index.html'))) {
    throw new Error('Build finished without server or web output');
  }
}

function port(value, name) {
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1 || result > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return result;
}

function readConfig() {
  if (!existsSync(configPath)) {
    if (configPath === path.join(root, 'config.json')) {
      copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'config.example.json'), configPath);
      console.error(`Created ${configPath}. Set its PostgreSQL credentials, then run the launcher again.`);
    }
    if (!(process.env.FATE_PG_DSN ?? process.env.SERIES_PG_DSN)) process.exit(2);
  }
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
  if (!(process.env.FATE_PG_DSN ?? process.env.SERIES_PG_DSN) && config.database?.password === 'replace-with-your-password') {
    throw new Error(`Set database.password in ${configPath}, or set FATE_PG_DSN`);
  }
  if (!(process.env.FATE_PG_DSN ?? process.env.SERIES_PG_DSN) && !config.database) {
    throw new Error(`Set database in ${configPath}, or set FATE_PG_DSN`);
  }
  const host = process.env.FATE_BIND || config.server?.host || '127.0.0.1';
  if (!/^[a-zA-Z0-9.-]+$/.test(host)) throw new Error('server.host must be an IPv4 address or hostname');
  return {
    host,
    httpPort: port(process.env.FATE_PORT || config.server?.port || 8787, 'server.port'),
  };
}

async function start(config = readConfig()) {
  if (!existsSync(path.join(root, 'apps/server/dist/index.js')) ||
      !existsSync(path.join(root, 'web/out/index.html'))) {
    throw new Error('Build output is missing. Run the build script first.');
  }
  await installServer();
  const data = path.join(root, 'data');
  mkdirSync(data, { recursive: true });
  const child = spawn(process.execPath, [
    path.join(root, 'apps/server/dist/index.js'),
    '-addr', `${config.host}:${config.httpPort}`,
    '-proxy', '127.0.0.1:0',
    '-data', data,
  ], {
    cwd: data,
    stdio: 'inherit',
    env: {
      ...process.env,
      FATE_CONFIG: configPath,
      FATE_STATIC_DIR: path.join(root, 'web/out'),
      FATE_SKILL_DIR: path.join(root, 'skills'),
    },
  });
  console.log(`Fate starting at http://${config.host}:${config.httpPort}/`);
  child.on('error', (error) => { console.error(error); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
}

try {
  if (!nodeSupported()) throw new Error('Node.js 22.19.0 or newer is required');
  const manifest = path.join(root, 'release.json');
  if (existsSync(manifest)) {
    const target = JSON.parse(readFileSync(manifest, 'utf8')).target;
    if (target && target !== `${process.platform}-${process.arch}`)
      throw new Error(`This package targets ${target}; current Node.js is ${process.platform}-${process.arch}. Use the matching package and Node.js architecture.`);
  }
  const command = process.argv[2] || 'start';
  if (command === 'build') await build();
  else if (command === 'install-release') await installServer(true);
  else if (command === 'start') await start();
  else throw new Error('Usage: node launcher.mjs [start|build]');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
