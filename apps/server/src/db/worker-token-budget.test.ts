import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import {Database} from './index.js';
import {postgresDSN} from '../config/index.js';
import {readWorkerTokenBudget,readWorkerUsageBlocker,workerRequestMaxTokens,WORKER_CACHE_READ_PERCENT} from './worker-token-budget.js';

test('cache budget discounts only verified canonical reads and retains request reservations',
  {skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:15000},async t=>{
    const schema='budget_test_'+randomUUID().replaceAll('-','');
    const dsn=postgresDSN().dsn,admin=new pg.Client({connectionString:dsn});
    await admin.connect();await admin.query('CREATE SCHEMA '+schema);
    const db=new Database(new pg.Pool({connectionString:dsn,options:'-c search_path='+schema}));
    t.after(async()=>{await db.close();try{await admin.query('DROP SCHEMA '+schema+' CASCADE');}finally{await admin.end();}});
    const sql=readFileSync(new URL('./sql/usage-ledger.sql',import.meta.url),'utf8');
    await db.query(sql.slice(0,sql.indexOf('ALTER TABLE')));
    await db.query("CREATE TABLE settings(key text PRIMARY KEY,value text,updated_at timestamptz DEFAULT now()); INSERT INTO settings(key,value) VALUES('worker_total_token_limit','10000')");
    const scope={taskID:1,intentID:2,role:'worker'};
    const insert=async(id:string,usage:Record<string,unknown>,status='completed',quality='complete',source='provider')=>db.query(
      `INSERT INTO llm_usage_ledger(request_id,task_id,intent_id,scope_key,role,model,status,usage,quality,source,created_at,finished_at)
        VALUES($1,1,2,'fixture','worker','fixture',$2,$3,$4,$5,now(),now())`,[id,status,usage,quality,source]);
    const measured={input:100,output:20,cacheRead:1000,cacheWrite:30};
    await insert('physical',measured);await insert('native-duplicate',measured,'completed','complete','native_response');
    for(const [percent,used] of [[0,150],[10,250],[100,1150]]){
      await db.platform().setSetting(WORKER_CACHE_READ_PERCENT,String(percent));
      const budget=(await readWorkerTokenBudget(db,scope,1000))!;
      assert.equal(budget.measured,1150);
      assert.equal(budget.used,used);
      assert.equal(budget.cacheReadDiscount,1150-used);
      assert.equal(budget.unverifiedReserve,0);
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
    assert.equal(uncertain.used,2000);
    assert.equal(uncertain.cacheReadDiscount,0);
    assert.equal(uncertain.unverifiedReserve,990);
    await db.query("UPDATE llm_usage_ledger SET status='running'");
    await assert.rejects(readWorkerTokenBudget(db,scope),/尚未结算/);
    await db.query(`CREATE TABLE runtime_role_configs(id text PRIMARY KEY,expires_at timestamptz,finished_at timestamptz,effective jsonb);
      CREATE TABLE llm_request_attempts(id bigint PRIMARY KEY,task_id bigint,request_id text,error text);
      INSERT INTO runtime_role_configs VALUES('fixture-runtime',now()+interval '5 minutes',NULL,'{}');
      INSERT INTO llm_request_attempts VALUES(42,1,'partial','供应用量回执缺失');
      UPDATE llm_usage_ledger SET runtime_id='fixture-runtime',audit_id=42`);
    assert.deepEqual(await readWorkerUsageBlocker(db,1,2),{audit_id:'42',cause:'pending',error:'供应用量回执缺失'});
    await db.query("UPDATE runtime_role_configs SET expires_at=now()-interval '1 second'");
    assert.equal((await readWorkerUsageBlocker(db,1,2))?.cause,'executor_expired');
    await db.query("UPDATE runtime_role_configs SET finished_at=now()");
    assert.equal((await readWorkerUsageBlocker(db,1,2))?.cause,'incomplete');
    await db.query(`UPDATE runtime_role_configs SET effective='{"stop_reason":"executor_expired"}';
      UPDATE llm_usage_ledger SET status='aborted'`);
    assert.equal(await readWorkerUsageBlocker(db,1,2),undefined,'A provider receipt with a known budget reserve is covered');
    await db.query("UPDATE llm_usage_ledger SET source='request_audit',quality='unknown'");
    assert.equal((await readWorkerUsageBlocker(db,1,2))?.cause,'executor_expired');
    await assert.rejects(readWorkerTokenBudget(db,scope),/尚未结算/);
    await db.query('DELETE FROM llm_request_attempts');
    assert.deepEqual(await readWorkerUsageBlocker(db,1,2),{audit_id:'42',cause:'executor_expired',error:null});
    assert.equal(await readWorkerUsageBlocker(db,1,3),undefined);
    await insert('native-first',measured,'completed','complete','native_response');
    await insert('native-second',measured,'completed','complete','native_response');
    assert.equal((await readWorkerUsageBlocker(db,1,2))?.cause,'history_gap');
    await db.query('TRUNCATE llm_usage_ledger');
    const budget=(await readWorkerTokenBudget(db,scope))!;
    assert.throws(()=>workerRequestMaxTokens({...budget,remaining:999},{contextWindow:1000,maxTokens:8192}),/不足以容纳/);
    assert.equal(workerRequestMaxTokens({...budget,remaining:1500},{contextWindow:1000,maxTokens:8192}),500);
    await db.platform().setSetting(WORKER_CACHE_READ_PERCENT,'101');
    await assert.rejects(readWorkerTokenBudget(db,scope),/缓存读取计入比例/);
  });
