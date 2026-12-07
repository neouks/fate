import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {EXECUTION_DEFAULTS,ProgramTimeoutError,executionSettings,resolveShell,runProgram} from './execution.js';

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

test('program timeout is typed only after termination, while cancellation stays distinct',{timeout:10_000},async()=>{
 await assert.rejects(runProgram(process.execPath,['-e','setInterval(()=>{},1000)'],
  {cwd:os.tmpdir(),timeoutMs:100}),ProgramTimeoutError);
 const controller=new AbortController();
 const running=runProgram(process.execPath,['-e','setInterval(()=>{},1000)'],
  {cwd:os.tmpdir(),timeoutMs:5000,signal:controller.signal});
 controller.abort('pause');
 await assert.rejects(running,error=>error instanceof Error&&!(error instanceof ProgramTimeoutError)&&error.message==='命令已取消');
});
