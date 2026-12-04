import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {skillReadAccess} from './resources.js';

test('bound Skill entry document remains readable with native path separators', async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'fate skills '));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const skillsDir=path.join(root,'skills');
 const file=path.join(skillsDir,'sample','SKILL.md');
 await mkdir(path.dirname(file),{recursive:true});
 await writeFile(file,'---\nname: sample\n---\n');
 const db={query:async()=>({rowCount:1})} as unknown as Database;
 const access=await skillReadAccess(db,'agent',{cwd:root,skillsDir,allowedSkills:['sample']},file);
 assert.equal(access,'document');
 if(process.platform==='win32'){
  const forwardSlash=file.replaceAll('\\','/');
  assert.equal(await skillReadAccess(db,'agent',{cwd:root,skillsDir,allowedSkills:['sample']},forwardSlash),'document');
 }
});
