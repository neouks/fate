import assert from 'node:assert/strict';
import {existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {linkBuildModules,prepareWorkspace,publishBuildDirectory,publishStaticOutput} from './workspace.mjs';

test('creates current runtime links and reuses them',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate workspace '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'source'),home=path.join(temp,'settings'),cache=path.join(temp,'npm-cache');
  mkdirSync(path.join(root,'web'),{recursive:true});
  const env={FATE_HOME:home,FATE_CACHE_DIR:cache};
  assert.equal(prepareWorkspace(root,env),home);
  assert.equal(lstatSync(path.join(root,'artifacts')).isSymbolicLink(),true);
  assert.equal(lstatSync(path.join(root,'web','out')).isSymbolicLink(),true);
  assert.equal(existsSync(cache),true);
  assert.equal(existsSync(path.join(home,'cache')),false);
  prepareWorkspace(root,env);
  assert.equal(existsSync(path.join(home,'data')),true);
  mkdirSync(path.join(root,'web','node_modules'),{recursive:true});
  linkBuildModules(root,env);
  assert.equal(lstatSync(path.join(home,'build','web','node_modules')).isSymbolicLink(),true);
});

test('publishes a successful Next build over the previous cache',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate build publish '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'source'),env={FATE_HOME:path.join(temp,'settings')};
  mkdirSync(path.join(root,'web'),{recursive:true});
  prepareWorkspace(root,env);
  const source=path.join(root,'web','.next');
  unlinkSync(source);
  mkdirSync(source);
  writeFileSync(path.join(source,'version'),'new');
  publishBuildDirectory(root,'.next',env);
  assert.equal(lstatSync(source).isSymbolicLink(),true);
  assert.equal(readFileSync(path.join(source,'version'),'utf8'),'new');
});

test('preserves a foreign broken link and reports the conflict',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate broken link '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'source'),env={FATE_HOME:path.join(temp,'settings')};
  mkdirSync(path.join(root,'web'),{recursive:true});
  symlinkSync(path.join(temp,'missing'),path.join(root,'artifacts'),'dir');
  assert.throws(()=>prepareWorkspace(root,env),/不是当前用户目录/);
  assert.equal(lstatSync(path.join(root,'artifacts')).isSymbolicLink(),true);
});

test('refuses an independent directory without changing the published output',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate static output '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'source'),env={FATE_HOME:path.join(temp,'settings')};
  mkdirSync(path.join(root,'web'),{recursive:true});
  prepareWorkspace(root,env);
  const source=path.join(root,'web','out'),target=path.join(env.FATE_HOME,'build','web','out');
  unlinkSync(source);
  mkdirSync(source);
  writeFileSync(path.join(source,'index.html'),'complete');
  publishStaticOutput(root,env);
  assert.equal(readFileSync(path.join(target,'index.html'),'utf8'),'complete');
  assert.equal(lstatSync(source).isSymbolicLink(),true);
  unlinkSync(source);
  mkdirSync(source);
  writeFileSync(path.join(source,'index.html'),'partial');
  assert.throws(()=>prepareWorkspace(root,env),/已有独立内容/);
  assert.equal(readFileSync(path.join(source,'index.html'),'utf8'),'partial');
  assert.equal(readFileSync(path.join(target,'index.html'),'utf8'),'complete');
});
