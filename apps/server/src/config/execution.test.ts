import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {EXECUTION_DEFAULTS,executionSettings,resolveShell,runProgram} from './execution.js';

test('recording defaults are enabled and explicit disabled settings remain effective',async()=>{
 assert.equal(EXECUTION_DEFAULTS.traffic_capture,true);
 assert.equal(EXECUTION_DEFAULTS.agent_traffic_binding,true);
 const values=new Map<string,string>();
 const db={platform:()=>({getSetting:async(key:string)=>values.get(key)??null})} as unknown as Database;
 const initial=await executionSettings(db);
 assert.equal(initial.traffic_capture,true);
 assert.equal(initial.agent_traffic_binding,true);
 values.set('traffic_capture','false');
 values.set('agent_traffic_binding','false');
 const disabled=await executionSettings(db);
 assert.equal(disabled.traffic_capture,false);
 assert.equal(disabled.agent_traffic_binding,false);
});

test('Windows automatic shell runs from a directory containing spaces', {skip:process.platform!=='win32'}, async t=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'fate shell '));
 t.after(()=>rm(cwd,{recursive:true,force:true}));
 const shell=resolveShell('auto');
 const result=await runProgram(shell.path,[...shell.args,'echo fate-windows-shell'],{cwd,timeoutMs:10000});
 assert.equal(result.exitCode,0);
 assert.match(result.output,/fate-windows-shell/);
});
