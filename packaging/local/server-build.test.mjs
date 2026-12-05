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
