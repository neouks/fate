import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {dependencyCache,installCachedWorkspace} from './dependency-cache.mjs';
import {dependencySnapshot,missingWorkspaceDependency} from './dependency-verification.mjs';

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
