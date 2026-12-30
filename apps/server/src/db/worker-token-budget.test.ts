import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import {Database} from './index.js';
import {postgresDSN} from '../config/index.js';
import {checkWorkerTokenBudget,readWorkerTokenBudget,readWorkerUsageBlocker,workerRequestMaxTokens,WORKER_CACHE_READ_PERCENT} from './worker-token-budget.js';

test('worker execution budgets isolate runs and charge reported usage without failed request reservations',
  {skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:15000},async t=>{
    const schema='budget_test_'+randomUUID().replaceAll('-','');
    const dsn=postgresDSN().dsn,admin=new pg.Client({connectionString:dsn});
    await admin.connect();await admin.query('CREATE SCHEMA '+schema);
    const db=new Database(new pg.Pool({connectionString:dsn,options:'-c search_path='+schema}));
    t.after(async()=>{await db.close();try{await admin.query('DROP SCHEMA '+schema+' CASCADE');}finally{await admin.end();}});
    const sql=readFileSync(new URL('./sql/usage-ledger.sql',import.meta.url),'utf8');
    await db.query(sql.slice(0,sql.indexOf('ALTER TABLE')));
    await db.query("CREATE TABLE settings(key text PRIMARY KEY,value text,updated_at timestamptz DEFAULT now()); INSERT INTO settings(key,value) VALUES('worker_total_token_limit','10000')");
    const scope={taskID:1,intentID:2,role:'worker',runtimeID:'fixture-runtime',turnID:'fixture-turn'};
    const insert=async(id:string,usage:Record<string,unknown>,status='completed',quality='complete',source='provider')=>db.query(
      `INSERT INTO llm_usage_ledger(request_id,task_id,intent_id,runtime_id,turn_id,scope_key,role,model,status,usage,quality,source,created_at,finished_at)
        VALUES($1,1,2,'fixture-runtime','fixture-turn','fixture-runtime','worker','fixture',$2,$3,$4,$5,now(),now())`,[id,status,usage,quality,source]);
    const measured={input:100,output:20,cacheRead:1000,cacheWrite:30};
    await insert('physical',measured);await insert('native-duplicate',measured,'completed','complete','native_response');
    for(const [percent,used] of [[0,150],[10,250],[100,1150]]){
      await db.platform().setSetting(WORKER_CACHE_READ_PERCENT,String(percent));
      const budget=(await readWorkerTokenBudget(db,scope,1000))!;
      assert.equal(budget.measured,1150);
      assert.equal(budget.used,used);
      assert.equal(budget.cacheReadDiscount,1150-used);
      assert.equal(budget.unverifiedCalls,0);
    }
    await db.query('TRUNCATE llm_usage_ledger');
    await db.platform().setSetting(WORKER_CACHE_READ_PERCENT,'10');
    await insert('rounding',{input:0,output:0,cacheRead:1,cacheWrite:0});
    assert.equal((await readWorkerTokenBudget(db,scope))!.used,1);
    await db.query('TRUNCATE llm_usage_ledger');
    await db.platform().setSetting(WORKER_CACHE_READ_PERCENT,'0');
    await insert('partial',{input:100,output:10,cacheRead:900,cacheWrite:0,inputTotal:1000,
      _input_total_known:true,_cache_read_known:false,_known_fields:['input','output'],_budget_ceiling:2000},'failed','partial');
    const uncertain=(await readWorkerTokenBudget(db,scope))!;
    assert.equal(uncertain.used,1010);
    assert.equal(uncertain.cacheReadDiscount,0);
    assert.equal(uncertain.unverifiedCalls,1);
    assert.equal(uncertain.closing,false);
    // No receipt, no fabricated spend: even a very large former ceiling is ignored.
    await insert('failed-unknown',{_budget_ceiling:10000000},'failed','unknown');
    await insert('aborted-unknown',{},'aborted','unknown');
    await insert('not-sent',{},'failed','not_sent');
    const failures=(await readWorkerTokenBudget(db,scope,1000))!;
    assert.equal(failures.used,1010);
    assert.equal(failures.unverifiedCalls,3);
    assert.equal(failures.closing,false);
    // Complete failures and partial failures with known cache reads still count.
    await insert('failed-complete',measured,'failed');
    await insert('aborted-partial',{...measured,inputTotal:1130,_input_total_known:true,_cache_read_known:true},'aborted','partial');
    assert.equal((await readWorkerTokenBudget(db,scope))!.used,1310);
    await db.query("DELETE FROM llm_usage_ledger WHERE request_id<>'partial'");
    await db.query("UPDATE llm_usage_ledger SET status='running'");
    await assert.rejects(readWorkerTokenBudget(db,scope),/尚未结算/);
    await db.query(`CREATE TABLE runtime_role_configs(id text PRIMARY KEY,expires_at timestamptz,finished_at timestamptz,effective jsonb);
      CREATE TABLE llm_request_attempts(id bigint PRIMARY KEY,task_id bigint,request_id text,error text);
      INSERT INTO runtime_role_configs VALUES('fixture-runtime',now()+interval '5 minutes',NULL,'{}');
      INSERT INTO llm_request_attempts VALUES(42,1,'partial','供应用量回执缺失');
      UPDATE llm_usage_ledger SET runtime_id='fixture-runtime',audit_id=42`);
    assert.deepEqual(await readWorkerUsageBlocker(db,1,'fixture-turn'),{audit_id:'42',cause:'pending',error:'供应用量回执缺失'});
    await db.query("UPDATE runtime_role_configs SET expires_at=now()-interval '1 second'");
    assert.equal((await readWorkerUsageBlocker(db,1,'fixture-turn'))?.cause,'executor_expired');
    await db.query("UPDATE runtime_role_configs SET finished_at=now()");
    assert.equal((await readWorkerUsageBlocker(db,1,'fixture-turn'))?.cause,'incomplete');
    await db.query(`UPDATE runtime_role_configs SET effective='{"stop_reason":"executor_expired"}';
      UPDATE llm_usage_ledger SET status='aborted'`);
    assert.equal(await readWorkerUsageBlocker(db,1,'fixture-turn'),undefined,'Final provider failures do not reserve unreported tokens');
    await db.query("UPDATE llm_usage_ledger SET source='request_audit',quality='unknown'");
    assert.equal((await readWorkerUsageBlocker(db,1,'fixture-turn'))?.cause,'executor_expired');
    await assert.rejects(readWorkerTokenBudget(db,scope),/尚未结算/);
    await db.query('DELETE FROM llm_request_attempts');
    assert.deepEqual(await readWorkerUsageBlocker(db,1,'fixture-turn'),{audit_id:'42',cause:'executor_expired',error:null});
    assert.equal(await readWorkerUsageBlocker(db,1,'other-turn'),undefined);
    await insert('native-first',measured,'completed','complete','native_response');
    await insert('native-second',measured,'completed','complete','native_response');
    assert.equal((await readWorkerUsageBlocker(db,1,'fixture-turn'))?.cause,'history_gap');
    await db.query('TRUNCATE llm_usage_ledger');
    const budget=(await readWorkerTokenBudget(db,scope))!;
    assert.throws(()=>workerRequestMaxTokens({...budget,remaining:999},{contextWindow:1000,maxTokens:8192}),/不足以容纳/);
    assert.equal(workerRequestMaxTokens({...budget,remaining:1500},{contextWindow:1000,maxTokens:8192}),500);
    await insert('spent',{input:8000,output:1000,cacheRead:0,cacheWrite:0});
    assert.equal((await readWorkerTokenBudget(db,scope,100))!.closing,true);
    await db.query("UPDATE llm_usage_ledger SET purpose='compaction',profile_id=2 WHERE request_id='spent'");
    await insert('fallback',{input:900,output:100,cacheRead:0,cacheWrite:0});
    await assert.rejects(db.transaction(tx=>checkWorkerTokenBudget(tx,scope)),/额度已达到/);
    // A resumed run of the same intent and another Worker both start fresh.
    const resumed={...scope,runtimeID:'resumed'};
    assert.equal((await readWorkerTokenBudget(db,resumed))!.used,0);
    assert.equal((await readWorkerTokenBudget(db,{...scope,intentID:3,runtimeID:'other-worker'}))!.used,0);
    await db.query("UPDATE llm_usage_ledger SET status='running',quality='unknown' WHERE request_id='spent'");
    await assert.rejects(readWorkerTokenBudget(db,scope),/尚未结算/);
    assert.equal((await readWorkerTokenBudget(db,resumed))!.used,0);
    // The admission lock serializes one run without locking another Worker/run.
    await db.transaction(async first=>{
      await checkWorkerTokenBudget(first,resumed);
      await db.transaction(async second=>{
        await second.query("SET LOCAL lock_timeout='100ms'");
        assert.equal((await checkWorkerTokenBudget(second,{...scope,runtimeID:'other-worker'}))!.used,0);
      });
      await assert.rejects(db.transaction(async second=>{
        await second.query("SET LOCAL lock_timeout='100ms'");
        await checkWorkerTokenBudget(second,resumed);
      }),/lock timeout/);
    });
    await db.query('TRUNCATE llm_usage_ledger');
    await db.platform().setSetting(WORKER_CACHE_READ_PERCENT,'101');
    await assert.rejects(readWorkerTokenBudget(db,scope),/缓存读取计入比例/);
  });


test('configured Worker budgets require a run identity; unlimited and non-worker calls remain supported',async()=>{
  let limit='10000';
  const db={platform:()=>({getSetting:async()=>limit})} as unknown as Database;
  const scope={taskID:1,intentID:2,role:'worker'};
  await assert.rejects(readWorkerTokenBudget(db,scope),/缺少 Worker 执行标识/);
  await assert.rejects(checkWorkerTokenBudget(db,scope),/缺少 Worker 执行标识/);
  assert.equal(await readWorkerTokenBudget(db,{...scope,role:'planner'}),undefined);
  limit='0';
  assert.equal(await checkWorkerTokenBudget(db,scope),undefined);
});
