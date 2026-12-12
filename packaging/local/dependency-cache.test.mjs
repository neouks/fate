import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, lstatSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {dependencyCache, detachCachedModules, linkCachedModules, modulesLocation, publishModules, restoreCachedModules, userCacheDir, userConfigDir} from './dependency-cache.mjs';

test('publishes an installed pnpm workspace and reuses its cache',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate dependency cache '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'checkout');
  const env={FATE_CACHE_DIR:path.join(temp,'cache')};
  const store=path.join(root,'node_modules','.pnpm','sample','node_modules','sample');
  const serverModules=path.join(root,'apps','server','node_modules');
  mkdirSync(store,{recursive:true});
  mkdirSync(serverModules,{recursive:true});
  writeFileSync(path.join(store,'package.json'),'{}');
  symlinkSync('../../../node_modules/.pnpm/sample/node_modules/sample',path.join(serverModules,'sample'),'dir');

  publishModules(root,['.','apps/server'],env);
  linkCachedModules(root,['.','apps/server'],env);
  assert.equal(lstatSync(path.join(root,'node_modules')).isSymbolicLink(),true);
  assert.equal(lstatSync(serverModules).isSymbolicLink(),true);
  assert.equal(readFileSync(path.join(serverModules,'sample','package.json'),'utf8'),'{}');
  assert.equal(readlinkSync(path.join(serverModules,'sample')),'../../../node_modules/.pnpm/sample/node_modules/sample');
  assert.equal(dependencyCache(root,env).startsWith(path.join(temp,'cache','dependencies')),true);

  detachCachedModules(root,['.','apps/server'],env);
  assert.equal(lstatSync(modulesLocation(root,'.',env).target).isDirectory(),true);
  mkdirSync(path.join(root,'node_modules'),{recursive:true});
  mkdirSync(serverModules,{recursive:true});
  writeFileSync(path.join(root,'node_modules','version'),'updated');
  publishModules(root,['.','apps/server'],env);
  assert.equal(readFileSync(path.join(root,'node_modules','version'),'utf8'),'updated');
  assert.equal(lstatSync(serverModules).isSymbolicLink(),true);
});

test('restores the previous install after a failed replacement',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate dependency rollback '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'checkout');
  const env={FATE_CACHE_DIR:path.join(temp,'cache')};
  const modules=path.join(root,'web','node_modules');
  mkdirSync(modules,{recursive:true});
  writeFileSync(path.join(modules,'version'),'previous');
  publishModules(root,['web'],env);
  detachCachedModules(root,['web'],env);
  mkdirSync(modules,{recursive:true});
  writeFileSync(path.join(modules,'version'),'partial');
  restoreCachedModules(root,['web'],env);
  assert.equal(readFileSync(path.join(modules,'version'),'utf8'),'previous');
  assert.equal(lstatSync(modules).isSymbolicLink(),true);
});

test('validates all workspace module directories before publishing either one',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate dependency pair '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'checkout');
  const env={FATE_CACHE_DIR:path.join(temp,'cache')};
  const rootModules=path.join(root,'node_modules');
  mkdirSync(rootModules,{recursive:true});
  writeFileSync(path.join(rootModules,'version'),'new');
  assert.throws(()=>publishModules(root,['.','apps/server'],env),/依赖安装目录不存在/);
  assert.equal(readFileSync(path.join(rootModules,'version'),'utf8'),'new');
  assert.equal(lstatSync(rootModules).isSymbolicLink(),false);
});

test('uses platform cache roots and honors the explicit cache directory',()=>{
  assert.equal(userCacheDir({APPDATA:'C:\\Temp'},'win32'),path.join('C:\\Temp','Fate','cache'));
  assert.equal(userCacheDir({XDG_CONFIG_HOME:'/tmp/shared'},'linux'),'/tmp/shared/fate/cache');
  assert.equal(userConfigDir({FATE_HOME:'/tmp/moveable'},'linux'),'/tmp/moveable');
  assert.equal(userCacheDir({FATE_CACHE_DIR:'/tmp/selected'},'linux'),'/tmp/selected');
  assert.equal(userCacheDir({FATE_CACHE_DIR:'~/fate-cache'},'linux'),path.join(homedir(),'fate-cache'));
});

test('rejects a foreign dependency link without replacing it',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate portable dependencies '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'checkout'),env={FATE_CACHE_DIR:path.join(temp,'cache')};
  const {source,target}=modulesLocation(root,'web',env);
  mkdirSync(target,{recursive:true});
  mkdirSync(path.dirname(source),{recursive:true});
  const foreign=path.join(temp,'missing-machine','node_modules');
  symlinkSync(foreign,source,'dir');
  assert.throws(()=>linkCachedModules(root,['web'],env),/其他位置的链接/);
  assert.equal(readlinkSync(source),foreign);
});

test('rejects an independent dependency directory without moving it',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate uncached dependencies '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'checkout'),env={FATE_CACHE_DIR:path.join(temp,'cache')};
  const {source,target}=modulesLocation(root,'web',env);
  mkdirSync(source,{recursive:true});
  writeFileSync(path.join(source,'package.json'),'{}');
  assert.throws(()=>linkCachedModules(root,['web'],env),/未使用当前用户缓存/);
  assert.equal(readFileSync(path.join(source,'package.json'),'utf8'),'{}');
  assert.equal(existsSync(target),false);
});
