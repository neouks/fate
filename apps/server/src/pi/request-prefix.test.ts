import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { roleContextPolicy } from '../agent/context-policy.js';
import { plannerTitle } from '../agent/planner-title.js';
import { CONTEXT_LAYOUT_VERSION } from '../agent/prompt-context.js';
import { composeRolePrompt, hostProtocol, SHARED_HOST_PROTOCOL } from '../agent/prompts.js';
import { AgentRunner } from './runner.js';
import { buildModelSource } from './providerFromProfile.js';
import { createToolOrder } from './request-prefix.js';
import { createWireDiagnostics, createWireSessionIndex } from './wire-diagnostics.js';
import { outputPage } from '../evidence/tool-outputs.js';
import { flashCostEstimate, isOfficialDeepSeekFlash } from './deepseek-pricing.js';

test('tool declarations append, preserve saved order and respect revocation', () => {
  const tool = (name: string) => ({type: 'function', function: {name, parameters: {type: 'object'}}});
  let saved: string[] | undefined;
  const order = createToolOrder(undefined, names => { saved = names; });
  const names = (result: unknown) => (result as {tools: ReturnType<typeof tool>[]}).tools.map(x => x.function.name);
  assert.deepEqual(names(order({tools: [tool('z'), tool('m')]})), ['m', 'z']);
  assert.deepEqual(names(order({tools: [tool('a'), tool('m'), tool('z')]})), ['m', 'z', 'a']);
  const resumed = createToolOrder(() => saved);
  assert.deepEqual(names(resumed({tools: [tool('a'), tool('m'), tool('z')]})), ['m', 'z', 'a']);
  assert.deepEqual(names(resumed({tools: [tool('a'), tool('z')]})), ['z', 'a']);
  assert.deepEqual(resumed({messages: []}), {messages: []});
  assert.deepEqual(names(resumed({tools: [tool('a'), tool('z'), tool('m')]})), ['m', 'z', 'a']);
});

test('wire diagnostics compare restored sessions and isolate different scope, model and purpose', () => {
  const track = createWireSessionIndex(2);
  const original = {messages:[{role:'system',content:'fixture'},{role:'user',content:'local inventory'}]};
  const continued = {messages:[...original.messages,{role:'assistant',content:'local receipt'}]};
  assert.equal(track([1,'conversation','fixture','one'],original)?.compared_to_previous,false);
  assert.equal(track([1,'conversation','fixture','one'],continued)?.messages.relation,'appended');
  assert.equal(track([1,'summary','fixture','one'],original)?.compared_to_previous,false);
  assert.equal(track([1,'conversation','other-route','one'],original)?.compared_to_previous,false);
  assert.equal(track([1,'conversation','fixture','one'],original)?.compared_to_previous,false,'evicts the oldest session');
  assert.equal(track([2,'conversation','fixture','one'],original)?.compared_to_previous,false);
});

test('tool JSON pages keep emoji intact and reconstruct the original body with legacy offsets',()=>{
  const body=JSON.stringify({fixture:'x'.repeat(1987)+'😀'+'局部记录'.repeat(900)});
  assert.equal(body.indexOf('😀'),1999);
  const pages=[];
  for(let offset:number|null=0;offset!==null;){
    const page=outputPage('fixture',body,offset);
    assert(!/[\uD800-\uDBFF]$/.test(page.content));
    assert(!/^[\uDC00-\uDFFF]/.test(page.content));
    pages.push(page.content);
    offset=page.next_offset;
  }
  assert.equal(pages[0]?.length,1999);
  assert.equal(pages.join(''),body);
});

test('different roles share a single leading host protocol before role-specific text', () => {
  const planner = composeRolePrompt('User-provided planning instructions', hostProtocol('planner'));
  const worker = composeRolePrompt('User-provided worker instructions', hostProtocol('worker'));
  const shared = '<shared_protocol>\n' + SHARED_HOST_PROTOCOL + '\n</shared_protocol>\n';
  assert(planner.startsWith(shared + '<role>'));
  assert(worker.startsWith(shared + '<role>'));
  assert.equal(planner.split(SHARED_HOST_PROTOCOL).length, 2);
  assert.equal(worker.split(SHARED_HOST_PROTOCOL).length, 2);
  assert(planner.includes('User-provided planning instructions'));
  assert(worker.includes('User-provided worker instructions'));
});

test('provider wire keeps exact history across append, restore and an isolated native fork', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fate-prefix-'));
  const requests: Record<string, any>[] = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({id: 'fixture', object: 'chat.completion', model: 'deepseek-flash',
      choices: [{index: 0, message: {role: 'assistant', content: '{"summary":"合成结果"}'}, finish_reason: 'stop'}],
      usage: {prompt_tokens: 32, completion_tokens: 8, prompt_cache_hit_tokens: 16, prompt_cache_miss_tokens: 16}}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as {port: number}).port;
    const source = await buildModelSource({id: 998, name: 'fixture', model: 'deepseek-flash',
      baseURL: 'http://127.0.0.1:' + port, apiKey: 'fixture', contextWindowK: 1000, maxTokens: 0, streaming: false});
    const file = join(dir, 'original.jsonl');
    let boundary = 'LIVE-1';
    let constraints = 'FIXTURE-CONSTRAINTS-1';
    const open = (resumeSessionPath: string) => AgentRunner.create({
      cwd: dir, agentDir: dir, resumeSessionPath, ...source, systemPrompt: 'Local fixture for cache comparison.',
      toolAllowlist: [], contextLayout: CONTEXT_LAYOUT_VERSION, boundaryContext: async () => boundary,
      contextPrefix: async () => constraints,
    });
    const prompt = async (path: string, input: string) => {
      const runner = await open(path);
      try { await runner.prompt(input); } finally { await runner.dispose(); }
    };
    const original = await open(file);
    try {
      await original.prompt('first input');
      boundary = 'LIVE-2';
      await original.prompt('second input');
    } finally {
      await original.dispose();
    }
    const prefix = await readFile(file, 'utf8');
    const fork = SessionManager.forkFrom(file, dir, dir).getSessionFile()!;
    assert.notEqual(fork, file);
    boundary = 'LIVE-3';
    await prompt(fork, 'fork input');
    assert.equal(await readFile(file, 'utf8'), prefix);
    await prompt(file, 'resumed input');
    assert((await readFile(file, 'utf8')).startsWith(prefix));

    assert.equal(requests.length, 4);
    for (const request of requests) {
      assert.equal(request.max_tokens, 8192);
      assert.deepEqual(request.messages[0], requests[0]!.messages[0]);
      assert.match(JSON.stringify(request.messages[1]),/FIXTURE-CONSTRAINTS-1/);
    }
    const fixed = requests[2]!.messages.findIndex((m: {content: unknown}) => JSON.stringify(m.content).includes('fork input'));
    assert(fixed > 1);
    assert.deepEqual(requests[2]!.messages.slice(0, fixed), requests[3]!.messages.slice(0, fixed));
    assert(!JSON.stringify(requests[3]).includes('fork input'));
    const track = createWireDiagnostics();
    track(requests[2]);
    const diagnostics = track(requests[3])!;
    assert.equal(diagnostics.messages.shared_blocks, fixed - 1);
    assert(!JSON.stringify(diagnostics).includes('resumed input'));
    assert(!prefix.includes('FIXTURE-CONSTRAINTS-1'));
    constraints='FIXTURE-CONSTRAINTS-2';
    await prompt(file,'Check the updated fixture scope');
    assert.match(JSON.stringify(requests[4]!.messages[1]),/FIXTURE-CONSTRAINTS-2/);
    assert.doesNotMatch(JSON.stringify(requests[4]!.messages),/FIXTURE-CONSTRAINTS-1/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  }
});

for(const scenario of ['recover','defer'] as const) test(`a 1M provider window handles a truncated threshold summary (${scenario})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fate-working-set-'));
  const requests: Record<string, any>[] = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const payload=JSON.parse(text);
    requests.push(payload);
    const summaryRequest = payload.thinking?.type==='disabled';
    const length=summaryRequest&&(payload.max_tokens===2048||scenario==='defer');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({id: 'fixture', object: 'chat.completion', model: 'deepseek-flash',
      choices: [{index: 0, message: {role: 'assistant', content: length?'TRUNCATED_SUMMARY':summaryRequest?'Synthetic compact summary.':'Local response.'}, finish_reason: length?'length':'stop'}],
      usage: {prompt_tokens: !summaryRequest&&requests.length>=2 ? 49_000 : 100, completion_tokens: length?payload.max_tokens:10, prompt_cache_hit_tokens: 0}}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as {port: number}).port;
    const source = await buildModelSource({id: 997, name: 'fixture', model: 'deepseek-flash',
      baseURL: 'http://127.0.0.1:' + port, apiKey: 'fixture', contextWindowK: 1000, maxTokens: 0, streaming: false,
      reasoningEffort: 'high'});
    const policy = roleContextPolicy('planner', source.model.contextWindow, '0');
    const open=()=>AgentRunner.create({
      cwd: dir, agentDir: dir, resumeSessionPath:join(dir,'session.jsonl'), ...source, systemPrompt: 'Local fixture.',
      toolAllowlist: [], contextLayout: CONTEXT_LAYOUT_VERSION, compactionSettings: policy.compactionSettings,
      summaryTargetTokens: policy.summaryTargetTokens,
      platform: {role: 'planner', taskID: 1, policy: {version: 'domain-v1', compaction: 'native', mcpLoading: 'direct'}},
    });
    let runner=await open();
    try {
      await runner.prompt('old history '.repeat(6000));
      assert.equal((await runner.prompt('new history '.repeat(6000))).stopReason,'completed');
      assert.equal(runner.compactionDiagnostics.completed,scenario==='recover'?1:0);
      assert.deepEqual(requests.slice(2).map(r=>r.max_tokens),[2048,4096]);
      assert(requests.slice(2).every(r=>r.thinking.type==='disabled'));
      assert.equal(runner.sessionEntries.some(e=>e.type==='compaction'),scenario==='recover');
      assert(!JSON.stringify(runner.sessionEntries).includes('TRUNCATED_SUMMARY'));
      if(scenario==='defer'){
        assert.equal(runner.compactionDiagnostics.deferred,1);
        await runner.dispose();
        runner=await open();
      }
      await runner.prompt('continue local fixture');
      assert.equal(JSON.stringify(requests[4]!.messages).includes('Synthetic compact summary.'),scenario==='recover');
      if(scenario==='defer')assert.equal(requests.length,5,'resume must not repeat the same failed threshold summary');
    } finally {
      await runner.dispose();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  }
});

test('large provider capacity is distinct from the automatic working set and old titles remain readable', () => {
  assert.equal(roleContextPolicy('planner', 1_000_000, '0').thresholdTokens, 48_000);
  assert.equal(roleContextPolicy('worker', 1_000_000, '0').thresholdTokens, 64_000);
  assert.equal(roleContextPolicy('worker', 1_000_000, '72000').thresholdTokens, 72_000);
  assert.equal(plannerTitle('{"planning_title":"方向复核","summary":"完成"}'), '方向复核');
  assert.equal(plannerTitle('<planning_title>历史方向</planning_title>\n历史总结'), '历史方向');
  assert.equal(plannerTitle('{"planning_title":"错误\\n标题"}'), null);
});

test('DeepSeek estimates include reasoning in the output charge once',()=>{
  const estimate=flashCostEstimate(1_000_000,1_000_000,1_000_000,500_000);
  assert.equal(estimate.peak,10.04);
  assert.equal(estimate.idle,5.02);
  assert.equal(estimate.reasoning_within_output_peak,4);
  assert(isOfficialDeepSeekFlash('deepseek-flash','https://api.deepseek.com/v1'));
  assert(!isOfficialDeepSeekFlash('deepseek-flash','https://api.deepseek.com.example.test/v1'));
});

test('PI defers automatic compression for a warm Flash prefix inside the bound and still compacts explicitly', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fate-warm-context-'));
  let summaries=0, promptTokens=50_000, cacheHits=49_000;
  const server=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;
    const body=JSON.parse(raw);
    const summary=body.thinking?.type==='disabled';
    if(summary)summaries++;
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'fixture',object:'chat.completion',model:'deepseek-flash',
      choices:[{index:0,message:{role:'assistant',content:summary?'Checkpoint':'{"ok":true}'},finish_reason:'stop'}],
      usage:{prompt_tokens:summary?120:promptTokens,prompt_cache_hit_tokens:summary?0:cacheHits,completion_tokens:8}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const source=await buildModelSource({id:995,name:'fixture',model:'deepseek-flash',baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}`,
      apiKey:'fixture',contextWindowK:1000,maxTokens:8192,streaming:false,reasoningEffort:'high'});
    for(const [scenario,budget] of [['warm','0'],['explicit','48000'],['hard-bound','0'],['cold','0']] as const){
      const policy=roleContextPolicy('planner',source.model.contextWindow,budget);
      const before=summaries;
      promptTokens=scenario==='hard-bound'?98_000:50_000;
      cacheHits=scenario==='cold'?10_000:promptTokens-1000;
      const runner=await AgentRunner.create({...source,cwd:dir,agentDir:dir,resumeSessionPath:join(dir,`${scenario}.jsonl`),
        systemPrompt:'Test inventory fixture.',toolAllowlist:[],contextLayout:CONTEXT_LAYOUT_VERSION,
        contextPolicy:policy,compactionSettings:{...policy.compactionSettings,keepRecentTokens:128},
        modelPolicy:{onResponse:async()=>{},retry:async()=>false,cacheEconomyModel:()=>({id:source.model.id,provider:source.model.provider})},
        platform:{role:'planner',taskID:1,policy:{version:'domain-v1',compaction:'native',mcpLoading:'direct'}},
      });
      try{
        await runner.prompt('old inventory sample '.repeat(600));
        await runner.prompt('next inventory sample '.repeat(600));
        if(scenario==='warm'){
          assert.equal(summaries,before);
          assert((runner.compactionDiagnostics.cacheDeferred??0)>0);
          await runner.compact();
        }
        assert(summaries>before,scenario);
      }finally{await runner.dispose();}
    }
  }finally{
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});
