import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {resolveShell,runProgram} from './execution.js';

test('Windows automatic shell runs from a directory containing spaces', {skip:process.platform!=='win32'}, async t=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'fate shell '));
 t.after(()=>rm(cwd,{recursive:true,force:true}));
 const shell=resolveShell('auto');
 const result=await runProgram(shell.path,[...shell.args,'echo fate-windows-shell'],{cwd,timeoutMs:10000});
 assert.equal(result.exitCode,0);
 assert.match(result.output,/fate-windows-shell/);
});
