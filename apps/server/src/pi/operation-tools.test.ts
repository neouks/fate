import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createBashToolDefinition,SessionManager,type ToolDefinition} from '@earendil-works/pi-coding-agent';
import {configuredBash} from '../config/execution.js';
import type {Database} from '../db/index.js';
import {WorkerOperationJournal} from '../db/operation-journal.js';
import type {OperationInterruption} from '../db/operation-interruption.js';
import type {ToolRunContext} from '../tools/context.js';
import {journalTools} from './operation-tools.js';

type Result=Awaited<ReturnType<ToolDefinition['execute']>>;
// Stub only persistence: exercise the production wrapper and its recovery gate.
class ReceiptJournal extends WorkerOperationJournal {
  saved=new Map<number,{result:unknown;isError:boolean}>();
  interruptions:OperationInterruption[]=[];
  calls=new Map<string,number>();
  failWrite=false;
  override async begin(_tool:string,callID:string){
    assert.equal(this.recoveryBlocked,false,'a subsequent operation must not be recovery-blocked');
    const id=this.calls.get(callID)??this.calls.size+1;
    this.calls.set(callID,id);
    return {id,replay:this.saved.get(id)?.result};
  }
  override async finish(id:number,result:unknown,isError:boolean){
    if(this.failWrite)throw new Error('receipt write failed');
    this.saved.set(id,{result,isError});
  }
  override async uncertain(_id:number,detail:OperationInterruption){
    this.recoveryBlocked=true;this.interruptions.push(detail);
  }
}
function harness(signal?:AbortSignal){
  const ctx={signal} as ToolRunContext;
  const journal=new ReceiptJournal(ctx);
  return {journal,wrap:journalTools(journal,ctx,new Set(['bash','http_request']))};
}
function throwing(error:Error,name='bash',before?:()=>void):ToolDefinition {
  return {name,async execute(){before?.();throw error;}} as ToolDefinition;
}
const text=(result:Result)=>result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
const call=(tool:ToolDefinition,id='call',signal?:AbortSignal)=>tool.execute(id,{},signal,undefined,{} as never);

for(const message of [
  'partial output\n\nCommand timed out after 60 seconds',
  'Command timed out after 40 seconds',
  'Command timed out after 0.2 seconds. The shell exited with code 0 after 0.1 seconds, but background processes it started kept writing output until the timeout.',
])test(`bash timeout is a failed receipt, not an uncertain operation: ${message.split('\n').at(-1)}`,async()=>{
  const {journal,wrap}=harness();
  let executions=0;
  const tool=wrap(throwing(new Error(message),'bash',()=>executions++));
  const result=await call(tool);
  assert.equal(result.isError,true);
  assert.ok(text(result).startsWith(message));
  assert.deepEqual(result.details,{outcome:'timeout',partial:true,side_effects:'unknown'});
  assert.equal(journal.saved.get(1)?.isError,true);
  assert.equal(journal.recoveryBlocked,false);
  assert.equal(journal.interruptions.length,0);
  const replay=await call(tool);
  assert.equal(replay.isError,true);
  assert.equal(executions,1,'re-delivery must reuse the saved failure, never rerun the command');
  const next=wrap({name:'bash',async execute(){return {content:[{type:'text',text:'next result'}],details:undefined};}} as ToolDefinition);
  assert.equal(text(await call(next,'next')),'next result');
});

for(const [name,error] of [
  ['bash',new Error('socket disconnected')],
  ['bash',Object.assign(new Error('backend timed out'),{name:'TimeoutError'})],
  ['http_request',new Error('Command timed out after 60 seconds')],
] as const)test(`${name}: unrecognized execution failure stays uncertain (${error.message})`,async()=>{
  const {journal,wrap}=harness();
  await assert.rejects(call(wrap(throwing(error,name))),/实际执行结果未知/);
  assert.equal(journal.saved.size,0);
  assert.equal(journal.recoveryBlocked,true);
});

for(const source of ['host','tool'] as const)test(`${source} cancellation takes precedence over shell timeout`,async()=>{
  const controller=new AbortController();
  const {journal,wrap}=harness(source==='host'?controller.signal:undefined);
  const tool=wrap(throwing(new Error('Command timed out after 60 seconds'),'bash',()=>controller.abort('pause')));
  await assert.rejects(call(tool,'call',source==='tool'?controller.signal:undefined),/实际执行结果未知/);
  assert.equal(journal.interruptions[0]?.reason,'pause');
  assert.equal(journal.saved.size,0);
  assert.equal(journal.recoveryBlocked,true);
});

test('a failed timeout receipt write remains uncertain and does not return a false receipt',async()=>{
  const {journal,wrap}=harness();journal.failWrite=true;
  await assert.rejects(call(wrap(throwing(new Error('Command timed out after 60 seconds')))),/receipt write failed/);
  assert.equal(journal.interruptions[0]?.phase,'receipt_persistence');
  assert.equal(journal.interruptions[0]?.reason,'receipt_error');
  assert.equal(journal.recoveryBlocked,true);
});

for(const configured of [false,true])test(`real PI ${configured?'configured':'native'} bash timeout preserves output and allows the next call`,{skip:process.platform==='win32',timeout:10_000},async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'fate-bash-timeout-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const {journal,wrap}=harness();
  const db={platform:()=>({getSetting:async()=> 'bash'})} as unknown as Database;
  const definition=configured?await configuredBash(db,cwd,{}):createBashToolDefinition(cwd);
  const tool=wrap(definition as ToolDefinition);
  const context={cwd,sessionManager:SessionManager.inMemory(cwd)} as Parameters<ToolDefinition['execute']>[4];
  const result=await tool.execute('slow',{command:'printf partial-result; sleep 30',timeout:0.2},undefined,undefined,context);
  assert.equal(result.isError,true);
  assert.match(text(result),/partial-result/);
  assert.match(text(result),/Command timed out after 0.2 seconds/);
  assert.equal(journal.recoveryBlocked,false);
  const next=await tool.execute('next',{command:'printf next-result',timeout:2},undefined,undefined,context);
  assert.equal(next.isError,undefined);
  assert.equal(text(next),'next-result');
  assert.equal(journal.saved.size,2);
});
