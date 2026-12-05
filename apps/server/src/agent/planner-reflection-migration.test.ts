import assert from 'node:assert/strict';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {PLANNER_DEFAULT_PROMPT} from './planner-default-prompt.js';
import {migratePlannerReflectionPrompt} from './planner-reflection-migration.js';
import {SERIES_ROLE_PROMPTS} from './series-exact-prompts.js';

function database(selected:string){
  const calls:string[]=[];
  let setting='';
  const tx={
    query:async (sql:string,params?:unknown[])=>{
      calls.push(sql);
      if(sql.includes('FROM agents a'))return {rows:[{id:1,template_text:selected}]};
      if(sql.includes('INSERT INTO agent_prompts')){
        assert.equal(params?.[1],PLANNER_DEFAULT_PROMPT);
        return {rows:[{id:2}]};
      }
      return {rows:[]};
    },
    platform:()=>({getSetting:async()=>setting,setSetting:async (_key:string,value:string)=>{setting=value;}}),
  };
  return {db:{transaction:async (run:(value:typeof tx)=>Promise<unknown>)=>run(tx)} as Database,calls,getSetting:()=>setting};
}

test('upgrades the selected old built-in Planner prompt once',async()=>{
  const fake=database(SERIES_ROLE_PROMPTS.planner);
  await migratePlannerReflectionPrompt(fake.db);
  assert.equal(fake.calls.some(sql=>sql.includes('INSERT INTO agent_prompts')),true);
  assert.equal(fake.calls.some(sql=>sql.includes('UPDATE agents SET current_prompt_id')),true);
  assert.equal(fake.getSetting(),'done');
  fake.calls.length=0;
  await migratePlannerReflectionPrompt(fake.db);
  assert.equal(fake.calls.some(sql=>sql.includes('INSERT INTO agent_prompts')),false);
});

test('keeps a selected custom Planner prompt',async()=>{
  const fake=database('用户自定义 Planner 提示词');
  await migratePlannerReflectionPrompt(fake.db);
  assert.equal(fake.calls.some(sql=>sql.includes('INSERT INTO agent_prompts')),false);
  assert.equal(fake.getSetting(),'done');
});
