import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import pg from 'pg';
import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import {postgresDSN} from '../src/config/index.js';
import {Database, openDatabase} from '../src/db/index.js';
import {registerLLMManagementRoutes} from '../src/http/routes/llm-management.js';
import {flashCostEstimate, isOfficialDeepSeekFlash} from '../src/pi/deepseek-pricing.js';
import {buildModelSource} from '../src/pi/providerFromProfile.js';
import {AgentRunner} from '../src/pi/runner.js';
import {closeUsageOutbox, configureUsageOutbox, meterProvider} from '../src/pi/usage-meter.js';

const profileID = Number(process.argv[2]);
const output = process.argv[3];
assert(Number.isSafeInteger(profileID) && profileID > 0 && output, 'Usage: tsx scripts/verify-pi-wire-recording-live.mts PROFILE_ID OUTPUT.json');
const dsn = new URL(postgresDSN().dsn);
const pool = new pg.Pool({connectionString: dsn.href, options: '-c default_transaction_read_only=on -c statement_timeout=5000'});
const profile = await new Database(pool).platform().profileByID(profileID).finally(() => pool.end());
assert(profile && isOfficialDeepSeekFlash(profile.model, profile.baseURL), 'A configured official DeepSeek Flash profile is required');

const root = await mkdtemp(join(tmpdir(), 'fate-wire-fixture-'));
const dbName = 'test_llm_wire_' + randomUUID().replaceAll('-', '');
const admin = new pg.Client({connectionString: dsn.href});
const testDSN = new URL(dsn);
testDSN.pathname = '/' + dbName;
let isolated: Database | undefined;
let created = false;
let physical = 0;
const phases: string[] = [];
const verified: unknown[] = [];
const conditions = 'INVENTORY_CHECKPOINT_RULE\nKeep the current request and completed record IDs. Preserve exact quantities when already verified. Do not copy the catalog or unrelated tool descriptions.';
const inventory = Array.from({length: 48}, (_, id) => ({
  id, quantity: (37 * id) % 99 + 1, category: ['hardware','textile','paper'][id % 3],
  warehouse: ['North','South','West'][id % 3], batch: `LOT-${1000 + 17 * id}`,
  audit_rule: 'Use the row ID to read the current quantity before recording a new result.',
}));
try {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${dbName}"`);
  created = true;
  process.env.SERIES_PG_DSN = testDSN.href;
  const db = isolated = await openDatabase();
  configureUsageOutbox(db, join(root, 'outbox'));
  await db.platform().setBool('llm_record', true);
  const exp = await db.createExploration('Synthetic invoice and inventory fixture', 'Synthetic inventory');
  const taskID = Number((await db.query("INSERT INTO tasks(exploration_id,description,goal) VALUES($1,'Synthetic inventory fixture','Verify recorded quantities') RETURNING id", [exp])).rows[0]!.id);

  for (const role of ['planner','worker'] as const) {
    let id = 0;
    let phase = `${role}:cold`;
    let purpose: 'conversation' | 'compaction' = 'conversation';
    let lookups = 0;
    const fixedPrompt = `Fixture ${randomUUID()}. You only reconcile local synthetic inventory. For each latest user request, call inventory_lookup exactly once with that single ID. After the tool returns, output only JSON {"id":integer,"quantity":integer}, with no explanation. Never process other IDs. A fresh request always requires a lookup.`;
    const catalog = JSON.stringify(inventory.map(({quantity: _quantity, ...row}) => row));
    const tool: ToolDefinition = {
      name: 'inventory_lookup', label: 'Local fixture lookup', description: 'Read the synthetic inventory row for exactly one record ID.',
      parameters: {type:'object',properties:{id:{type:'integer',minimum:0,maximum:47}},required:['id'],additionalProperties:false},
      execute: async (_call,args) => {
        assert.equal(args.id,id);
        lookups++;
        const row = inventory[id]!;
        return {content:[{type:'text',text:JSON.stringify({id:row.id,quantity:row.quantity,ref:`fixture:${row.id}`})}],details:{}};
      },
    };
    const signal = AbortSignal.timeout(90_000);
    const open = async () => {
      const source = await buildModelSource({...profile, maxTokens:2048});
      const {modelRuntime, model} = source;
      const provider = modelRuntime.getProvider(model.provider)!;
      await modelRuntime.registerNativeProvider(meterProvider(db,provider,{id:0,name:'isolated-flash-fixture',model:model.id,apiKey:profile.apiKey},
        () => ({taskID,role,purpose})));
      return AgentRunner.create({...source,cwd:root,agentDir:root,resumeSessionPath:join(root,role+'.jsonl'),signal,
        systemPrompt:fixedPrompt,contextLayout:'stable-prefix-v7',contextPrefix:async()=>catalog,
        persistBoundaryContext:true,boundaryContext:async()=>'{"mode":"inventory verification"}',
        toolAllowlist:[tool.name],customTools:[tool],maxTurns:32,
        ...(role==='worker'?{platform:{role,taskID,policy:{version:'domain-v1',compaction:'native',mcpLoading:'direct'}}}:{}),
        compactionSettings:{keepRecentTokens:128},summaryTargetTokens:512,compactionInstructions:conditions,
        modelPolicy:{onResponse:async()=>{},retry:async()=>false,setPurpose(value){purpose=value;}},
        onRequestSize:()=>{assert(++physical<=32,'Fixture request cap exceeded');phases.push(purpose==='compaction'?'worker:compaction':phase);},
      });
    };
    let runner = await open();
    try {
      for (let n = 0; n < 5; n++) {
        phase = `${role}:${n===0?'cold':n===3?'resume':n===4&&role==='worker'?'after-compaction':'steady'}`;
        if (n === 3) { await runner.dispose(); runner = await open(); }
        if (n === 4 && role === 'worker') {
          const before = await readFile(join(root,role+'.jsonl'),'utf8');
          await runner.compact();
          assert.equal(runner.compactionDiagnostics.completed,1);
          assert((await readFile(join(root,role+'.jsonl'),'utf8')).startsWith(before));
        }
        id = (role === 'planner' ? 0 : 16) + n;
        const previous = lookups;
        const result = await runner.prompt(JSON.stringify({id}));
        assert.equal(result.stopReason,'completed');
        assert.deepEqual(JSON.parse(result.lastAssistantText??''),{id,quantity:inventory[id]!.quantity});
        assert.equal(lookups,previous+1);
        verified.push({role,phase,id});
      }
    } finally { await runner.dispose(); }
  }

  // Recreate the old duplicate on this synthetic summary only. The provider's
  // own token counters measure the overhead on the matching request shape.
  const summaryRaw = (await db.query(`SELECT r.raw_request FROM llm_recordings r JOIN llm_request_attempts a ON a.id=r.audit_id
    WHERE a.task_id=$1 AND a.purpose='compaction' ORDER BY a.id DESC LIMIT 1`,[taskID])).rows[0]?.raw_request;
  assert(typeof summaryRaw === 'string');
  const summaryPayload = JSON.parse(summaryRaw) as {max_tokens:number;messages:{role:'user'|'system';content:unknown}[]};
  const baseline = await buildModelSource({...profile,maxTokens:2048});
  await baseline.modelRuntime.registerNativeProvider(meterProvider(db,baseline.modelRuntime.getProvider(baseline.model.provider)!,
    {id:0,name:'isolated-flash-fixture',model:baseline.model.id,apiKey:profile.apiKey},()=>({taskID,role:'fixture_baseline',purpose:'compaction'})));
  const summaryMessages = summaryPayload.messages.map((message,index) => {
    assert(message.role==='user'||message.role==='system');
    const content = typeof message.content==='string' ? message.content : Array.isArray(message.content)
      ? message.content.map(block=>{assert(block.type==='text'&&typeof block.text==='string');return block.text;}).join('') : '';
    assert(content);
    return {role:message.role,content,timestamp:index} as const;
  });
  assert.equal(summaryMessages[0]?.role,'system');
  summaryMessages[0]={...summaryMessages[0]!,content:conditions+'\n\n'+summaryMessages[0]!.content};
  const duplicate=await baseline.modelRuntime.completeSimple(baseline.model,{messages:summaryMessages},
    {maxTokens:summaryPayload.max_tokens,signal:AbortSignal.timeout(45_000),onPayload:()=>{assert(++physical<=32);phases.push('baseline:duplicate-compaction');}});
  assert.equal(duplicate.stopReason,'stop');

  const app = Fastify();
  app.decorate('db',db);
  registerLLMManagementRoutes(app);
  try {
    const list = await app.inject(`/api/llm/records?task=${taskID}&recorded=true&size=100`);
    assert.equal(list.statusCode,200);
    const records = list.json().records.reverse();
    assert.equal(records.length,physical);
    const rows = [];
    for (const [index,item] of records.entries()) {
      const detail = (await app.inject(`/api/llm/records/${item.id}`)).json();
      assert.equal(detail.quality,'complete');
      assert(detail.raw_request && detail.raw_response && detail.wire_diagnostics && detail.response_shape);
      assert(!detail.truncated.length,'Fixture HTTP recording must be complete');
      assert.equal(JSON.parse(detail.response_body).metered_usage.output,detail.output_tokens);
      const body = JSON.parse(detail.raw_request);
      if (detail.purpose === 'compaction') assert.equal(JSON.stringify(body.messages).split('INVENTORY_CHECKPOINT_RULE').length,
        detail.worker==='fixture_baseline'?3:2);
      assert.equal(detail.wire_diagnostics.unpaired_tool_result_blocks,0);
      if (detail.response_shape.tool_calls) assert.equal(detail.response_shape.text_format,'empty');
      if (detail.purpose==='conversation'&&!detail.response_shape.tool_calls) assert.equal(detail.response_shape.text_format,'json_object');
      assert.equal(detail.input_tokens,detail.cache_read+detail.uncached_input_tokens+detail.cache_write);
      rows.push({id:detail.id,role:detail.worker,phase:phases[index],purpose:detail.purpose,input:detail.input_tokens,hit:detail.cache_read,
        miss:detail.uncached_input_tokens,output:detail.output_tokens,reasoning:detail.reasoning_output_tokens,
        wire:detail.wire_diagnostics,shape:detail.response_shape});
    }
    for (const role of ['planner','worker']) {
      const resumed = rows.find(row=>row.phase===`${role}:resume`);
      assert(resumed?.wire.compared_to_previous,`${role} restore should compare with the previous PI session request`);
      assert.equal(resumed.wire.tools.relation,'unchanged');
      assert.equal(resumed.wire.messages.relation,'appended');
    }
    const summarize = (selected: typeof rows) => {
      const sum = (field: 'input'|'hit'|'miss'|'output') => selected.reduce((total,row)=>total+row[field],0);
      const input=sum('input'), hit=sum('hit'), miss=sum('miss'), output=sum('output');
      return {requests:selected.length,input,hit,miss,output,hit_pct:input?100*hit/input:null,cost:flashCostEstimate(hit,miss,output)};
    };
    const normal = rows.filter(row=>row.role!=='fixture_baseline');
    const report={model:profile.model,fixture:'synthetic local inventory; both roles use a single local lookup tool',verified,
      totals:summarize(normal),steady:summarize(normal.filter(row=>row.phase?.endsWith(':steady')||row.phase?.endsWith(':resume'))),
      compaction_comparison:{single:summarize(normal.filter(row=>row.purpose==='compaction')),
        duplicated:summarize(rows.filter(row=>row.role==='fixture_baseline'))},rows};
    await writeFile(output,JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify({verified:verified.length,totals:report.totals,steady:report.steady,compaction_comparison:report.compaction_comparison}));
  } finally { await app.close(); }
} finally {
  if (isolated) { await closeUsageOutbox(isolated); await isolated.close(); }
  if (created) await admin.query(`DROP DATABASE "${dbName}" WITH (FORCE)`);
  await admin.end();
  await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
