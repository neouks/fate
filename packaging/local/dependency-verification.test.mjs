import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {dependencySnapshot,dependencyStampMatches} from './dependency-verification.mjs';

test('checks installed versions and package-manager state before reusing dependencies',t=>{
  const directory=mkdtempSync(path.join(tmpdir(),'fate dependency verification '));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const modules=path.join(directory,'node_modules');
  const installedLock=path.join(modules,'.package-lock.json');
  const dependency=path.join(modules,'example','package.json');
  mkdirSync(path.dirname(dependency),{recursive:true});
  writeFileSync(path.join(directory,'package.json'),JSON.stringify({dependencies:{example:'^1.0.0'}}));
  writeFileSync(installedLock,'lock-v1');
  writeFileSync(dependency,JSON.stringify({name:'example',version:'1.0.0'}));

  const initial=dependencySnapshot(directory,installedLock);
  const stamp=JSON.stringify({fingerprint:'manifest-v1',snapshot:initial});
  assert.equal(dependencyStampMatches(stamp,'manifest-v1',initial),true);
  assert.equal(dependencyStampMatches(stamp,'manifest-v2',initial),false);
  assert.equal(dependencyStampMatches('manifest-v1','manifest-v1',initial),false);

  writeFileSync(dependency,JSON.stringify({name:'example',version:'1.1.0'}));
  assert.equal(dependencyStampMatches(stamp,'manifest-v1',dependencySnapshot(directory,installedLock)),false);
  writeFileSync(dependency,JSON.stringify({name:'example',version:'1.0.0'}));
  writeFileSync(installedLock,'lock-v2');
  assert.equal(dependencyStampMatches(stamp,'manifest-v1',dependencySnapshot(directory,installedLock)),false);
  rmSync(dependency);
  assert.equal(dependencySnapshot(directory,installedLock),null);
});
