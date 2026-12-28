import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {closeUsageOutbox,configureUsageOutbox} from './usage-meter.js';
import Fastify from 'fastify';
import pg from 'pg';
import {Database} from '../db/index.js';
import {postgresDSN} from '../config/index.js';
import {registerConfigRoutes} from '../http/routes/config.js';
import {makeModelResolver} from './modelResolver.js';
import {automaticWindow,readWindow,rememberWindow,reportedWindow} from './context-window.js';
import {detectModelOutputLimit,modelContextWindow} from './model-output-limit.js';
import {profilePolicy,validateProfilePolicy} from './profile-policy.js';

test('manual window wins over exact token readings, catalog and fallback',()=>{
  const p={model:'deepseek-flash',maxTokens:0,contextWindowK:0,detectedContextWindow:{tokens:1_048_576,source:'provider' as const}};
  assert.equal(profilePolicy(p).contextWindow,1_048_576);
  assert.equal(profilePolicy({...p,contextWindowK:258}).contextWindow,258000);
  assert.equal(profilePolicy({...p,contextWindowK:2000}).contextWindow,2_000_000);
  validateProfilePolicy({...p,contextWindowK:2000});
  assert.throws(()=>validateProfilePolicy({...p,contextWindowK:-1}));
  assert.equal(automaticWindow('deepseek-flash').source,'catalog');
  assert.deepEqual(automaticWindow('unlisted-deepseek-flash'),{tokens:128000,source:'default'});
  assert.equal(readWindow('not-json'),undefined);
  assert.equal(readWindow('{"tokens":-2,"source":"provider"}'),undefined);
});

test('only explicit window sizes count, never request sizes, quotas or output budgets',()=>{
  assert.equal(reportedWindow("400: This model's maximum context length is 1,048,576 tokens. However, you requested 1060537 tokens"),1048576);
  assert.equal(reportedWindow('prompt is too long: 220000 tokens > 200000 maximum'),200000);
  for(const text of ['requested 300000 tokens','HTTP 429 maximum context length is 40000 tokens','maximum output length is 32768 tokens','context_length_exceeded'])
    assert.equal(reportedWindow(text),undefined);
  for(const item of [{max_tokens:16384,max_completion_tokens:5000,max_output_tokens:5000},{input_token_limit:262144},{context_length:-5},{context_window:'1M'},{context_window:1.5}])
    assert.equal(modelContextWindow(item),undefined);
  assert.equal(modelContextWindow({context_length:200000,top_provider:{context_length:135000}}),135000);
  assert.equal(modelContextWindow({max_model_len:'131072'}),131072);
});

async function fixture(){
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(req.url!);
    res.setHeader('content-type','application/json');
    if(req.url==='/v1/models/alpha')res.end(JSON.stringify({id:'alpha',max_output_tokens:4096}));
    else if(req.url==='/v1/models')res.end(JSON.stringify({data:[{id:'not-alpha',context_window:11111},{id:'alpha',context_length:1048576}]}));
    else if(req.url==='/v1/chat/completions'){
      res.statusCode=400;
      res.end(JSON.stringify({error:{message:"This model's maximum context length is 262144 tokens.",type:'invalid_request_error'}}));
    }
    else {res.statusCode=404;res.end('{}');}
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const addr=server.address();assert.ok(addr&&typeof addr!=='string');
  return {requests,endpoint:{model:'alpha',format:'openai',baseURL:'http://127.0.0.1:'+addr.port+'/v1',apiKey:'test-only'},
    close:()=>{server.closeAllConnections();server.close();}};
}

test('coalesces metadata requests, joins detail with exact list entry and isolates API keys',async t=>{
  const {endpoint,requests,close}=await fixture();t.after(close);
  const results=await Promise.all(Array.from({length:4},()=>detectModelOutputLimit(endpoint)));
  for(const result of results){
    assert.equal(result.context_window,1048576);
    assert.equal(result.max_tokens,4096);
  }
  assert.equal(requests.length,2);
  assert.equal((await detectModelOutputLimit({...endpoint,apiKey:'other'})).context_window,1048576);
  assert.equal(requests.length,4);
  assert.equal((await detectModelOutputLimit({...endpoint,model:'unknown'})).context_window,undefined);
});

test('PostgreSQL profile, HTTP preview, model switch, stale responses and custom override',{skip:process.env.FATE_TEST_POSTGRES!=='1'},async t=>{
  const {endpoint,close}=await fixture();t.after(close);
  // Only the transaction client can reach this fixture. Fail on an out-of-band connection.
  const pool=new pg.Pool({connectionString:postgresDSN().dsn,max:1,connectionTimeoutMillis:1500});
  const client=await pool.connect();
  const db=new Database(pool,client);
  const app=Fastify();app.decorate('db',db);registerConfigRoutes(app);
  t.after(async()=>{await app.close();try{await client.query('ROLLBACK');}finally{client.release();await pool.end();}});
  const schema='window_'+randomUUID().replaceAll('-','');
  await db.query('BEGIN; CREATE SCHEMA '+schema+'; SET LOCAL search_path='+schema);
  for(const name of ['schema','usage-ledger','activity-outbox']){
    await db.query(readFileSync(new URL('../db/sql/'+name+'.sql',import.meta.url),'utf8'));
  }
  await db.platform().setSetting('llm_record','false');
  const post=async(path:string,payload:Record<string,unknown>)=>{
    const response=await app.inject({method:'POST',url:'/api/llm/'+path,payload});
    assert.equal(response.statusCode,200,response.body);return response.json();
  };
  const body={name:'isolated',model:endpoint.model,base_url:endpoint.baseURL,format:'openai'};
  const {id,effective}=await post('profiles',{...body,api_key:endpoint.apiKey});
  assert.equal(effective.contextWindow,1048576);
  const saved=(await db.platform().profileByID(id))!;
  const resolve=makeModelResolver(db);
  const runtime=await resolve(0,'pi',{profileID:id});
  const window=async()=>(await runtime.modelRuntime.resolveModel(runtime.model,[],{reason:'continuation',thinkingLevel:'off'})).model.contextWindow;
  assert.equal(await window(),1048576);
  const change={...body,id};
  assert.equal((await post('profiles',{...change,context_window_k:258})).effective.contextWindow,258000);
  assert.equal((await post('profiles',change)).effective.contextWindow,258000);
  // Exercise the PI provider and usage receipt hook, not just the parser.
  const dir=mkdtempSync(join(tmpdir(),'fate-window-'));
  configureUsageOutbox(db,dir);
  try{
    const failed=await post('test',{profile_id:id,streaming:false});
    assert.equal(failed.ok,false);
    assert.match(failed.error,/262144/);
    assert.deepEqual((await db.platform().profileByID(id))?.detectedContextWindow,{tokens:262144,source:'provider'});
  }finally{
    await closeUsageOutbox(db);
    rmSync(dir,{recursive:true,force:true});
  }
  assert.equal((await post('model-output-limit',{profile_id:id})).automatic_window.tokens,262144);
  assert.equal(await window(),258000);
  assert.equal(runtime.modelPolicy?.summaryTarget?.().contextWindow,258000);
  assert.equal((await post('profiles',{...change,context_window_k:0})).effective.contextWindow,262144);
  assert.equal(await window(),262144);
  assert.equal((await post('preview',{model:'alpha',context_window_k:0,detected_context_window:262144})).contextWindow,262144);
  assert.equal((await post('profiles',{...change,model:'unknown'})).effective.contextWindow,128000);
  await rememberWindow(db,saved,{tokens:262144,source:'provider'});
  assert.equal((await db.platform().profileByID(id))?.detectedContextWindow,undefined);
  assert.equal(await window(),128000);
  const profiles=(await app.inject('/api/llm/profiles')).json().profiles;
  assert.equal(profiles[0].effective.contextWindowSource,'default');
  assert.equal(profiles[0].api_key,'');

  // An older, uninspected standby must not shrink the primary's custom
  // window or lose its selection when its own metadata is first saved.
  await post('profiles',{...change,model:'unknown',context_window_k:1500});
  const standby=await db.platform().saveProfile({name:'standby',...endpoint});
  await db.platform().setActiveProfile(id);
  assert.equal((await db.platform().activeProfile())?.id,id);
  await db.platform().setSetting('llm_pool_enabled','true');
  const poolRuntime=await resolve(0,'pi');
  assert.equal(poolRuntime.model.contextWindow,1500000);
  const policy=poolRuntime.modelPolicy!;
  await policy.onResponse!({provider:'fate-p'+id,stopReason:'error',errorMessage:'HTTP 401'});
  assert.equal(await policy.failover!(),true);
  for(let i=0;i<2;i++){
    const routed=await poolRuntime.modelRuntime.resolveModel(poolRuntime.model,[],{reason:'continuation',thinkingLevel:'off'});
    assert.equal(routed.model.provider,'fate-p'+standby);
    assert.equal(routed.model.contextWindow,1048576);
    assert.equal(policy.summaryTarget!().contextWindow,1048576);
  }

  // TLS routing survives both save branches, old clients omitting tls, and explicit reset.
  const tls={serverName:'model.invalid',system:true};
  const ip={...body,base_url:'https://127.0.0.1:1/v1',name:'TLS',context_window_k:128};
  const created=await post('profiles',{...ip,tls,api_key:'test-key'});
  const update={...ip,id:created.id};
  assert.deepEqual((await db.platform().profileByID(created.id))?.tls,tls);
  await post('profiles',update);
  assert.deepEqual((await db.platform().profileByID(created.id))?.tls,tls);
  await post('profiles',{...update,tls:{system:true},api_key:'replacement'});
  const edited=(await db.platform().profileByID(created.id))!;
  assert.equal(edited.apiKey,'replacement');
  assert.deepEqual(edited.tls,{system:true});
  await post('profiles',{...update,tls:{}});
  await rememberWindow(db,edited,{tokens:4096,source:'metadata'});
  const cleared=(await db.platform().profileByID(created.id))!;
  assert.deepEqual(cleared.tls,{});
  assert.equal(cleared.detectedContextWindow,undefined);
});
