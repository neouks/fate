import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {createAssistantMessageEventStream,type AssistantMessage,type Model,type Provider} from '@earendil-works/pi-ai';
import {Database} from '../db/index.js';
import {postgresDSN} from '../config/index.js';
import {readWorkerTokenBudget,WORKER_TOKEN_LIMIT} from '../db/worker-token-budget.js';
import {meterProvider,configureUsageOutbox,closeUsageOutbox,type MeterContext} from './usage-meter.js';

test('physical retries charge their receipts to one Worker run and a resumed run starts fresh',
  {skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:15000},async t=>{
    const schema='meter_test_'+randomUUID().replaceAll('-','');
    const connectionString=postgresDSN().dsn,admin=new pg.Client({connectionString});
    await admin.connect();await admin.query('CREATE SCHEMA '+schema);
    const db=new Database(new pg.Pool({connectionString,options:'-c search_path='+schema}));
    const directory=await mkdtemp(path.join(tmpdir(),'fate-worker-budget-'));
    configureUsageOutbox(db,directory);
    t.after(async()=>{
      await closeUsageOutbox(db);await db.close();
      try{await admin.query('DROP SCHEMA '+schema+' CASCADE');}finally{await admin.end();await rm(directory,{recursive:true,force:true});}
    });
    await db.query(`CREATE TABLE settings(key text PRIMARY KEY,value text,updated_at timestamptz DEFAULT now());
      INSERT INTO settings(key,value) VALUES('worker_total_token_limit','10000'),('llm_record','false');
      CREATE TABLE activity_outbox_identity(singleton boolean,identity text);
      INSERT INTO activity_outbox_identity VALUES(true,gen_random_uuid()::text);
      CREATE TABLE runtime_role_configs(id text PRIMARY KEY,effective jsonb,expires_at timestamptz,finished_at timestamptz);
      INSERT INTO runtime_role_configs VALUES('run-a','{}',now()+interval '5 minutes',NULL),('run-b','{}',now()+interval '5 minutes',NULL);
      CREATE TABLE llm_profiles(id bigint,name text);
      CREATE TABLE activity(id bigint,node_id bigint,worker text);
      CREATE TABLE llm_request_attempts(id bigserial PRIMARY KEY,task_id bigint,conversation_id bigint,role text,
        profile_id bigint,model text,status text,purpose text,runtime_id text,usage jsonb,error text,
        created_at timestamptz DEFAULT now(),finished_at timestamptz)`);
    const sql=readFileSync(new URL('../db/sql/usage-ledger.sql',import.meta.url),'utf8');
    await db.query(sql.slice(0,sql.indexOf('CREATE OR REPLACE FUNCTION capture_activity_usage')));
    let scope:MeterContext={taskID:1,intentID:2,turnID:'turn-a',runtimeID:'run-a',role:'worker',purpose:'conversation'};
    let calls=0;
    const model={id:'fixture',provider:'fixture',api:'openai-completions',contextWindow:1000,maxTokens:5000} as Model<'openai-completions'>;
    const streamSimple:Provider['streamSimple']=(requestModel,_messages,options)=>{
      calls++;
      assert.equal(options?.maxRetries,0);
      assert.equal(requestModel.maxTokens,options?.maxTokens);
      const stream=createAssistantMessageEventStream();
      const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[],timestamp:Date.now(),
        stopReason:'error',errorMessage:'fixture interrupted stream',
        usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}} as AssistantMessage;
      void(async()=>{
        await options?.onPayload?.({},requestModel);
        await options?.onProviderStreamEvent?.({usage:{prompt_tokens:100,completion_tokens:10}},requestModel);
        stream.push({type:'error',reason:'error',error:message});
      })().catch(error=>stream.push({type:'error',reason:'error',error:{...message,errorMessage:String(error)}}));
      return stream;
    };
    const provider=meterProvider(db,{streamSimple} as Provider,
      {id:0,name:'fixture',model:'fixture',baseURL:'https://example.invalid',apiKey:'',contextWindowK:1,maxTokens:5000},()=>scope);
    const request=()=>provider.streamSimple(model,{messages:[]}).result();
    for(let i=0;i<3;i++){
      if(i===2)scope={...scope,purpose:'compaction'};
      assert.match((await request()).errorMessage!,/fixture interrupted/);
    }
    const budget=(await readWorkerTokenBudget(db,scope,1000))!;
    assert.equal(budget.used,330);
    assert.equal(budget.unverifiedCalls,3);
    assert.equal(budget.closing,false);
    const receipts=(await db.query('SELECT runtime_id,quality,usage FROM llm_usage_ledger')).rows;
    assert.equal(receipts.length,3);
    assert.ok(receipts.every(r=>r.runtime_id==='run-a'&&r.quality==='partial'&&!('_budget_ceiling' in r.usage)));
    await db.platform().setSetting(WORKER_TOKEN_LIMIT,'330');
    assert.match((await request()).errorMessage!,/单次执行 token 额度已达到/);
    assert.equal(calls,3,'Budget exhaustion must stop before the provider is called');
    await db.platform().setSetting(WORKER_TOKEN_LIMIT,'10000');
    scope={...scope,runtimeID:'run-b',turnID:'turn-b',purpose:'conversation'};
    assert.equal((await readWorkerTokenBudget(db,scope))!.used,0);
    await request();
    assert.equal(calls,4);
    assert.equal((await readWorkerTokenBudget(db,scope))!.used,110);
  });
