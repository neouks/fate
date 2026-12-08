import assert from 'node:assert/strict';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {authorizeTaskRequest} from '../egress/gateway.js';
import {runContext} from '../tools/context.js';
import {roleExecutionGuard} from './roles.js';

const pausedTask={status:'running',paused:true,queued:false};
const guardFor=(role:'mainagent'|'reporter'|'worker',task=pausedTask)=>{
  const db={tasks:()=>({getTask:async()=>task})} as unknown as Database;
  return roleExecutionGuard(runContext(db,14,20,role,role==='reporter'?{conversationID:7}:{}));
};
const call=(name:string)=>({toolName:name} as Parameters<ReturnType<typeof roleExecutionGuard>>[0]);

test('paused task keeps main-agent execution tools available',async()=>{
  const guard=guardFor('mainagent');
  assert.equal(await guard(call('context_get')),undefined);
  assert.equal(await guard(call('bash')),undefined);
});

test('paused and completed tasks permit Reporter to read, save and use bound tools',async()=>{
  for(const task of [pausedTask,{status:'done',paused:true,queued:false}]){
    const guard=guardFor('reporter',task);
    for(const name of ['get_finding','update_finding_report','bind_finding_traffic','http_request'])
      assert.equal(await guard(call(name)),undefined,name);
  }
});

test('scheduler Worker remains blocked when task is paused, queued or completed',async()=>{
  for(const task of [pausedTask,{...pausedTask,queued:true},{status:'done',paused:true,queued:false}]){
    assert.match((await guardFor('worker',task)(call('bash')))?.reason??'',/任务已暂停或结束/);
  }
});

test('completed task keeps main-agent execution tools available',async()=>{
  for(const name of ['bash','context_get','add_intent','dispatch_intents'])
    assert.equal(await guardFor('mainagent',{status:'done',paused:false,queued:false})(call(name)),undefined,name);
});

test('paused and completed tasks keep network access for leased conversations only',async()=>{
  for(const task of [pausedTask,{status:'done',paused:false,queued:false}]){
    const db={
      tasks:()=>({getTask:async()=>({...task,exploration_id:20})}),
      query:async(_sql:string,params:unknown[])=>({rowCount:params[1]==='valid'&&
        (params.length===2||params[2]===7&&params[3]===14)?1:0}),
    } as unknown as Database;
    await authorizeTaskRequest(db,14,'example.com',443,'main:14:0:valid');
    await authorizeTaskRequest(db,14,'example.com',443,'conversation:7:valid');
    await assert.rejects(authorizeTaskRequest(db,14,'example.com',443,'worker:5:valid'),/任务已暂停/);
    await assert.rejects(authorizeTaskRequest(db,14,'example.com',443,'conversation:7:expired'),/会话租约已失效/);
    await assert.rejects(authorizeTaskRequest(db,15,'example.com',443,'conversation:7:valid'),/不属于当前任务/);
  }
});
