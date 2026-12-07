import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {ensureTaskWorkspace} from '../task-workspace.js';
import {trackWorkspaceFileWrites} from './workspace-file-changes.js';

test('file changes retain correct paths and intent ownership for structured and legacy workspaces',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'fate-write-layout-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const writes:unknown[][]=[];
 const tx={async query(sql:string,args?:unknown[]){
  if(sql.includes('INSERT INTO turn_file_changes'))writes.push(args!);
  return {rows:[]};
 }};
 const db={transaction:async(fn:(value:typeof tx)=>Promise<unknown>)=>fn(tx)} as unknown as Database;
 await mkdir(path.join(root,'tasks','2','i21'),{recursive:true});
 for(const [taskID,role,intentID,phase,expected] of [
  [1,'worker',20,undefined,'workspaces/workers/20/outputs/result.txt'],
  [1,'planner',undefined,undefined,'workspaces/planner/outputs/result.txt'],
  [1,'mainagent',undefined,undefined,'workspaces/main/outputs/result.txt'],
  [1,'goals',undefined,'combined','workspaces/goals/combined/outputs/result.txt'],
  [2,'worker',21,undefined,'outputs/result.txt'],
 ] as const){
  const cwd=ensureTaskWorkspace(root,taskID,{role,intentID,phase});await mkdir(path.join(cwd,'outputs'),{recursive:true});
  const write=trackWorkspaceFileWrites(db,{scope:{kind:'task',id:taskID,turnID:`fixture-${role}`},taskID,intentID,cwd,dataDir:root});
  assert.ok(write);
  const file=path.join(cwd,'outputs','result.txt');await write(file,'result');
  assert.equal(await readFile(file,'utf8'),'result');
  assert.equal(writes.at(-1)?.[2],expected);assert.equal(writes.at(-1)?.[3],intentID??null);
 }
 assert.equal(writes.length,5);
});
