import assert from 'node:assert/strict';
import test from 'node:test';
import {mergedGrants,MERGED_TOOL_NAMES} from './tool-merge-migration.js';
import {toolIdentity} from './tool-registry.js';
import {SERIES_ROLE_PROMPTS} from './series-exact-prompts.js';
import type {Database} from '../db/index.js';
import {hintTool} from '../tools/hints.js';
import {runContext} from '../tools/context.js';
import {availableDomainTools} from '../tools/index.js';

test('merged tools retain effective role grants without enabling disabled legacy entries',()=>{
  assert.deepEqual(mergedGrants(
    {enabled:true,agents:['worker']},{enabled:true,agents:['pentest']}),
    {enabled:true,agents:['worker','pentest']});
  assert.deepEqual(mergedGrants(
    {enabled:true,agents:['worker']},{enabled:false,agents:['pentest']}),
    {enabled:true,agents:['worker']});
  assert.deepEqual(mergedGrants(
    {enabled:false,agents:['worker']},{enabled:true,agents:['pentest']}),
    {enabled:false,agents:['worker','pentest']});
  assert.deepEqual(mergedGrants(
    {enabled:false,agents:['worker']},{enabled:false,agents:['pentest']}),
    {enabled:false,agents:['worker']});
});

test('retired duplicate names resolve to the active tool identities',()=>{
  for(const [legacy,canonical] of Object.entries(MERGED_TOOL_NAMES)){
    assert.equal(toolIdentity(legacy).implementation_status,'retired');
    assert.equal(toolIdentity(legacy).canonical_name,canonical);
    assert.equal(toolIdentity(canonical).implementation_status,'active');
  }
});

test('platform hint keeps an explicit task ID while task-bound hints do not accept one',()=>{
  const db={} as Database;
  const auto=hintTool(runContext(db,0,0,'auto'));
  const planner=hintTool(runContext(db,14,20,'planner'));
  assert.equal(auto.name,'add_hint');
  assert.deepEqual((auto.parameters as {required:string[]}).required,['task_id','message']);
  assert.equal(planner.name,'add_hint');
  assert.deepEqual((planner.parameters as {required:string[]}).required,['message']);
  assert.equal(Object.hasOwn((planner.parameters as {properties:object}).properties,'task_id'),false);
  assert.match(SERIES_ROLE_PROMPTS.auto,/add_hint 给任务注入提示/);
  assert.match(SERIES_ROLE_PROMPTS.pentest,/report_finding/);
});

test('a task-bound Auto session loads add_hint only once',()=>{
  const db={} as Database;
  const names=availableDomainTools(runContext(db,14,20,'auto',{hooks:{platform:{} as never}})).map(tool=>tool.name);
  assert.equal(names.filter(name=>name==='add_hint').length,1);
});
