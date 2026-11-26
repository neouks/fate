import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fauxAssistantMessage, fauxProvider} from '@earendil-works/pi-ai';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {AgentRunner} from './runner.js';
import {platformPolicy} from './platform-policy.js';
import type {Database} from '../db/index.js';

test('legacy domain configuration resolves to PI native compression without changing tool loading', async () => {
  for (const configured of [undefined, 'domain', 'native']) {
    const db = {platform: () => ({getSetting: async (key: string) => key === 'pi_context_policy' ? configured : 'direct'}),
      query: async () => ({rows: []})} as unknown as Database;
    const policy = await platformPolicy(db, 'worker');
    assert.equal(policy.compaction, 'native');
    assert.equal(policy.mcpLoading, 'direct');
    assert.equal(policy.builtinLoading, 'direct');
  }
});

for (const mode of ['split', 'unified', 'truncated'] as const) test(`${mode}: mid-turn compaction keeps the native cut and carries the current request`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fate-compaction-cut-'));
  const runtime = await ModelRuntime.create({authPath:join(dir,'auth.json'),modelsPath:join(dir,'models.json'),refreshOnCreate:false});
  const faux = fauxProvider({provider:'local-compaction-cut'});
  await runtime.registerNativeProvider(faux.provider);
  const runner = await AgentRunner.create({
    cwd:dir,agentDir:dir,inMemory:true,modelRuntime:runtime,model:faux.getModel(),
    systemPrompt:'Stable local fixture.',toolAllowlist:[],contextLayout:mode==='split'?'stable-prefix-v4':'stable-prefix-v5',
    platform:{role:'planner',taskID:1,policy:{version:'domain-v1',compaction:'native',mcpLoading:'direct'}},
    compactionSettings:{keepRecentTokens:128},
    compactionInstructions:'FIXTURE_RULE_START\nKeep the inventory references.',
  });
  try {
    faux.setResponses([fauxAssistantMessage('EARLIER_FACT'),fauxAssistantMessage('RECENT_RESPONSE '.repeat(150))]);
    await runner.prompt('Earlier synthetic request');
    await runner.prompt('CURRENT_REQUIREMENT');
    const final = runner.sessionEntries.findLast(entry=>entry.type==='message'&&entry.message.role==='assistant');
    assert(final);
    const summarize = (context:{messages:unknown}) => {
      const text=JSON.stringify(context.messages);
      assert.match(text,/CURRENT_REQUIREMENT/);
      assert.equal(text.split('FIXTURE_RULE_START').length,2);
      return fauxAssistantMessage('KEEP_CURRENT_REQUIREMENT');
    };
    const combined = (context:{messages:unknown}) => {
      assert.match(JSON.stringify(context.messages),/EARLIER_FACT/);
      if(mode==='truncated'){
        assert.match(JSON.stringify(context.messages),/CURRENT_REQUIREMENT/);
        return fauxAssistantMessage('TRUNCATED_COMBINED_CHECKPOINT',{stopReason:'length'});
      }
      return summarize(context);
    };
    const earlier = (context:{messages:unknown}) => {
      const text=JSON.stringify(context.messages);
      assert.match(text,/EARLIER_FACT/);
      assert.doesNotMatch(text,/CURRENT_REQUIREMENT/);
      assert.equal(text.split('FIXTURE_RULE_START').length,2);
      return fauxAssistantMessage('KEEP_EARLIER_FACT');
    };
    faux.setResponses(mode==='unified'?[combined]:[...(mode==='truncated'?[combined]:[]),earlier,summarize]);
    await runner.compact();
    assert.equal(runner.compactionDiagnostics.requests,mode==='unified'?1:mode==='truncated'?3:2);
    const checkpoint=runner.sessionEntries.findLast(entry=>entry.type==='compaction');
    assert.equal(checkpoint?.firstKeptEntryId,final.id);
    assert.match(checkpoint?.summary??'',/KEEP_CURRENT_REQUIREMENT/);
    assert.doesNotMatch(checkpoint?.summary??'',/TRUNCATED_COMBINED_CHECKPOINT/);
    const original = runner.sessionEntries.find(entry=>entry.id===final.id);
    assert.deepEqual(original,final);
    faux.setResponses([context=>{
      assert.match(JSON.stringify(context.messages[0]),/Stable local fixture/);
      assert.match(JSON.stringify(context.messages),/KEEP_CURRENT_REQUIREMENT/);
      assert.match(JSON.stringify(context.messages),/RECENT_RESPONSE/);
      return fauxAssistantMessage('continued');
    }]);
    await runner.prompt('Continue the synthetic request');
  } finally {
    await runner.dispose();
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
});

for (const [stopReason, expected] of [
  ['length', /达到模型输出长度上限.*原始会话已保留/],
  ['pending', /摘要模型请求失败/],
] as const) test(`an unfinished Planner summary (${stopReason}) leaves the native session intact`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fate-compaction-fixture-'));
  try {
    const modelRuntime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'), modelsPath: join(dir, 'models.json'), refreshOnCreate: false,
    });
    const faux = fauxProvider({provider: 'local-compaction-fixture'});
    modelRuntime.registerNativeProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage('合成清单第一段。'.repeat(400)),
      fauxAssistantMessage('合成清单第二段。'.repeat(400)),
      fauxAssistantMessage('未完成的摘要', {stopReason}),
    ]);
    const runner = await AgentRunner.create({
      cwd: dir, agentDir: dir, inMemory: true, modelRuntime, model: faux.getModel(),
      systemPrompt: '只读取合成清单。', toolAllowlist: [],
      platform: {role: 'planner', taskID: 1, policy: {version: 'domain-v1', compaction: 'native', mcpLoading: 'direct'}},
      compactionSettings: {keepRecentTokens: 128, reserveTokens: 512},
    });
    try {
      await runner.prompt('第一段');
      await runner.prompt('第二段');
      const before = runner.sessionEntries.filter(entry => entry.type === 'message').map(entry => entry.id);
      await assert.rejects(runner.compact(), expected);
      assert.deepEqual(runner.sessionEntries.filter(entry => entry.type === 'message').map(entry => entry.id), before);
      assert.equal(runner.sessionEntries.some(entry => entry.type === 'compaction'), false);
      assert.equal(faux.state.callCount, 3);
      assert.deepEqual(runner.compactionDiagnostics, {requests: 1, completed: 0, failed: 1, cancelled: 0});
    } finally {
      await runner.dispose();
    }
  } finally {
    await rm(dir, {recursive: true, force: true, maxRetries: 3});
  }
});
