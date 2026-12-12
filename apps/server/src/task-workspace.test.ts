import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {canContainTaskTemporary,ensureTaskWorkspace,taskWorkspacePath,taskFileScope} from './task-workspace.js';
import {compressWorkspace,pruneWorkspace,stageWorkspaceRestore} from './db/workspace-archive.js';

test('new task workspaces isolate roles and workers and survive archive/restore',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'fate-layout-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const planner=ensureTaskWorkspace(root,1,{role:'planner'});
 const main=ensureTaskWorkspace(root,1,{role:'mainagent'});
 const worker=ensureTaskWorkspace(root,1,{role:'worker',intentID:10});
 assert.equal(planner,path.join(root,'tasks','1','workspaces','planner'));
 assert.notEqual(planner,main);assert.notEqual(worker,main);
 assert.deepEqual((await readdir(worker)).sort(),['outputs','scripts','tmp']);
 assert.equal(ensureTaskWorkspace(root,1,{role:'goals',phase:'description'}),path.join(root,'tasks','1','workspaces','goals','description'));
 const file=path.join(worker,'outputs','result.txt');await writeFile(file,'evidence'.repeat(40_000));
 const bundle=await compressWorkspace(root,1);assert.ok(bundle);
 await pruneWorkspace(root,1,bundle.bundle,bundle.sha256,bundle.fingerprint);
 const restore=await stageWorkspaceRestore(root,1,bundle.bundle,bundle.sha256,bundle.fingerprint);assert.ok(restore);await restore.publish();
 assert.equal(taskWorkspacePath(root,1,{role:'worker',intentID:10}),worker);
 assert.equal((await readFile(file,'utf8')).length,320_000);
});

test('existing task roots use the current layout without moving unrelated files',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'fate-layout-old-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const old=path.join(root,'tasks','2');await mkdir(path.join(old,'i20'),{recursive:true});
 await writeFile(path.join(old,'i20','result.txt'),'keep');
 assert.equal(ensureTaskWorkspace(root,2,{role:'planner'}),path.join(old,'workspaces','planner'));
 assert.equal(ensureTaskWorkspace(root,2,{role:'worker',intentID:20}),path.join(old,'workspaces','workers','20'));
 assert.equal(ensureTaskWorkspace(root,2,{role:'worker',intentID:21}),path.join(old,'workspaces','workers','21'));
 assert.equal(await readFile(path.join(old,'i20','result.txt'),'utf8'),'keep');
});

test('scope parsing preserves worker ownership and confines temporary cleanup to designated directories',()=>{
 assert.deepEqual(taskFileScope('workspaces/workers/20/tmp/file'),{intentID:'20',temporary:true,valid:true});
 assert.equal(taskFileScope('i20/tmp/file').valid,false);
 assert.equal(taskFileScope('workspaces/workers/20/outputs/tmp/file').temporary,false);
 assert.equal(taskFileScope('workspaces/planner/tmp/file').temporary,true);
 assert.equal(taskFileScope('workspaces/goals/description/tmp/file').temporary,true);
 assert.equal(taskFileScope('workspaces/workers/unknown/file').valid,false);
 assert.equal(taskFileScope('workspaces/workers/20/outputs/result').intentID,'20');
 assert.equal(canContainTaskTemporary('workspaces/workers'),true);
 assert.equal(canContainTaskTemporary('workspaces/workers/20/tmp/nested'),true);
 assert.equal(canContainTaskTemporary('workspaces/workers/20/outputs'),false);
 assert.equal(canContainTaskTemporary('i20'),false);
});

test('workspace initialization rejects links, invalid IDs and invalid phases',{skip:process.platform==='win32'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'fate-layout-links-'));t.after(()=>rm(root,{recursive:true,force:true}));
 ensureTaskWorkspace(root,1,{role:'planner'});
 const outside=path.join(root,'outside');await mkdir(outside);
 await symlink(outside,path.join(root,'tasks','1','workspaces','workers'));
 assert.throws(()=>ensureTaskWorkspace(root,1,{role:'worker',intentID:20}),/链接/);
 assert.deepEqual(await readdir(outside),[]);
 assert.throws(()=>ensureTaskWorkspace(root,-1,{role:'planner'}),/编号/);
 assert.throws(()=>ensureTaskWorkspace(root,1,{role:'goals',phase:'../escape'}),/阶段/);
});
