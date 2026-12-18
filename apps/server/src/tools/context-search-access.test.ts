import assert from 'node:assert/strict';
import test from 'node:test';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import type {Database} from '../db/index.js';
import {readOperations} from '../db/operation-journal.js';
import {runContext} from './context.js';
import {contextSearchTool,searchContext} from './context-read.js';

function withoutStorage() {
  return {
    async query() { assert.fail('Rejected input must not query storage'); },
  } as unknown as Database;
}

test('operation and needs selectors reject fields reserved for graph searches', async () => {
  const ctx=runContext(withoutStorage(),1,1,'worker',{intentID:2});
  const tool=contextSearchTool(ctx);
  for(const source of ['operations','needs'] as const){
    const arguments_={source,types:['fact'],intent_id:2};
    assert.throws(()=>validateToolArguments(tool,{
      type:'toolCall',id:'test',name:tool.name,arguments:arguments_,
    }));
    assert.throws(()=>tool.prepareArguments?.(arguments_),/不支持字段：types/);
    await assert.rejects(searchContext(ctx,arguments_),/不支持字段：types/);
  }
});

test('an explicit operation selector cannot override the worker intent boundary', async () => {
  const ctx=runContext(withoutStorage(),1,1,'worker',{intentID:2});
  const tool=contextSearchTool(ctx);
  assert.throws(()=>tool.prepareArguments?.({source:'operations',intent_id:3}),/只能读取自己的操作记录/);
  await assert.rejects(searchContext(ctx,{source:'operations',intent_id:3}),/只能读取自己的操作记录/);
  await assert.rejects(readOperations(ctx,{intent_id:3,limit:2}),/Worker 只能读取自己的操作记录/);
});

test('canonical arguments keep existing source selectors and bind validation to the current task', () => {
  const ctx=runContext(withoutStorage(),1,1,'worker',{intentID:2});
  const worker=contextSearchTool(ctx);
  const planner=contextSearchTool({...ctx,role:'planner'});
  for(const [tool,args] of [
    [worker,{types:['fact'],intent_id:3}],
    [worker,{source:'operations',intent_id:2}],
    [worker,{source:'operations',limit:5}],
    [worker,{source:'needs',intent_id:2}],
    [planner,{source:'operations',intent_id:3}],
    [planner,{source:'planner_session',q:'sample',roles:['assistant']}],
  ] as const){
    assert.doesNotThrow(()=>validateToolArguments(tool,{type:'toolCall',id:'test',name:tool.name,arguments:args}));
    assert.doesNotThrow(()=>tool.prepareArguments?.(args));
  }
  for(const args of [{source:'planner_session'},{source:'operations',task_id:9},{source:'needs',task_id:9}]){
    assert.throws(()=>worker.prepareArguments?.(args),/当前角色不支持|仅限当前任务/);
  }
  assert.throws(()=>worker.prepareArguments?.({types:['activity'],match:'related'}),/不支持字段：match/);
});
