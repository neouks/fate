import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Context, ToolCall, UserMessage} from '@earendil-works/pi-ai';
import pg from 'pg';
import {postgresDSN} from '../src/config/index.js';
import {Database} from '../src/db/index.js';
import {flashCostEstimate, isOfficialDeepSeekFlash} from '../src/pi/deepseek-pricing.js';
import {buildModelSource} from '../src/pi/providerFromProfile.js';
import {createWireDiagnostics} from '../src/pi/wire-diagnostics.js';
import {InventorySession} from '../src/pi/isolated-inventory/session.js';
import {CHECKPOINT_RULES, documentContext, inventoryRules, inventoryTool, jsonMatches, outputPolicy, type Leg} from '../src/pi/isolated-inventory/request-policy.js';

const questions = [
  ['What is the manual compaction slash command, without arguments?', '/compact'],
  ['Which camelCase field in CompactionEntry identifies the first retained entry?', 'firstKeptEntryId'],
  ['What is the default reserveTokens value? Use digits only.', '16384'],
  ['What is the exact string value of the type field in the BranchSummaryEntry interface? Return the value without quotes or markup.', 'branch_summary'],
  ['At how many characters is each tool result truncated in conversation serialization? Use digits only.', '2000'],
  ['Which extension event fires before auto-compaction or /compact?', 'session_before_compact'],
] as const;
const inventory = [
  {id: 17, tool: 'inventory_lookup', quantity: 42},
  {id: 23, tool: 'inventory_lookup', quantity: 19},
  {id: 31, tool: 'inventory_lookup', quantity: 7},
  {id: 42, tool: 'inventory_lookup', quantity: 86},
  {id: 17, tool: 'inventory_reserved', quantity: 12},
  {id: 23, tool: 'inventory_lookup', quantity: 16},
  {id: 31, tool: 'inventory_reserved', quantity: 3},
  {id: 42, tool: 'inventory_lookup', quantity: 82},
] as const;
const PHASE_SIZE = 4;
const TARGET = 0.96;
const TEST_WINDOW = 900;
const ARMS = [
  {name: 'full-512', budget: 512, compact: false, selection: 'append'},
  {name: 'compact-512', budget: 512, compact: true, selection: 'append'},
  {name: 'top-1-512', budget: 512, compact: true, selection: 'top-1'},
  {name: 'compact-256', budget: 256, compact: true, selection: 'append'},
  {name: 'compact-128', budget: 128, compact: true, selection: 'append'},
  {name: 'quantity-only-128', budget: 128, compact: true, selection: 'append', quantityOnly: true},
  {name: 'model-checkpoint-512', budget: 512, compact: true, selection: 'append', modelCheckpoint: true},
] as const;
const REQUEST_LIMIT = questions.length * 2 + inventory.length * 2 * ARMS.length + 1;
type Work = 'documents' | 'inventory';
type Phase = 'cold' | 'steady' | 'restore' | 'stage-change' | 'window-rollover' | 'checkpoint';
type Counts = {input: number; hit: number; miss: number; output: number; reasoning: number | null};
type Row = {
  work: Work; arm: string; index: number; phase: Phase; leg: Leg; budget: number;
  httpStatus?: number; requestId?: string; stop?: string; latencyMs?: number; usage?: Counts;
  wire?: ReturnType<ReturnType<typeof createWireDiagnostics>>;
};
type Outcome = {work: Work; arm: string; index: number; correct: boolean; rejectedText?: string};
type Source = Awaited<ReturnType<typeof buildModelSource>>;
type WirePayload = {
  max_tokens: number;
  thinking?: {type?: string};
  stream: boolean;
  messages: {role: string; content: string}[];
  response_format?: {type: string};
  tools?: object[];
};

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function receipt(body: Record<string, unknown>): Counts | undefined {
  const usage = body.usage as Record<string, unknown> | undefined;
  const input = usage?.prompt_tokens;
  const hit = usage?.prompt_cache_hit_tokens;
  const miss = usage?.prompt_cache_miss_tokens;
  const output = usage?.completion_tokens;
  const reasoning = (usage?.completion_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens;
  if (isCount(input) && isCount(hit) && isCount(miss) && isCount(output) && hit + miss === input) {
    return {input, hit, miss, output, reasoning: isCount(reasoning) && reasoning <= output ? reasoning : null};
  }
}

function validateCall(call: ToolCall | undefined, item: typeof inventory[number]): call is ToolCall {
  return !!call && !call.argumentsError && call.name === item.tool
    && Object.keys(call.arguments).length === 1 && call.arguments.id === item.id;
}

const assistantText = (reply: Awaited<ReturnType<Source['modelRuntime']['completeSimple']>>) =>
  reply.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');

function summarize(rows: Row[], outcomes: Outcome[]) {
  const counts = rows.flatMap(row => row.usage ? [row.usage] : []);
  const sum = (field: keyof Counts) => counts.reduce((total, row) => total + (row[field] ?? 0), 0);
  const input = sum('input'), hit = sum('hit'), miss = sum('miss'), output = sum('output');
  const complete = counts.length === rows.length;
  const correct = outcomes.filter(row => row.correct).length;
  return {
    requests: rows.length, metered: counts.length, input, hit, miss, output,
    reasoning: counts.some(row => row.reasoning !== null) ? sum('reasoning') : null,
    reasoningReported: counts.filter(row => row.reasoning !== null).length,
    cacheRate: complete && input ? hit / input : null, correct, questions: outcomes.length,
    lengthStops: rows.filter(row => row.stop === 'length').length,
    transportErrors: rows.filter(row => row.stop === 'error' || row.stop === 'aborted').length,
    retries: 0,
    passes: complete && input > 0 && hit / input >= TARGET && correct === outcomes.length && outcomes.length > 0,
    peakCny: flashCostEstimate(hit, miss, output).peak,
  };
}

async function verify(source: Source, root: string, reference: string, transport: typeof fetch, windowTest: boolean) {
  const rows: Row[] = [];
  const outcomes: Outcome[] = [];
  const rollovers: {arm: string; index: number; before: number; after: number; checked: number[]}[] = [];
  const inventoryWindow = windowTest ? Math.min(TEST_WINDOW, source.model.contextWindow) : source.model.contextWindow;
  const inventoryArms = windowTest ? ARMS.filter(arm => arm.name === 'compact-128') : ARMS;
  const requestLimit = windowTest ? inventory.length * 2 : REQUEST_LIMIT;
  const observers = new Map<string, ReturnType<typeof createWireDiagnostics>>();
  // Import IDs isolate arms below the shared static system. They also identify synthetic
  // inventory imports; timestamps and generated IDs are absent from the system itself.
  const batch = randomUUID();

  async function complete(meta: Omit<Row, 'wire'>, context: Context) {
    const observed = {...meta};
    let fetchCalls = 0;
    const reply = await source.modelRuntime.completeSimple(source.model, context, {
      ...outputPolicy(meta.leg, meta.budget), temperature: 0, maxRetries: 0, signal: AbortSignal.timeout(40_000),
      fetch: async (input, init) => {
        const request = new Request(input, init);
        assert.equal(new URL(request.url).origin, 'https://api.deepseek.com');
        assert.equal(request.method, 'POST');
        const body = await request.clone().json() as WirePayload;
        assert.equal(body.max_tokens, meta.budget);
        assert.equal(body.thinking?.type, 'disabled');
        assert.equal(body.stream, false);
        assert.equal(body.messages[0]?.content, context.systemPrompt);
        assert.equal(body.response_format?.type, meta.leg === 'tool' ? undefined : 'json_object');
        assert(!Object.hasOwn(body, 'max_completion_tokens') && !Object.hasOwn(body, 'max_output_tokens'));
        const key = meta.work + ':' + meta.arm + (meta.leg === 'summary' ? ':summary' : '');
        const observer = observers.get(key) ?? createWireDiagnostics();
        observers.set(key, observer);
        const wire = observer(body);
        assert.equal(wire?.unpaired_tool_result_blocks, 0);
        assert.equal(++fetchCalls, 1, 'The SDK attempted a retry');
        assert(rows.length < requestLimit, 'Request budget exceeded');
        const row: Row = {...observed, wire};
        rows.push(row);
        const start = performance.now();
        const response = await transport(request, {redirect: 'error'});
        row.latencyMs = Math.round(performance.now() - start);
        row.httpStatus = response.status;
        if (response.ok) {
          const raw = await response.clone().json() as Record<string, unknown>;
          row.requestId = typeof raw.id === 'string' ? raw.id : undefined;
          row.usage = receipt(raw);
        }
        return response;
      },
    });
    assert.equal(fetchCalls, 1, 'No HTTP request reached the recorder');
    const row = rows.at(-1)!;
    row.stop = reply.stopReason;
    if (row.usage) {
      assert.equal(reply.usage.output, row.usage.output);
      assert.equal(reply.usage.cacheRead, row.usage.hit);
    }
    return reply;
  }

  const documentQuestions = windowTest ? [] : questions;
  for (const [index, [question, answer]] of documentQuestions.entries()) {
    const order = index % 2 ? ['document-first', 'question-first'] : ['question-first', 'document-first'];
    for (const arm of order) {
      const reply = await complete({work: 'documents', arm, index, phase: index ? 'steady' : 'cold', leg: 'answer', budget: 96},
        documentContext(batch + '/' + arm, reference, question, arm === 'document-first'));
      const text = assistantText(reply);
      const correct = reply.stopReason === 'stop' && jsonMatches(text, {answer});
      outcomes.push({work: 'documents', arm, index, correct, ...(!correct ? {rejectedText: text} : {})});
    }
  }

  for (const arm of inventoryArms) {
    const work = 'inventory';
    const quantityOnly = 'quantityOnly' in arm;
    const dir = join(root, arm.name);
    await mkdir(dir);
    let checked: number[] = [];
    const base = inventoryTool('inventory_lookup', arm.compact);
    const added = inventoryTool('inventory_reserved', arm.compact);
    const sourceText = 'Inventory import ' + batch + '/' + arm.name
      + '. Stock is verified before fulfilment. Fulfilment reconciles reservations and current on-hand counts.';
    const session = new InventorySession(dir, sourceText);
    const systemPrompt = inventoryRules(quantityOnly);
    for (const [index, item] of inventory.entries()) {
      let phase: Phase = index ? 'steady' : 'cold';
      if (index === 2) {
        phase = 'restore';
        session.reopen();
      }
      if (index === PHASE_SIZE) {
        phase = 'stage-change';
        if ('modelCheckpoint' in arm) {
          const reply = await complete({work, arm: arm.name, index, phase: 'checkpoint', leg: 'summary', budget: 256}, {
            systemPrompt: CHECKPOINT_RULES, messages: [{role: 'user', content: 'Verified IDs ' + JSON.stringify(checked), timestamp: 0}],
          });
          const valid = reply.stopReason === 'stop' && jsonMatches(assistantText(reply), {checked});
          outcomes.push({work, arm: arm.name, index: -1, correct: valid});
          if (valid) checked = JSON.parse(assistantText(reply)).checked;
        }
        checked = await session.rollover(checked);
      }
      const current = item.tool === base.name ? base : added;
      const tools = arm.selection === 'top-1' ? [current] : index < PHASE_SIZE ? [base] : [base, added];
      const next: UserMessage = {role: 'user', content: JSON.stringify({tool: item.tool, id: item.id, phase: index < PHASE_SIZE ? 'stock' : 'fulfilment'}), timestamp: index + 1};
      const before = session.estimateThroughNextResult(systemPrompt, tools, next, arm.budget);
      if (before > inventoryWindow && index > 0 && phase !== 'stage-change') {
        phase = 'window-rollover';
        checked = await session.rollover(checked);
        const after = session.estimateThroughNextResult(systemPrompt, tools, next, arm.budget);
        rollovers.push({arm: arm.name, index, before, after, checked: [...checked]});
        assert(after <= inventoryWindow, 'Checkpoint and next inventory turn exceed the configured window');
      } else {
        assert(before <= inventoryWindow, 'Next inventory turn exceeds the configured window');
      }
      session.append(next);
      const send = (leg: 'tool' | 'answer') => complete({work, arm: arm.name, index, phase, leg, budget: arm.budget}, {
        systemPrompt, tools, messages: session.messages,
      });
      const reply = await send('tool');
      const calls = reply.content.filter(block => block.type === 'toolCall');
      const call = calls[0];
      let correct = false;
      if (reply.stopReason === 'toolUse' && calls.length === 1 && !assistantText(reply).trim() && validateCall(call, item)) {
        session.append(reply);
        const expected = {id: item.id, quantity: item.quantity};
        session.append({role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{type: 'text', text: JSON.stringify(expected)}], isError: false, timestamp: index + 1});
        const final = await send('answer');
        const result = quantityOnly ? {quantity: expected.quantity} : expected;
        correct = final.stopReason === 'stop' && !final.content.some(block => block.type === 'toolCall')
          && jsonMatches(assistantText(final), result);
        if (correct) {
          checked.push(item.id);
          session.append(final);
          session.anchorAfterAnswer(final, tools);
        }
      }
      outcomes.push({work, arm: arm.name, index, correct});
    }
  }

  assert(rows.length <= requestLimit);
  if (windowTest) {
    assert(rollovers.length > 0, 'The fixture did not trigger a window rollover');
    for (const row of rows) {
      assert(row.usage && row.usage.input + row.budget <= inventoryWindow, 'Metered request exceeded the test window');
    }
  }
  for (const matchesTemplate of [
    (row: Row) => row.work === 'documents',
    (row: Row) => row.work === 'inventory' && row.arm !== 'quantity-only-128' && row.leg !== 'summary',
    (row: Row) => row.arm === 'quantity-only-128',
  ]) {
    const relevant = rows.filter(matchesTemplate);
    if (relevant.length) assert.equal(new Set(relevant.map(row => row.wire?.system.fingerprint)).size, 1);
  }
  for (const row of rows.filter(row => row.work === 'inventory' && row.phase === 'restore' && row.leg === 'tool')) {
    assert.equal(row.wire?.messages.relation, 'appended');
    assert.equal(row.wire?.tools.relation, 'unchanged');
  }
  for (const row of rows.filter(row => row.work === 'inventory'
    && (row.phase === 'steady' || row.leg === 'answer'))) {
    assert.equal(row.wire?.messages.relation, 'appended');
    if (row.arm !== 'top-1-512') assert.equal(row.wire?.tools.relation, 'unchanged');
  }
  for (const row of rows.filter(row => row.work === 'inventory' && row.phase === 'stage-change' && row.leg === 'tool' && row.arm !== 'top-1-512')) {
    assert.equal(row.wire?.tools.relation, 'appended');
  }
  const arms = [...new Set(rows.map(row => row.arm))].map(arm => {
    const selected = rows.filter(row => row.arm === arm);
    const checks = outcomes.filter(row => row.arm === arm && row.index >= 0);
    const summaryOK = outcomes.filter(row => row.arm === arm && row.index === -1).every(row => row.correct);
    const totals = summarize(selected, checks);
    return {work: selected[0]!.work, arm, ...totals, checkpointCorrect: summaryOK, passes: totals.passes && summaryOK};
  });
  // Score complete candidate configurations rather than pooling every control arm.
  const configurations = inventoryArms.map(({name}) => {
    const includes = (row: Row | Outcome) => row.arm === name || row.arm === 'document-first';
    const totals = summarize(rows.filter(includes), outcomes.filter(row => includes(row) && row.index >= 0));
    return {inventoryArm: name, ...totals, passes: totals.passes && arms.find(arm => arm.arm === name)!.checkpointCorrect};
  });
  const inventoryCandidates = configurations.filter(config => config.passes)
    .sort((a, b) => a.output - b.output || a.peakCny - b.peakCny);
  return {model: source.model.id, target: TARGET, requestLimit, inventoryWindow, rollovers,
    reference: {name: 'PI 1.5.2 compaction documentation', sha256: createHash('sha256').update(reference).digest('hex')},
    arms, configurations, selectedInventoryArm: inventoryCandidates[0]?.inventoryArm ?? null, outcomes, rows};
}

const [, , id, output, mode, ...extra] = process.argv;
assert(id && output && (id === '--offline' || /^[1-9]\d*$/.test(id)) && (!mode || mode === '--window-test') && !extra.length,
  'Usage: tsx verify-pi-prefix-budget-live.mts <PROFILE_ID|--offline> <OUTPUT.json> [--window-test]');
const offline = id === '--offline';
const windowTest = mode === '--window-test';
const root = await mkdtemp(join(tmpdir(), 'pi-prefix-budget-'));
try {
  const profile = offline ? {id: 1, name: 'offline fixture', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com', apiKey: 'offline-fixture', contextWindowK: 1000, maxTokens: 512}
    : await (async () => {
      const pool = new pg.Pool({connectionString: postgresDSN().dsn, options: '-c default_transaction_read_only=on -c statement_timeout=5000'});
      return new Database(pool).platform().profileByID(Number(id)).finally(() => pool.end());
    })();
  assert(profile && isOfficialDeepSeekFlash(profile.model, profile.baseURL), 'An official DeepSeek Flash profile is required');
  assert(!profile.maxTokens || profile.maxTokens >= 512, 'The profile ceiling must allow the 512-token control');
  const source = await buildModelSource({...profile, format: 'openai', baseURL: 'https://api.deepseek.com',
    proxy: undefined, sessionHeaderKey: undefined, sessionHeaderValue: undefined,
    streaming: false, thinkingType: 'disabled', reasoningEffort: 'off', maxTokens: 512, maxTokensField: 'max_tokens'});
  const reference = await readFile(new URL('../node_modules/@earendil-works/pi-coding-agent/docs/compaction.md', import.meta.url), 'utf8');
  const transport = offline ? mockFetch() : globalThis.fetch;
  const report = await verify(source, root, reference, transport, windowTest);
  if (offline) {
    assert.equal(report.rows.length, report.requestLimit);
    assert(report.outcomes.every(result => result.correct));
    assert(report.arms.every(arm => !arm.passes && arm.cacheRate === 0));
    assert(!jsonMatches('{"answer":"x","extra":true}', {answer: 'x'}));
    assert(!jsonMatches('{"quantity":"17"}', {quantity: 17}));
    assert(!jsonMatches('{"answer":', {answer: 'x'}));
    assert.equal(receipt({usage: {prompt_tokens: 3, prompt_cache_hit_tokens: 1, prompt_cache_miss_tokens: 3, completion_tokens: 1}}), undefined);
    const {usage: _usage, ...unmetered} = report.rows[0]!;
    assert.equal(summarize([unmetered, report.rows[1]!], report.outcomes).cacheRate, null);
  }
  await writeFile(output, JSON.stringify({...report, mode: offline ? 'offline' : 'live'}, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify({mode: offline ? 'offline' : 'live', arms: report.arms, selectedInventoryArm: report.selectedInventoryArm}, null, 2));
} finally {
  await rm(root, {recursive: true, force: true});
}

function mockFetch(): typeof fetch {
  let id = 0;
  return async (input, init) => {
    const payload = await new Request(input, init).json() as WirePayload;
    const latest = payload.messages.at(-1);
    assert(latest);
    const text = latest.content;
    const gotToolResult = latest.role === 'tool';
    const call = !payload.response_format;
    const prompt = JSON.stringify(payload.messages);
    let content: string | null = null;
    let tool_calls;
    if (call) {
      const item = JSON.parse(text);
      tool_calls = [{id: 'call_' + id, type: 'function', function: {name: item.tool, arguments: JSON.stringify({id: item.id})}}];
    } else if (gotToolResult) {
      content = payload.messages[0]?.content === inventoryRules(true)
        ? JSON.stringify({quantity: JSON.parse(text).quantity}) : text;
    } else if (payload.messages[0]?.content === CHECKPOINT_RULES) {
      content = JSON.stringify({checked: JSON.parse(text.slice('Verified IDs '.length))});
    } else {
      const index = questions.findIndex(([question]) => prompt.includes(question));
      assert(index >= 0);
      content = JSON.stringify({answer: questions[index]![1]});
    }
    const promptTokens = Math.ceil(prompt.length / 3) + (payload.tools?.length ?? 0) * 116 + 36;
    return Response.json({id: 'offline-' + ++id, model: 'deepseek-flash',
      choices: [{index: 0, finish_reason: call ? 'tool_calls' : 'stop', message: {role: 'assistant', content, tool_calls}}],
      usage: {prompt_tokens: promptTokens, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8}});
  };
}
