import assert from 'node:assert/strict';
import {existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {linkBuildModules,prepareWorkspace,publishBuildDirectory,publishStaticOutput} from './workspace.mjs';

test('moves runtime output while preserving source-relative entry points',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate workspace '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'source'),home=path.join(temp,'settings');
  mkdirSync(path.join(root,'web','.next-review'),{recursive:true});
  mkdirSync(path.join(root,'apps','server','data'),{recursive:true});
  mkdirSync(path.join(root,'artifacts'),{recursive:true});
  writeFileSync(path.join(root,'artifacts','release.zip'),'release');
  writeFileSync(path.join(root,'config.json'),'{}');
  const env={FATE_HOME:home};
  assert.equal(prepareWorkspace(root,env),home);
  assert.equal(readFileSync(path.join(home,'artifacts','release.zip'),'utf8'),'release');
  assert.equal(lstatSync(path.join(root,'artifacts')).isSymbolicLink(),true);
  assert.equal(lstatSync(path.join(root,'web','.next-review')).isSymbolicLink(),true);
  prepareWorkspace(root,env);
  assert.equal(readFileSync(path.join(root,'config.json'),'utf8'),'{}');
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

test('preserves a broken legacy data link when no replacement exists',t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate broken link '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'source'),env={FATE_HOME:path.join(temp,'settings')};
  mkdirSync(path.join(root,'web'),{recursive:true});
  symlinkSync(path.join(temp,'missing'),path.join(root,'artifacts'),'dir');
  assert.throws(()=>prepareWorkspace(root,env),/旧链接目标不存在/);
  assert.equal(lstatSync(path.join(root,'artifacts')).isSymbolicLink(),true);
});

test('publishes static output and preserves an interrupted replacement',t=>{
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
  prepareWorkspace(root,env);
  assert.equal(readFileSync(path.join(source,'index.html'),'utf8'),'complete');
  assert.equal(lstatSync(source).isSymbolicLink(),true);
  assert.equal(readdirSync(path.dirname(target)).some(name=>name.startsWith('out.incomplete-')),true);
});
