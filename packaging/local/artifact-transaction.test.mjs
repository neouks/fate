import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {artifactTargets, beginArtifactTransaction, finishArtifactTransaction, readArtifactTransaction,
  recoverArtifactTransaction} from './artifact-transaction.mjs';
import {installCachedWorkspace, modulesLocation} from './dependency-cache.mjs';

function fixture(t) {
  const base=mkdtempSync(path.join(tmpdir(),'fate 部署 '));
  const home=path.join(base,'home'),root=path.join(base,'source');
  const cache=path.join(base,'cache');
  const previous=process.env.FATE_CACHE_DIR;
  process.env.FATE_CACHE_DIR=cache;
  t.after(()=>{
    if(previous===undefined)delete process.env.FATE_CACHE_DIR;
    else process.env.FATE_CACHE_DIR=previous;
    rmSync(base,{recursive:true,force:true});
  });
  return {root,home};
}

function write(file,value) {
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,value);
}

test('frontend compile failure restores all installed modules, published files and runtime version',async t=>{
  const {root,home}=fixture(t);
  const [rootModules,serverModules,webModules]=['.','apps/server','web']
    .map(relative=>modulesLocation(root,relative).target);
  const backend=path.join(home,'build/server/dist/index.js');
  const frontend=path.join(home,'build/web/out/index.html');
  const manifest=path.join(home,'build/server/package.json');
  const previous=[path.join(rootModules,'.pnpm/lock.yaml'),path.join(serverModules,'.fate-dependencies'),
    path.join(webModules,'.fate-dependencies'),backend,frontend,manifest];
  for(const file of previous)write(file,'original');
  const txn=beginArtifactTransaction(root,home,'fixture-update');
  await installCachedWorkspace(root,['.','apps/server'],[],async()=>{
    write(previous[0],'candidate');
    write(previous[1],'candidate');
  },()=>{},process.env,txn);
  await installCachedWorkspace(root,['web'],[],async()=>write(previous[2],'candidate'),
    ()=>{},process.env,txn);
  // Model a fault after one output directory and the runtime manifest are switched.
  for(const file of [backend,manifest]){
    txn.preserve(file===backend?path.dirname(file):file);
    write(file,'candidate');
  }
  txn.rollback();
  for(const file of previous)assert.equal(readFileSync(file,'utf8'),'original',file);
  assert.equal(readArtifactTransaction(home),undefined);
});

test('interrupted builds recover and only their owning update can confirm the staged output',t=>{
  const {root,home}=fixture(t);
  const target=artifactTargets(root,home)[0];
  const file=path.join(target,'marker');
  write(file,'old');
  let txn=beginArtifactTransaction(root,home);
  txn.preserve(target);
  write(file,'interrupted');
  recoverArtifactTransaction(root,home,'','run');
  assert.equal(readFileSync(file,'utf8'),'old');

  txn=beginArtifactTransaction(root,home,'owner');
  txn.preserve(target);
  write(file,'candidate');
  txn.ready();
  assert.throws(()=>recoverArtifactTransaction(root,home,'other','run'),/等待确认/);
  assert.throws(()=>finishArtifactTransaction(root,home,'other',true),/更新编号|待确认/);
  recoverArtifactTransaction(root,home,'owner','run');
  assert.ok(existsSync(target+'.fate-rollback'));
  finishArtifactTransaction(root,home,'owner',true);
  assert.equal(readFileSync(file,'utf8'),'candidate');
  assert.ok(!existsSync(target+'.fate-rollback'));
});
