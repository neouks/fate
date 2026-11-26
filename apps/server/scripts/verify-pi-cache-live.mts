import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { systemRolePrompt } from '../src/agent/prompts.js';
import { CONTEXT_LAYOUT_VERSION } from '../src/agent/prompt-context.js';
import { postgresDSN } from '../src/config/index.js';
import { Database } from '../src/db/index.js';
import { AgentRunner, type RunnerActivity } from '../src/pi/runner.js';
import { buildModelSource } from '../src/pi/providerFromProfile.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

const profileID = Number(process.argv[2]);
const withTools = process.argv.includes('--tools');
const withCompaction = process.argv.includes('--compact');
if (!Number.isSafeInteger(profileID) || profileID <= 0) throw new Error('Usage: node --import tsx scripts/verify-pi-cache-live.mts PROFILE_ID [--tools] [--compact]');

const pool = new pg.Pool({ connectionString: postgresDSN().dsn, options: '-c default_transaction_read_only=on -c statement_timeout=5000' });
const profile = await new Database(pool).platform().profileByID(profileID).finally(() => pool.end());
if (!profile || new URL(profile.baseURL).origin !== 'https://api.deepseek.com' || profile.format !== 'openai') {
  throw new Error('This fixture requires a configured official DeepSeek Chat Completions profile');
}

// Fixed arm size and maximum time. Fixtures have no task, external tools or business data.
const root = await mkdtemp(join(tmpdir(), 'fate-live-cache-'));
const signal = AbortSignal.timeout(120_000);
const source = await buildModelSource({ ...profile, maxTokens: 512 });
const prompts = { platform: () => ({ getAgentByKey: async () => null }) } as unknown as Database;
const role = 'mainagent';
const system = await systemRolePrompt(prompts, role, { Goal: '核对本地合成样本' }) +
  '\n任务是回答最近一条 <query> 中的记录查询。标记 revision 仅供审计，只用 <query> 中的 key。查合成清单的 quantity，只返回 JSON {"quantity":数字}，无需工具。';
const records = Array.from({ length: 64 }, (_, index) => ({
  key: 'R' + (1000 + index), status: ['reviewed', 'pending', 'closed'][index % 3],
  tags: ['synthetic', 'inventory', 'category-' + index % 7],
  description: 'Synthetic inventory record for checking data format, ownership labels and lifecycle dates.',
  quantity: (index * 37) % 91 + 1, review_due: '2026-11-' + String(index % 24 + 1).padStart(2, '0'),
}));
const input = (key: string) => '<query>' + key + '</query>';
let toolCalls = 0;
const tools: ToolDefinition[] = withTools ? [{
  name:'fixture_lookup', label:'Lookup synthetic record', description:'Read a quantity from the local synthetic fixture.',
  parameters:{type:'object',properties:{key:{type:'string',enum:records.map(record=>record.key)}},required:['key'],additionalProperties:false},
  execute:async (_id, args) => {
    const record=records.find(item=>item.key===(args as {key:string}).key);
    if(!record)throw new Error('Unknown synthetic key');
    toolCalls++;
    return {content:[{type:'text',text:JSON.stringify({quantity:record.quantity})}],details:undefined};
  },
}] : [];
const systemPrompt = withTools ? system.replace('无需工具。', '每条用户消息必须调用一次 fixture_lookup，根据工具回执返回答案。') : system;
const rows: Array<{mode:string; phase:string; tokens:number; cache_read:number; cache_miss:number; output:number; reasoning:number|null; ms:number}> = [];
let physicalRequests = 0;
let arm = '', phase = '', started = 0;

const requestLimit = (withTools ? 26 : 14) + (withCompaction ? 3 : 0);
const compactions: Array<{input:number; cache_read:number; output:number}> = [];
async function open(cwd: string, resumeSessionPath: string, stable: boolean, live: string, compact = false) {
  return AgentRunner.create({
    cwd, agentDir: root, resumeSessionPath, ...source, signal,
    systemPrompt: stable ? systemPrompt : systemPrompt + '\n实时标记：' + live,
    ...(stable ? { contextLayout: CONTEXT_LAYOUT_VERSION, boundaryContext: async () => JSON.stringify({revision:live}) } : {}),
    ...(compact ? {
      platform:{role,taskID:0,policy:{version:'domain-v1' as const,compaction:'native' as const,mcpLoading:'direct' as const}},
      compactionSettings:{keepRecentTokens:384},
      summaryTargetTokens:2048,
    } : {}),
    toolAllowlist: tools.map(tool=>tool.name), customTools:tools,
    onRequestSize: () => {
      if (++physicalRequests > requestLimit) throw new Error('Fixture request cap reached');
      started = performance.now();
    },
    onActivity: (event: RunnerActivity) => {
      if (compact && event.kind === 'usage') {
        compactions.push({input:event.input+event.cacheRead+event.cacheWrite,cache_read:event.cacheRead,output:event.output});
      }
      if (event.kind !== 'assistant_message_end' || event.isThinking || !event.response) return;
      if (!['stop','toolUse'].includes(event.response.stop_reason)) throw new Error('Incomplete live fixture response');
      const { input, cacheRead, cacheWrite, output, reasoning } = event.response.usage as typeof event.response.usage & {reasoning?:number};
      rows.push({mode:arm,phase,tokens:input+cacheRead+cacheWrite,cache_read:cacheRead,cache_miss:input,output,
        reasoning:reasoning??null,ms:Math.round(performance.now()-started)});
    },
  });
}

async function run(file: string, stable: boolean, marker: string, index: number, seed = false) {
  const runner = await open(root, file, stable, marker);
  const callsBefore = toolCalls;
  try {
    const message = (seed ? '当前样本清单\n'+JSON.stringify(records)+'\n' : '') + input(records[index]!.key);
    const result = await runner.prompt(message);
    assert.equal(result.stopReason, 'completed');
    const response = result.lastAssistantText?.trim().replace(/^\x60{3}json\s*|\s*\x60{3}$/g, '');
    assert.deepEqual(JSON.parse(response ?? 'null'), { quantity: records[index]!.quantity });
    if(withTools)assert(toolCalls>callsBefore, 'Each verified tool case must execute the local lookup');
  } finally {
    await runner.dispose();
  }
}

try {
  for (const stable of [false, true]) {
    arm = stable ? 'static-prefix' : 'dynamic-system';
    const path = join(root, arm+'.jsonl');
    phase='first';await run(path,stable,arm+'-start',0,true);
    phase='warm';for(let index=1; index<=4; index++)await run(path,stable,arm+'-state-'+index,index);
    phase='fork';await run(SessionManager.forkFrom(path,root,root).getSessionFile()!,stable,arm+'-fork',5);
    if(stable && withCompaction) {
      const fork=SessionManager.forkFrom(path,root,root).getSessionFile()!;
      const runner=await open(root,fork,true,'compaction',true);
      try {
        await runner.compact();
        assert.equal(runner.compactionDiagnostics.completed,1);
        assert(runner.sessionEntries.some(entry=>entry.type==='compaction'));
      } finally { await runner.dispose(); }
    }
  }
  const aggregate = (mode: string, phase: string) => {
    const selected = rows.filter(row => row.mode===mode && row.phase===phase);
    const sum = (key:'tokens'|'cache_read'|'cache_miss'|'output'|'ms') => selected.reduce((value,row)=>value+row[key],0);
    return {mode,phase,requests:selected.length,input:sum('tokens'),cache_read:sum('cache_read'),cache_miss:sum('cache_miss'),
      cache_rate:sum('tokens')?Number((100*sum('cache_read')/sum('tokens')).toFixed(2)):null,output:sum('output'),latency_ms:sum('ms')};
  };
  console.log(JSON.stringify({model:profile.model,thinking:source.thinkingLevel,physical_requests:physicalRequests,checked_results:12,tool_calls:toolCalls,compactions,
    rollups:['dynamic-system','static-prefix'].flatMap(mode=>['first','warm','fork'].map(phase=>aggregate(mode,phase))),requests:rows},null,2));
} finally {
  await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
