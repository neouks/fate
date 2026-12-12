import assert from 'node:assert/strict';
import {lstatSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {linkBuildModules,prepareWorkspace} from './workspace.mjs';

test('resolves packages imported by the relocated server build',async t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'fate server modules '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'source'),env={FATE_HOME:path.join(temp,'settings')};
  const modules=path.join(root,'apps','server','node_modules','@earendil-works','pi-ai');
  mkdirSync(modules,{recursive:true});
  writeFileSync(path.join(root,'apps','server','package.json'),'{"name":"fixture-server","type":"module","version":"1.0.0"}');
  writeFileSync(path.join(modules,'package.json'),'{"name":"@earendil-works/pi-ai","type":"module","exports":"./index.js"}');
  writeFileSync(path.join(modules,'index.js'),'export default "resolved";');
  mkdirSync(path.join(root,'web'),{recursive:true});
  prepareWorkspace(root,env);
  linkBuildModules(root,env);
  const entry=path.join(env.FATE_HOME,'build','server','dist','entry.mjs');
  writeFileSync(entry,'import value from "@earendil-works/pi-ai"; export default value;');
  assert.equal((await import(pathToFileURL(entry).href)).default,'resolved');
  assert.equal(lstatSync(path.join(env.FATE_HOME,'build','server','node_modules')).isSymbolicLink(),true);
  assert.equal(readFileSync(path.join(env.FATE_HOME,'build','server','package.json'),'utf8'),
    readFileSync(path.join(root,'apps','server','package.json'),'utf8'));
});

test('backend build validates the staged release and preserves old output on compiler failure',async t=>{
  const {cpSync,existsSync,readdirSync}=await import('node:fs');
  const {spawnSync}=await import('node:child_process');
  const temp=mkdtempSync(path.join(tmpdir(),'fate backend transaction '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const server=path.join(temp,'apps/server');
  mkdirSync(path.join(server,'scripts'),{recursive:true});mkdirSync(path.join(temp,'web'));
  const put=(name,text)=>{const file=path.join(temp,name);mkdirSync(path.dirname(file),{recursive:true});writeFileSync(file,text);};
  for(const name of ['build.mjs','check-release.mjs','check-artifact.mjs'])cpSync(new URL(`../../apps/server/scripts/${name}`,import.meta.url),path.join(server,'scripts',name));
  put('apps/server/package.json','{"type":"module","version":"1.0.0"}');put('web/package.json','{"version":"1.0.0"}');
  put('web/package-lock.json','{"version":"1.0.0","packages":{"":{"version":"1.0.0"}}}');put('CHANGELOG.md','fixture');
  put('apps/server/scripts/prepare-pty.mjs','');put('apps/server/scripts/copy-assets.mjs','');
  put('apps/server/node_modules/typescript/package.json','{}');
  const compiler=`const fs=require('fs'),path=require('path');const out=process.argv[process.argv.indexOf('--outDir')+1];
  for(const name of ['index.js','db/sql/schema.sql','db/defaults/dictionaries.json','pi/mcp-fetch-proxy.mjs','search/web-access-worker.mjs']){
   fs.mkdirSync(path.dirname(path.join(out,name)),{recursive:true});fs.writeFileSync(path.join(out,name),'new');
  }
  fs.writeFileSync(path.join(out,'release-info.js'),\"export function validateRelease(){return {version:'1.0.0'}}\");
  if(process.env.FIXTURE_DIRTY)fs.writeFileSync(path.join(out,'leaked.test.js'),'test');
  if(process.env.FIXTURE_FAIL)process.exit(1);`;
  put('apps/server/node_modules/typescript/bin/tsc',compiler);
  put('apps/server/dist/index.js','old');put('apps/server/dist/obsolete.js','obsolete');
  put('apps/server/dist/release-info.js','throw new Error("must not validate stale build");');
  const run=extra=>spawnSync(process.execPath,['scripts/build.mjs'],{cwd:server,env:{...process.env,FATE_BUILD_DIR:path.join(server,'dist'),...extra},encoding:'utf8'});
  const failed=run({FIXTURE_FAIL:'1'});assert.notEqual(failed.status,0);assert.equal(readFileSync(path.join(server,'dist/index.js'),'utf8'),'old');
  const dirty=run({FIXTURE_DIRTY:'1'});assert.notEqual(dirty.status,0);assert.match(dirty.stderr,/leaked.test.js/);assert.equal(readFileSync(path.join(server,'dist/index.js'),'utf8'),'old');
  const passed=run({FIXTURE_FAIL:''});assert.equal(passed.status,0,passed.stderr);assert.equal(readFileSync(path.join(server,'dist/index.js'),'utf8'),'new');
  assert.ok(!existsSync(path.join(server,'dist/obsolete.js')));
  assert.ok(!readdirSync(server).some(name=>name.includes('.building-')||name.endsWith('.previous-build')));
});
