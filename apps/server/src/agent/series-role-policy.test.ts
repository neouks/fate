import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Database,openDatabase} from '../db/index.js';
import {systemRolePrompt,ROLE_PROMPTS,MAIN_PROMPT} from './prompts.js';
import {MAIN_DIRECTION_GUIDANCE,normalizeSeriesRoleInstructions} from './series-role-policy.js';
import {PLANNER_STRATEGY_GUIDANCE} from './planner-strategy.js';
import {WORKER_STRATEGY_GUIDANCE} from './worker-strategy.js';
import {migrateSeriesRolePrompts,SERIES_ROLE_MIGRATION} from './series-role-migration.js';
import previous from './fixtures/pre-series-role-policy.json' with {type:'json'};

const custom='用户要求：仅处理明确提供的离线样本，不访问网络。';
const before=(role:string)=>role==='mainagent'?MAIN_PROMPT.replace(MAIN_DIRECTION_GUIDANCE,'')+'\n'+custom:previous[role as 'worker'|'planner']+'\n'+custom;
test('Series policies reach defaults, old selections and overrides once; closing never restarts work',async()=>{
  for(const role of ['planner','worker','mainagent'] as const)for(const selected of [ROLE_PROMPTS[role],before(role),custom]){
    const db={platform:()=>({getAgentByKey:async()=>({id:1}),currentPrompt:async()=>selected})} as unknown as Database;
    const policy=role==='planner'?PLANNER_STRATEGY_GUIDANCE:role==='worker'?WORKER_STRATEGY_GUIDANCE:MAIN_DIRECTION_GUIDANCE;
    for(const override of [undefined,before(role)]){
      const active=await systemRolePrompt(db,role,{},false,override);
      assert.equal(active.split(policy).length-1,1);
      if(selected.includes(custom))assert(active.includes(custom));
      if(role!=='mainagent')assert(!active.includes(MAIN_DIRECTION_GUIDANCE));
      assert(!(await systemRolePrompt(db,role,{},true,override)).includes(policy));
    }
  }
  const old=previous.worker+'\n'+previous.planner;
  assert.equal(normalizeSeriesRoleInstructions(normalizeSeriesRoleInstructions(old)),normalizeSeriesRoleInstructions(old));
});
const dsn=process.env.TEST_SERIES_ROLES_DSN;
test('Series migration appends versions, keeps custom content and does not override deliberate rollback',{skip:!dsn&&'isolated PostgreSQL required'},async t=>{
  assert.match(new URL(dsn!).pathname,/^\/test_[a-z0-9_]+$/);process.env.SERIES_PG_DSN=dsn;
  const db=await openDatabase();t.after(()=>db.close());
  await db.query('DELETE FROM settings WHERE key=$1',[SERIES_ROLE_MIGRATION]);
  const selections=[];
  for(const role of ['planner','worker','mainagent'] as const){
    const agent=(await db.platform().getAgentByKey(role))!;
    const text=before(role),prompt=(await db.query(`INSERT INTO agent_prompts(agent_id,version,template_text,note,updated_by)
      SELECT $1,COALESCE(max(version),0)+1,$2,'fixture','test' FROM agent_prompts WHERE agent_id=$1 RETURNING id`,[agent.id,text])).rows[0]!;
    await db.query('UPDATE agents SET current_prompt_id=$2,wrapup_prompt=$3,task_timeout_wrapup_prompt=$3 WHERE id=$1',[agent.id,prompt.id,text]);
    selections.push({role,id:agent.id,prompt:prompt.id,text});
  }
  await migrateSeriesRolePrompts(db);
  const count=async()=>(await db.query('SELECT count(*) n FROM agent_prompts')).rows[0]!.n;
  const n=await count();await migrateSeriesRolePrompts(db);assert.equal(await count(),n);
  for(const s of selections){
    const actual=await db.platform().currentPrompt(s.id);assert(actual.includes(custom));
    if(s.role==='mainagent')assert(actual.includes(MAIN_DIRECTION_GUIDANCE));
    else assert.equal(actual,normalizeSeriesRoleInstructions(s.text));
    assert.equal((await db.query('SELECT template_text FROM agent_prompts WHERE id=$1',[s.prompt])).rows[0]!.template_text,s.text);
    const closing=(await db.query('SELECT wrapup_prompt,task_timeout_wrapup_prompt FROM agents WHERE id=$1',[s.id])).rows[0]!;
    assert.equal(closing.wrapup_prompt,normalizeSeriesRoleInstructions(s.text));assert.equal(closing.task_timeout_wrapup_prompt,closing.wrapup_prompt);
    await db.query('UPDATE agents SET current_prompt_id=$2 WHERE id=$1',[s.id,s.prompt]);await migrateSeriesRolePrompts(db);
    assert.equal(await db.platform().currentPrompt(s.id),s.text);
  }
});
