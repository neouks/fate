import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {installCachedWorkspace, linkCachedModules} from './dependency-cache.mjs';
import {dependencySnapshot,dependencyStampMatches,missingWorkspaceDependency} from './dependency-verification.mjs';
import {linkBuildModules,prepareWorkspace} from './workspace.mjs';
import {initializeSkills,prepareLocalDefaults} from './defaults.mjs';
import {runCommand as run} from './process-runner.mjs';
import {acquireDeploymentLock} from './deployment-lock.mjs';
import {ensureLinuxBuildTools} from './linux-build-tools.mjs';
import {beginArtifactTransaction, finishArtifactTransaction, recoverArtifactTransaction} from './artifact-transaction.mjs';
import {userConfigDir} from './dependency-cache.mjs';
import {buildCachedWeb,recoverBuild,recoverWebOutput,stageWebOutput} from './build-transaction.mjs';
import {createServer} from 'node:net';

const root = path.resolve(process.env.FATE_ROOT || fileURLToPath(new URL('../../', import.meta.url)));
const home = userConfigDir();
let releaseDeployment;
const configPath = path.resolve(root, (process.env.FATE_CONFIG ?? process.env.SERIES_CONFIG) || path.join(home,'config.json'));
const minimumNode = [22, 19, 0];
const server = path.join(root, 'apps', 'server');
const web = path.join(root, 'web');

function nodeSupported() {
  const current = process.versions.node.split('.').map(Number);
  for (let i = 0; i < minimumNode.length; i++) {
    if (current[i] > minimumNode[i]) return true;
    if (current[i] < minimumNode[i]) return false;
  }
  return true;
}

function packageManager(name, args, cwd, extraEnv, waitLabel) {
  if (process.platform !== 'win32') return run(name, args, cwd, extraEnv, waitLabel);
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', `${name}-cli.js`);
  if (!existsSync(cli)) throw new Error(`Node.js is missing npm CLI: ${cli}`);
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
      npm_config_prefer_offline: 'true',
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
      return;
    } catch (error) {
      if (error.code==='ABORT_ERR'||index === sources.length - 1) throw error;
      console.error('当前 npm 源安装失败，尝试下一来源。');
    }
  }
}

function dependencyFingerprint(files) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([process.platform, process.arch, process.versions.modules]));
  for (const file of files) {
    hash.update(JSON.stringify([file, readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n')]));
  }
  return hash.digest('hex');
}

function hasDependencies(directory, includeDev = false) {
  const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
  const dependencies = { ...manifest.dependencies, ...(includeDev ? manifest.devDependencies : {}) };
  return Object.keys(dependencies).every(name => existsSync(path.join(directory, 'node_modules', name, 'package.json')));
}

async function ensureDependencies(label, directory, files, modules, installedLock, install, force, transaction) {
  const stamp = path.join(directory, 'node_modules', '.fate-dependencies');
  const fingerprint = dependencyFingerprint(files);
  let saved='';
  try {
    saved = readFileSync(stamp, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const current=force?null:dependencySnapshot(directory,installedLock);
  const missing=directory===server&&current?missingWorkspaceDependency(directory,current):undefined;
  if (missing)console.log(`后端缓存缺少间接依赖 ${missing}，将重新安装。`);
  if (!missing && dependencyStampMatches(saved,fingerprint,current)) {
    console.log(`已核对${label}依赖版本与安装记录，复用已安装依赖。`);
    return;
  }
  if (directory === server) await ensureLinuxBuildTools(run);
  console.log(`${label}依赖与锁文件记录不一致，正在重新安装…`);
  function verify() {
    const snapshot=dependencySnapshot(directory,installedLock);
    if (!snapshot) throw new Error(`${label}依赖安装不完整`);
    const missing=directory===server&&missingWorkspaceDependency(directory,snapshot);
    if(missing)throw new Error(`后端依赖安装不完整，无法解析 ${missing}`);
    writeFileSync(stamp,JSON.stringify({fingerprint,snapshot}));
  }
  return installCachedWorkspace(root,modules,files,install,verify,process.env,transaction);
}

async function build(force) {
  const transaction=beginArtifactTransaction(root,home,process.env.FATE_UPDATE_TRANSACTION);
  try {
    await buildArtifacts(force,transaction);
    transaction.ready();
  } catch(error) {
    transaction.rollback();
    linkCachedModules(root,['.','apps/server','web']);
    throw error;
  }
}

async function buildArtifacts(force,transaction) {
  linkCachedModules(root,['.','apps/server','web']);
  const patches = readdirSync(path.join(root, 'patches')).filter(name => name.endsWith('.patch')).sort();
  await ensureDependencies('后端', server, [
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'apps/server/package.json', 'apps/server/scripts/prepare-pty.mjs',
    ...patches.map(name => `patches/${name}`),
  ], ['.','apps/server'], path.join(root,'node_modules','.pnpm','lock.yaml'), cache => installDependencies('npx', ['--yes', 'pnpm@12.14.0', 'install', '--frozen-lockfile',
    '--prefer-offline', '--prod=false', '--reporter=append-only', '--filter', '@fate/server...'], cache), force,transaction);
  const staging=mkdtempSync(path.join(home,'build','.staging-'));
  try {
    console.log('正在编译后端（成功后再替换现有产物）…');
    const serverStage=path.join(staging,'server');
    await packageManager('npm', ['run', 'build'], server, {FATE_BUILD_DIR:serverStage}, '后端编译进行中');

    await ensureDependencies('前端', web, ['web/package.json', 'web/package-lock.json'], ['web'],path.join(web,'node_modules','.package-lock.json'),
      cache => installDependencies('npm', ['ci', '--include=dev', '--no-audit', '--no-fund', '--foreground-scripts'], path.join(cache,'web'), { HUSKY: '0' }), force,transaction);
    console.log('正在编译前端…');
    const webStage=path.join(staging,'web');
    if(process.platform==='win32')await buildCachedWeb(web,webStage,run);
    else await stageWebOutput(root,home,webStage,()=>packageManager('npm', ['run', 'build:static'], web, {
      NEXT_TELEMETRY_DISABLED: '1',FATE_BUILD_STAGING:'1',
    }, '前端编译进行中'));
    for(const entry of ['server/package.json','server/node_modules','web/node_modules'])
      transaction.preserve(path.join(home,'build',entry),entry.endsWith('/node_modules'));
    linkBuildModules(root);
    for(const [relative,stage] of [['server/dist',serverStage],['web/out',webStage]]){
      const target=path.join(home,'build',relative);
      transaction.preserve(target);
      renameSync(stage,target);
    }
  }finally{rmSync(staging,{recursive:true,force:true});}
  if (!readyToRun()) {
    throw new Error('Build finished without server or web output');
  }
}

function readyToRun() {
  const required = [
    'apps/server/dist/index.js',
    'apps/server/dist/db/sql/schema.sql',
    'apps/server/dist/db/defaults/dictionaries.json',
    'apps/server/dist/pi/mcp-fetch-proxy.mjs',
    'apps/server/dist/search/web-access-worker.mjs',
    'web/out/index.html',
    'web/out/_next',
  ];
  if (!required.every(file => existsSync(path.join(root, file)))) return false;
  const builtManifest=path.join(home,'build','server','package.json');
  if (!existsSync(builtManifest) || !readFileSync(builtManifest).equals(readFileSync(path.join(server,'package.json')))) {
    return false;
  }
  if (!hasDependencies(server)) {
    return false;
  }
  try {
    checkRuntimeModules(realpathSync(path.join(server,'dist/index.js')));
    return true;
  } catch (error) {
    console.error(`无法加载后端运行依赖：${error.message}`);
    return false;
  }
}

function checkRuntimeModules(entry) {
    const runtimeRequire=createRequire(entry);
    runtimeRequire('node-pty');
    // pi-ai exposes only the ESM import condition, so require.resolve() cannot
    // select its entry. Check its manifest along this entry's actual lookup paths.
    if(!runtimeRequire.resolve.paths('@earendil-works/pi-ai')?.some(directory=>
      existsSync(path.join(directory,'@earendil-works/pi-ai/package.json'))))
      throw new Error('后端产物无法访问 @earendil-works/pi-ai');
}

function port(value, name) {
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1 || result > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return result;
}

function readConfig() {
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')) : {};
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
    skillDir: path.resolve(process.env.FATE_SKILL_DIR || process.env.SERIES_SKILL_DIR || (config.skill_dir ? path.resolve(path.dirname(configPath),config.skill_dir) : path.join(home,'skills'))),
    dataDir: config.data_dir ? path.resolve(path.dirname(configPath), config.data_dir) : path.join(home, 'data'),
  };
}

async function checkPort(config){
 await new Promise((resolve,reject)=>{
  const probe=createServer();probe.once('error',()=>reject(new Error(`端口 ${config.httpPort} 无法监听，请先停止占用该端口的服务或修改服务端口。`)));
  probe.listen(config.httpPort,config.host,()=>probe.close(resolve));
 });
}

async function start(config, command) {
  await checkPort(config);
  if (command !== 'run') await build(command === 'rebuild');
  else {
    linkCachedModules(root,['.','apps/server','web']);
  }
  if (!readyToRun()) {
    throw new Error('缺少后端依赖或构建产物，请选择重新安装依赖并编译后运行。');
  }
  initializeSkills(path.join(root,'skills'),config.skillDir);
  try {
    const defaults=await prepareLocalDefaults({root,home,install:installDependencies,run});
    Object.assign(process.env,defaults);
  } catch(error) {
    if(error.code==='ABORT_ERR')throw error;
    console.warn('默认浏览器组件未就绪，继续启动服务；浏览器工具可能暂不可用。',error.message);
  }
  await checkPort(config);
  const data = config.dataDir;
  mkdirSync(data, { recursive: true });
  const entry = path.join(root, 'apps/server/dist/index.js');
  process.chdir(data);
  process.env.FATE_CONFIG = configPath;
  process.env.FATE_DEPLOYMENT = 'local';
  process.env.FATE_STATIC_DIR = path.join(root, 'web/out');
  process.env.FATE_SKILL_DIR = config.skillDir;
  process.argv = [process.execPath, entry,
    '-addr', `${config.host}:${config.httpPort}`,
    '-proxy', '127.0.0.1:0',
    '-data', data,
  ];
  console.log(`Fate starting at http://${config.host}:${config.httpPort}/`);
  // Receive console Ctrl+C directly so the server can flush its journals on Windows.
  await import(pathToFileURL(entry).href);
}

try {
  if (!nodeSupported()) throw new Error('Node.js 22.19.0 or newer is required');
  // A check must not alter directories used by another service.
  const command = process.argv[2] || 'rebuild';
  const token = process.env.FATE_UPDATE_TRANSACTION ?? '';
  if (command === 'commit-update') {
    if(!token)throw new Error('缺少本地更新编号');
    finishArtifactTransaction(root,home,token,true);
  } else if(command!=='check'){
    releaseDeployment=acquireDeploymentLock(home);
    if(command==='rollback-update'){
      if(!token)throw new Error('缺少本地更新编号');
      recoverWebOutput(root,home);
      finishArtifactTransaction(root,home,token,false);
    }else{
      recoverBuild(home);recoverWebOutput(root,home);recoverArtifactTransaction(root,home,token,command);prepareWorkspace(root);
    }
  }
  if (['commit-update','rollback-update'].includes(command)) {
    releaseDeployment?.();
  } else if (command === 'check') {
    process.exitCode = readyToRun() ? 0 : 1;
  } else if (command === 'build') {
    await build(false);
  } else if (['run', 'update', 'rebuild'].includes(command)) {
    await start(readConfig(), command);
  } else {
    throw new Error('Usage: node launcher.mjs [check|build|run|update|rebuild]');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = error?.code==='ABORT_ERR'?130:1;
  releaseDeployment?.();
}
