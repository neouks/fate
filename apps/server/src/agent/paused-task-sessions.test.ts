import assert from 'node:assert/strict';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {runContext} from '../tools/context.js';
import {roleExecutionGuard} from './roles.js';

const pausedTask={status:'running',paused:true,queued:false};
const guardFor=(role:'mainagent'|'reporter'|'worker',task=pausedTask)=>{
  const db={tasks:()=>({getTask:async()=>task})} as unknown as Database;
  return roleExecutionGuard(runContext(db,14,20,role));
};
const call=(name:string)=>({toolName:name} as Parameters<ReturnType<typeof roleExecutionGuard>>[0]);

test('paused task keeps main-agent evidence reads available but blocks new execution',async()=>{
  const guard=guardFor('mainagent');
  assert.equal(await guard(call('context_get')),undefined);
  assert.match((await guard(call('bash')))?.reason??'',/任务已暂停/);
});

test('paused task permits Reporter to read evidence and save its report',async()=>{
  const guard=guardFor('reporter');
  for(const name of ['get_finding','update_finding_report','bind_finding_traffic'])
    assert.equal(await guard(call(name)),undefined,name);
  assert.match((await guard(call('http_request')))?.reason??'',/任务已暂停/);
});

test('Reporter exception does not admit a queued or ended task',async()=>{
  for(const task of [{...pausedTask,queued:true},{status:'done',paused:true,queued:false}]){
    const guard=guardFor('reporter',task);
    assert.match((await guard(call('update_finding_report')))?.reason??'',/任务已暂停或结束/);
  }
});
