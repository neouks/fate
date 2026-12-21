import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {dependencyCache,installCachedWorkspace} from './dependency-cache.mjs';
import {dependencySnapshot,missingWorkspaceDependency} from './dependency-verification.mjs';
import {ensureLinuxBuildTools} from './linux-build-tools.mjs';

test('Linux build installs missing native dependencies and checks them again', async t => {
  const bin = mkdtempSync(path.join(tmpdir(), 'fate-linux-tools-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const add = name => writeFileSync(path.join(bin, name), '', { mode: 0o755 });
  for (const tool of ['make', 'cc', 'python3']) add(tool);
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, args]);
    if (args[0] === 'install') add('g++');
  };
  const options = {
    platform: 'linux', uid: 0, env: { PATH: bin },
    findSystem: name => name === 'apt-get' ? '/usr/bin/apt-get' : undefined,
  };

  await ensureLinuxBuildTools(run, options);
  await ensureLinuxBuildTools(run, options);
  assert.deepEqual(calls, [
    ['/usr/bin/apt-get', ['update', '-o', 'Acquire::Retries=2']],
    ['/usr/bin/apt-get', ['install', '-o', 'Acquire::Retries=2', '-y', '--no-install-recommends', 'build-essential', 'python3']],
  ]);
});

test('Linux build uses terminal sudo when available and stops if installation fails', async () => {
  const findSystem = name => ({ 'apt-get': '/usr/bin/apt-get', sudo: '/usr/bin/sudo' })[name];
  for (const interactive of [true, false]) {
    let attempts = 0;
    const run = async (command, args, _cwd, _env, _label, options) => {
      attempts++;
      assert.equal(command, '/usr/bin/sudo');
      assert.deepEqual(args, [...(interactive ? [] : ['-n']), '--', '/usr/bin/apt-get', 'update', '-o', 'Acquire::Retries=2']);
      assert.equal(options.detached, !interactive);
      throw new Error('fixture: permission denied');
    };
    await assert.rejects(ensureLinuxBuildTools(run, {
      platform: 'linux', env: { PATH: '/fixture-unavailable' }, uid: 1000, interactive, findSystem,
    }), /apt-get.*sudo.*permission denied/);
    assert.equal(attempts, 1);
  }
});

test('local pnpm install checks indirect imports and rolls back both module trees',async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'fate 存储 '));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'源码');
  const env={FATE_CACHE_DIR:path.join(dir,'用户 缓存')};
  const cache=dependencyCache(root,env);
  const server=path.join(root,'apps/server');
  const lock=path.join(root,'node_modules/.pnpm/lock.yaml');
  const files=['package.json','apps/server/package.json'];
  function write(file,text){
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file,text);
  }
  write(path.join(root,files[0]),'{}');
  write(path.join(root,files[1]),JSON.stringify({devDependencies:{'@fixture/types':'1.0.0'}}));
  const manifest=JSON.stringify({version:'1.0.0',dependencies:{'fate-fixture-child':'1.0.0'},optionalDependencies:{absent:'1.0.0'}});
  const check=()=>{
    const snapshot=dependencySnapshot(server,lock);
    assert.ok(snapshot);
    const missing=missingWorkspaceDependency(server,snapshot);
    if(missing)throw new Error(missing);
  };
  const install=(installer)=>installCachedWorkspace(root,['.','apps/server'],files,installer,check,env);
  await install(cwd=>{
    assert.equal(cwd,cache);
    assert.equal(readFileSync(path.join(cwd,files[1]),'utf8'),readFileSync(path.join(root,files[1]),'utf8'));
    const nested=path.join(cwd,'node_modules/.pnpm/types/node_modules');
    const link=path.join(cwd,'apps/server/node_modules/@fixture/types');
    write(path.join(cwd,'node_modules/.pnpm/lock.yaml'),'original');
    write(path.join(nested,'@fixture/types/package.json'),manifest);
    write(path.join(nested,'fate-fixture-child/package.json'),'{}');
    mkdirSync(path.dirname(link),{recursive:true});
    symlinkSync(path.join(nested,'@fixture/types'),link,process.platform==='win32'?'junction':'dir');
  });
  // Same direct version and lock, but copying just the leaf loses its sibling dependency.
  await assert.rejects(install(cwd=>{
    write(path.join(cwd,'node_modules/.pnpm/lock.yaml'),'original');
    write(path.join(cwd,'apps/server/node_modules/@fixture/types/package.json'),manifest);
  }),/@fixture\/types → fate-fixture-child/);
  check();
  await assert.rejects(install(()=>{throw new Error('interrupted');}),/interrupted/);
  assert.equal(readFileSync(lock,'utf8'),'original');
  assert.equal(realpathSync(path.join(server,'node_modules')),realpathSync(path.join(cache,'apps/server/node_modules')));
  check();
});

test('web npm installs directly into its cache and rolls back independently of pnpm',async t=>{
  const root=mkdtempSync(path.join(tmpdir(),'fate 前端 '));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env={FATE_CACHE_DIR:path.join(root,'cache')},cache=dependencyCache(root,env);
  const web=path.join(root,'web'),files=['web/package.json','web/package-lock.json'];
  mkdirSync(web);
  for(const name of files)writeFileSync(path.join(root,name),'{}');
  mkdirSync(path.join(cache,'node_modules'),{recursive:true});
  const serverMarker=path.join(cache,'node_modules','keep');
  writeFileSync(serverMarker,'server');
  const lock=path.join(web,'node_modules','.package-lock.json');
  const install=value=>installCachedWorkspace(root,['web'],files,cwd=>{
    assert.equal(cwd,cache);
    assert.equal(readFileSync(serverMarker,'utf8'),'server');
    for(const name of files)assert.equal(readFileSync(path.join(cwd,name),'utf8'),'{}');
    const modules=path.join(cwd,'web','node_modules');
    mkdirSync(modules);
    writeFileSync(path.join(modules,'.package-lock.json'),value);
  },()=>{
    assert.equal(realpathSync(path.dirname(lock)),realpathSync(path.join(cache,'web','node_modules')));
    if(readFileSync(lock,'utf8')==='broken')throw new Error('invalid web install');
  },env);
  await install('original');
  await assert.rejects(install('broken'),/invalid web install/);
  assert.equal(readFileSync(lock,'utf8'),'original');
  await install('updated');
  assert.equal(readFileSync(lock,'utf8'),'updated');
});

test('Windows build resolves package links from the published server entry',async t=>{
  const {linkWindowsPackages}=await import('./workspace.mjs');
  const {createRequire}=await import('node:module');
  const root=mkdtempSync(path.join(tmpdir(),'fate 运行 '));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const runtime=path.join(root,'build/server/node_modules');
  const installed=path.join(root,'cache/apps/server/node_modules');
  const kind=process.platform==='win32'?'junction':'dir';
  const deps={'node-pty':'1','@fixture/scoped':'1'};
  for(const name of Object.keys(deps)){
    const target=path.join(root,'cache/node_modules/.pnpm/fixture/node_modules',name);
    mkdirSync(target,{recursive:true});
    writeFileSync(path.join(target,'index.js'),"module.exports="+JSON.stringify(name));
    mkdirSync(path.dirname(path.join(installed,name)),{recursive:true});
    symlinkSync(target,path.join(installed,name),kind);
  }
  mkdirSync(path.dirname(runtime),{recursive:true});
  symlinkSync(installed,runtime,kind);
  linkWindowsPackages(runtime,installed,deps);
  linkWindowsPackages(runtime,installed,deps);
  const load=createRequire(path.join(root,'build/server/dist/index.js'));
  for(const name of Object.keys(deps))assert.equal(load(name),name);
  linkWindowsPackages(runtime,installed,{'node-pty':'1'});
  assert.throws(()=>realpathSync(path.join(runtime,'@fixture/scoped')),/ENOENT/);
  assert.ok(realpathSync(path.join(installed,'@fixture/scoped')));
});
