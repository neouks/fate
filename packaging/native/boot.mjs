import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {createInterface} from 'node:readline/promises';

const resources = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(resources);
const configPath = path.resolve(root, process.env.SERIES_CONFIG || 'config.json');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'release.json'), 'utf8'));
const require = createRequire(path.join(resources, 'apps/server/package.json'));

function readConfig() {
  const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('config.json 必须为 JSON 对象。');
  return config;
}

async function configure(config) {
  if (!process.stdin.isTTY) throw new Error('请在终端运行 fate --configure 配置数据库，或设置 SERIES_PG_DSN。');
  const rl = createInterface({input: process.stdin, output: process.stdout, terminal: true});
  const abort = new AbortController();
  rl.on('SIGINT', () => abort.abort());
  rl.on('close', () => abort.abort());
  const ask = async (label, previous = '') => (await rl.question(`${label}${previous !== '' ? ` [${previous}]` : ''}：`, {signal: abort.signal})).trim() || previous;
  const askPort = async (label, previous) => {
    while (true) {
      const value = await ask(label, String(previous));
      if (/^[0-9]+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535) return Number(value);
      console.log('端口须为 1～65535 的整数。');
    }
  };
  try {
    const old = config.database || {};
    if (typeof old !== 'object' || Array.isArray(old)) throw new Error('database 必须为 JSON 对象。');
    console.log('请先准备 PostgreSQL 16+ 数据库及账户。');
    const host = await ask('数据库地址', old.host || '127.0.0.1');
    const port = await askPort('数据库端口', old.port || 5432);
    const dbname = await ask('数据库名称', old.dbname || 'fate');
    const user = await ask('数据库账号', old.user || 'fate');
    const previous = old.password === 'replace-with-your-password' ? '' : old.password || '';
    const password = (await rl.question(`数据库密码${previous ? ` [${previous}]` : ''}：`, {signal: abort.signal})) || previous;
    const server = config.server || {};
    if (typeof server !== 'object' || Array.isArray(server)) throw new Error('server 必须为 JSON 对象。');
    const httpPort = await askPort('页面访问端口', server.port || 8787);
    config.server = {...server, port: httpPort};
    config.database = {...old, host, port, dbname, user, password, sslmode: old.sslmode || 'disable'};
    delete config.database.dsn;
    fs.mkdirSync(path.dirname(configPath), {recursive: true});
    const temporary = `${configPath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, configPath);
    } finally { fs.rmSync(temporary, {force: true}); }
    console.log('数据库和页面端口配置已保存。');
    return config;
  } finally { rl.close(); }
}

try {
  if (manifest.target !== `${process.platform}-${process.arch}`) throw new Error(`运行包架构不匹配：${manifest.target}`);
  const command = process.argv[2];
  if (process.argv.length > 3 || ![undefined, '--configure', '--check-runtime', '--help'].includes(command))
    throw new Error('用法：fate [--configure | --check-runtime | --help]');
  if (command === '--help') {
    console.log('fate 启动服务；fate --configure 修改数据库和页面端口；fate --check-runtime 检查内置运行时。');
  } else if (command === '--check-runtime') {
    require('node-pty');
    require('pg');
    const piWeb = path.join(resources, 'apps/server/pi-web');
    if (!fs.existsSync(path.join(piWeb, '.next/BUILD_ID'))) throw new Error('缺少 pi-web 构建产物');
    createRequire(path.join(piWeb, 'package.json'))('node-pty');
    await import(pathToFileURL(path.join(resources, 'apps/server/dist/http/app.js')).href);
    console.log(JSON.stringify({target: manifest.target, node: process.version, status: 'ok'}));
  } else {
    let config = readConfig();
    if (command === '--configure') {
      await configure(config);
    } else {
      const db = config.database;
      if (!process.env.SERIES_PG_DSN && !(db?.dsn || (db?.host && db?.user && db?.dbname && db.password !== 'replace-with-your-password')))
        config = await configure(config);
      const port = Number(process.env.FATE_PORT || config.server?.port || 8787);
      const host = process.env.FATE_BIND || config.server?.host || '127.0.0.1';
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-zA-Z0-9.-]+$/.test(host))
        throw new Error('页面监听地址或端口无效。');
      const data = path.resolve(root, process.env.FATE_DATA_DIR || 'data');
      fs.mkdirSync(data, {recursive: true});
      const entry = path.join(resources, 'apps/server/dist/index.js');
      Object.assign(process.env, {SERIES_CONFIG: configPath, SERIES_STATIC_DIR: path.join(resources, 'web/out'),
        SERIES_SKILL_DIR: path.join(root, 'skills'),
        PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || '')});
      process.chdir(data);
      process.argv = [process.execPath, entry, '-addr', `${host}:${port}`, '-proxy', '127.0.0.1:0', '-data', data];
      console.log(`Fate starting at http://${host}:${port}/`);
      await import(pathToFileURL(entry).href);
    }
  }
} catch (error) {
  console.error(error.name === 'AbortError' ? '已取消。' : error.message);
  process.exitCode = error.name === 'AbortError' ? 130 : 1;
}
