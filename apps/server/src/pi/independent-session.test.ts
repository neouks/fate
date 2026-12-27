import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, realpath, appendFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { AgentRunner, type AgentRunnerOptions } from './runner.js';
import { IndependentSession, IndependentPool } from './independent-session.js';
import { buildModelSource } from './providerFromProfile.js';
import { chatOptions, independent } from '../engine/independent-chat.js';
import { skillReadAccess } from '../agent/resources.js';
import type { Database } from '../db/index.js';

test('independent selection excludes task sessions and rejects invalid settings', async () => {
  assert.ok(independent({ agent_key: 'pi', task_id: null }));
  assert.ok(!independent({ agent_key: 'pi', task_id: 12 }));
  assert.ok(!independent({ agent_key: 'reporter', task_id: null }));
  await assert.rejects(chatOptions({ mode: 'custom', prompt: '  ' }));
  await assert.rejects(chatOptions({ mode: 'native', workspace: '../private' }));
  await assert.rejects(chatOptions({ mode: 'native', context: true }));
});

test('PI retains the actual session, isolates subscriptions, and invalidates external changes', { timeout: 20000 }, async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'pi-chat-')));
  const file = path.join(dir, 'session.jsonl');
  const requests: Array<{ messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] }> = [];
  let release!: () => void, started!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  let releaseAssistant!: () => void, assistantStarted!: () => void;
  const waitForAssistant = new Promise<void>((resolve) => { releaseAssistant = resolve; });
  const readyForAssistant = new Promise<void>((resolve) => { assistantStarted = resolve; });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (requests.length === 1) {
      started();
      await wait;
    }
    if (JSON.stringify(requests.at(-1)?.messages.at(-1)).includes('assistant question')) {
      assistantStarted();
      await waitForAssistant;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'fixture',
        object: 'chat.completion',
        created: 0,
        model: 'fixture',
        choices: [{ index: 0, message: { role: 'assistant', content: 'reply' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 1, total_tokens: 121 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const source = await buildModelSource({
    id: 1,
    name: 'fixture',
    model: 'fixture',
    apiKey: 'fixture',
    format: 'openai',
    streaming: false,
    baseURL: 'http://127.0.0.1:' + address.port + '/v1',
    contextWindowK: 128,
    maxTokens: 4096,
  });
  const pool = new IndependentPool();
  const chat = new IndependentSession(source, { mode: 'append', prompt: 'Extra instruction' }, { cwd: dir });
  t.after(async () => {
    release();
    server.closeAllConnections();
    server.close();
    await pool.close();
    await chat.close();
    await rm(dir, { force: true, recursive: true });
  });
  const options: AgentRunnerOptions = {
    ...source,
    agentDir: dir,
    cwd: dir,
    resumeSessionPath: file,
    independent: chat,
    toolAllowlist: ['read'],
    platform: { taskID: 0, conversationID: 1, role: 'pi', policy: { version: 'domain-v1', compaction: 'native' } },
  };
  await assert.rejects(AgentRunner.create({ ...options, platform: { ...options.platform!, taskID: 1 } }));
  const preview = await chat.previewPrompt(dir, ['read']);
  assert.equal(chat.systemPrompt, undefined);
  assert.equal(requests.length, 0);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  const project = new IndependentSession(source, { mode: 'custom', prompt: 'Custom instructions' }, {
    cwd: dir, instructions: { path: path.join(dir, 'AGENTS.md'), content: 'Trusted project' },
  });
  const custom = await project.previewPrompt(dir, []);
  assert.match(custom, /Custom instructions/);
  assert.match(custom, /Trusted project/);
  assert.doesNotMatch(custom, /coding assistant/);
  const delivered: string[] = [];
  let count = 0;
  const first = await AgentRunner.create({
    ...options,
    onQueuedInput: async (text) => {
      delivered.push(text);
    },
    onActivity: (event) => {
      if (event.kind === 'assistant_message_end') count++;
    },
  });
  await assert.rejects(first.queueConversationInput('steer', 'too soon'), { statusCode: 409 });
  const running = first.prompt('first question');
  await ready;
  assert.equal(chat.systemPrompt, preview);
  assert.equal(requests[0]!.messages[0]!.content, preview);
  await first.queueConversationInput('followUp', 'discard');
  first.conversationQueue(true);
  await first.queueConversationInput('followUp', 'next');
  await first.queueConversationInput('steer', 'correct');
  assert.deepEqual(first.conversationQueue(), { steering: ['correct'], followUp: ['next'] });
  release();
  await running;
  await assert.rejects(first.queueConversationInput('steer', 'too late'), { statusCode: 409 });
  assert.deepEqual(first.conversationQueue(), { steering: [], followUp: [] });
  assert.deepEqual(delivered, ['correct', 'next']);
  assert.equal(count, 3);
  assert.deepEqual(
    requests[0]!.tools.map((t) => t.function.name),
    ['read'],
  );
  assert.match(String(requests[0]!.messages[0]!.content), /coding assistant/);
  assert.match(String(requests[0]!.messages[0]!.content), /Extra instruction/);
  assert.doesNotMatch(JSON.stringify(requests), /discard/);
  await first.dispose();
  await pool.put(1, file, 'same', chat);
  assert.equal(await pool.take(1, file, 'same'), chat);
  const second = await AgentRunner.create({...options,compactionSettings:{enabled:false}});
  assert.equal((second as unknown as {session:{autoCompactionEnabled:boolean}}).session.autoCompactionEnabled,false);
  await assert.rejects(second.compact(),/系统设置已取消/);
  assert.equal(second.sessionId, first.sessionId);
  await second.prompt('second question');
  assert.equal(count, 3);
  assert.match(JSON.stringify(requests.at(-1)), /first question/);
  await second.dispose();
  const reenabled = await AgentRunner.create(options);
  assert.equal(reenabled.sessionId,second.sessionId);
  assert.equal((reenabled as unknown as {session:{autoCompactionEnabled:boolean}}).session.autoCompactionEnabled,true);
  await reenabled.dispose();
  await pool.put(1, file, 'same', chat);
  await appendFile(file, '\n');
  assert.equal(await pool.take(1, file, 'same'), undefined);
  assert.equal(chat.reusable, false);
  // A custom standalone assistant uses the regular runner, but its inputs
  // must obey the same PI delivery order and never restart the active turn.
  const received: string[] = [];
  const assistant = await AgentRunner.create({
    ...options,
    independent: undefined,
    platform: { ...options.platform!, role: 'demo', conversationID: 2 },
    resumeSessionPath: path.join(dir, 'assistant.jsonl'),
    systemPrompt: 'Test assistant',
    onQueuedInput: async (text) => { received.push(text); },
    liveAllowedSkills: async () => [],
  });
  t.after(() => assistant.dispose());
  const start = requests.length;
  const run = assistant.prompt('assistant question');
  await readyForAssistant;
  try {
    await assert.rejects(assistant.queueConversationInput('steer', '/skill:disabled'), /禁用/);
    await assistant.queueConversationInput('followUp', 'later');
    await assistant.queueConversationInput('steer', 'first correction');
    await assistant.queueConversationInput('steer', 'second correction');
  } finally {
    releaseAssistant();
  }
  assert.equal((await run).aborted, false);
  assert.deepEqual(received, ['first correction', 'second correction', 'later']);
  assert.equal(requests.length - start, 4);
  assert.doesNotMatch(JSON.stringify(requests[start + 1]), /second correction|later|server_immediate_correction/);
  await writeFile(path.join(dir, 'read me.txt'), 'fixture');
  assert.equal(
    await skillReadAccess({} as Database, undefined, { cwd: dir, skillsDir: path.join(dir, 'skills') }, 'read me.txt'),
    undefined,
  );
});
