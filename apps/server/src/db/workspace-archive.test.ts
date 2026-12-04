import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {compressWorkspace,pruneWorkspace,stageWorkspaceRestore} from './workspace-archive.js';

test('workspace archive compresses and restores files on the host platform',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'fate-archive-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const workspace=path.join(root,'tasks','1');
 await mkdir(workspace,{recursive:true});
 const content='A'.repeat(128*1024);
 await writeFile(path.join(workspace,'report.txt'),content);
 const bundle=await compressWorkspace(root,1);
 assert.ok(bundle);
 assert.ok(bundle.compressedSize<bundle.originalSize);
 await pruneWorkspace(root,1,bundle.bundle,bundle.sha256,bundle.fingerprint);
 const restore=await stageWorkspaceRestore(root,1,bundle.bundle,bundle.sha256,bundle.fingerprint);
 assert.ok(restore);
 await restore.publish();
 assert.equal(await readFile(path.join(workspace,'report.txt'),'utf8'),content);
});
