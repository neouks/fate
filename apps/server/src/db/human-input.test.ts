import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Coordinator} from '../engine/coordinator.js';
import {effectiveToolDescription} from '../agent/tool-descriptions.js';
import {HUMAN_INPUT_RULES,humanInputUI} from '../pi/human-input.js';
import {goalIntegritySQL} from './goal-integrity-migration.js';
import {Database} from './index.js';
import {AGENT_HUMAN_INPUT_TIMEOUT_MS,effectiveHumanInputTimeoutMs,listHumanInputs,pendingHumanInputSources,respondHumanInput,waitForHumanInput} from './human-input.js';

test('Worker and Planner questions have a 10-minute hard limit',()=>{
  for(const role of ['worker','planner']){
    assert.equal(effectiveHumanInputTimeoutMs(role),AGENT_HUMAN_INPUT_TIMEOUT_MS);
    assert.equal(effectiveHumanInputTimeoutMs(role,20*60_000),AGENT_HUMAN_INPUT_TIMEOUT_MS);
    assert.equal(effectiveHumanInputTimeoutMs(role,30_000),30_000);
  }
  assert.equal(effectiveHumanInputTimeoutMs('mainagent'),null);
});

test('expired questions return control and old tool instructions are replaced',async()=>{
  const waiting:boolean[]=[];
  let interrupted=false;
  const ui=humanInputUI({} as Parameters<typeof humanInputUI>[0],async()=>({id:'expired',status:'expired'}),
    new AbortController().signal,value=>waiting.push(value),()=>{},()=>{interrupted=true;});
  assert.equal(await ui.select('方向',['A']),undefined);
  assert.deepEqual(waiting,[true,false]);
  assert.equal(interrupted,false);
  const previous='缺少只有用户才能提供的必要信息时，用 ask_user 等待回答；手机号、验证码等标记 sensitive=true。仅询问当前方向需要的信息，回答不扩大授权。取消或过期代表未获得信息，不得猜测答案或无变化地重复追问；收尾后不得提问。';
  assert.equal(effectiveToolDescription('ask_user',HUMAN_INPUT_RULES,previous).description,HUMAN_INPUT_RULES);
});

test('human questions expire and custom select replies remain visible (isolated PostgreSQL schema)',
  {skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
    const schema='human_input_'+randomUUID().replaceAll('-','');
    const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
    let coordinator:Coordinator|undefined,taskID:number|undefined,token:string|undefined;
    t.after(async()=>{
      if(coordinator&&taskID!==undefined&&token)await coordinator.release(taskID,token);
      await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();
    });
    for(const file of ['schema.sql','graph-maintenance.sql','intent-work-index.sql','planner-context-deltas.sql','graph-projection.sql','asset-context.sql','human-input.sql'])
      await db.query(readFileSync(new URL('./sql/'+file,import.meta.url),'utf8'));
    await db.query(goalIntegritySQL);
    const task=await db.tasks().createTaskWithOptions('Human input fixture','Verify waiting',{timeoutSeconds:0,coverageEnabled:false});
    taskID=task.id;
    await db.query("UPDATE tasks SET status='running' WHERE id=$1",[task.id]);
    coordinator=new Coordinator(db,3);
    token=await coordinator.acquire(task.id);assert.ok(token);
    const runtimeID=randomUUID();
    await db.query(`INSERT INTO runtime_role_configs(id,task_id,role,configured,effective,expires_at)
      VALUES($1,$2,'worker','{}','{}',now()+interval '20 minutes')`,[runtimeID,task.id]);
    const scope={taskID:task.id,runtimeID,role:'worker',turnID:'turn-1'};
    const pending=waitForHumanInput(db,scope,{question:'选择方向',kind:'select',options:['A'],timeout_ms:20*60_000},new AbortController().signal);
    let row:Record<string,any>|undefined;
    for(let i=0;i<100;i++){
      row=(await db.query('SELECT * FROM human_input_requests WHERE runtime_id=$1',[runtimeID])).rows[0];
      if(row)break;
      await delay(20);
    }
    assert.ok(row,'question should be persisted');
    assert.ok(new Date(row.expires_at).getTime()-new Date(row.created_at).getTime()<=AGENT_HUMAN_INPUT_TIMEOUT_MS);
    const custom=await respondHumanInput(db,task.id,String(row.id),{action:'answer',answer:'我需要选项之外的方案'});
    assert.equal(custom.answer,'我需要选项之外的方案');
    assert.equal((await pending).answer,'我需要选项之外的方案');
    await db.query('UPDATE human_input_requests SET sensitive=true WHERE id=$1',[row.id]);
    assert.equal((await listHumanInputs(db,task.id,String(row.id)))[0]?.answer,'我需要选项之外的方案');

    const oldID=randomUUID(),oldRuntime=randomUUID();
    await db.query(`INSERT INTO runtime_role_configs(id,task_id,role,configured,effective,expires_at)
      VALUES($1,$2,'planner','{}','{}',now()+interval '20 minutes')`,[oldRuntime,task.id]);
    await db.query(`INSERT INTO human_input_requests(id,task_id,runtime_id,role,turn_id,owner_key,owner_token,question,kind,created_at)
      VALUES($1,$2,$3,'planner','old-turn',$4,$5,'旧问题','input',now()-interval '11 minutes')`,
      [oldID,task.id,oldRuntime,String(task.id),token]);
    assert.equal((await listHumanInputs(db,task.id,oldID))[0]?.status,'expired');
    assert.equal((await pendingHumanInputSources(db,task.id)).length,0);

    const expiringRuntime=randomUUID();
    await db.query(`INSERT INTO runtime_role_configs(id,task_id,role,configured,effective,expires_at)
      VALUES($1,$2,'planner','{}','{}',now()+interval '20 minutes')`,[expiringRuntime,task.id]);
    const expired=await waitForHumanInput(db,{taskID:task.id,runtimeID:expiringRuntime,role:'planner',turnID:'timeout-turn'},
      {question:'等待用户回复',kind:'input',timeout_ms:1000},new AbortController().signal);
    assert.equal(expired.status,'expired');
  });
