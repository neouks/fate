import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import Fastify from 'fastify';
import { previewRoleTools } from '../../agent/tool-catalog.js';
import { toolLoadingSettingKey } from '../../agent/tool-loading-preferences.js';
import { openDatabase } from '../../db/index.js';
import { createTrackedRunner } from '../../engine/runtime-config.js';
import { runContext } from '../../tools/context.js';
import { customWorkerTools } from '../../tools/custom.js';
import { registerCustomToolRoutes } from './custom-tools.js';

const dsn = process.env.TEST_CUSTOM_TOOLS_DSN;
const databaseRequired = { skip: !dsn && 'isolated PostgreSQL required' };

async function connect() {
  assert.match(new URL(dsn!).pathname, /^\/test_[a-z0-9_]+$/);
  process.env.SERIES_PG_DSN = dsn;
  return openDatabase();
}

function customToolApi(t: TestContext, db: Awaited<ReturnType<typeof connect>>) {
  const app = Fastify();
  app.decorate('db', db);
  registerCustomToolRoutes(app);
  t.after(() => app.close());
  return app;
}

test('upgrade removes shell declarations and metadata while preserving migrated commands', databaseRequired, async t => {
  let db = await connect();
  t.after(() => db.close());
  const legacyColumns = () => db.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema='public' AND table_name='tools' AND column_name IN ('when_to_use','usage_help','executable','directory')`);
  assert.equal((await legacyColumns()).rowCount, 0);

  await db.query(`ALTER TABLE tools ADD COLUMN when_to_use TEXT NOT NULL DEFAULT '',
    ADD COLUMN usage_help TEXT NOT NULL DEFAULT '', ADD COLUMN executable TEXT NOT NULL DEFAULT '',
    ADD COLUMN directory TEXT NOT NULL DEFAULT ''`);
  await db.query(`INSERT INTO tools(key,system,kind,description,when_to_use,executable,exec) VALUES
    ('fixture_legacy_shell',false,'shell','Inactive declaration','legacy hint','printf','{}'),
    ('fixture_migrated_command',false,'command','Original description','legacy hint','printf','{"legacy_shell_args":true}')`);
  await db.close();
  db = await connect();
  assert.equal((await legacyColumns()).rowCount, 0);
  assert.equal(await db.platform().getTool('fixture_legacy_shell'), null);
  const migrated = await db.platform().getTool('fixture_migrated_command');
  assert.equal(migrated?.description, 'Original description');
  assert.deepEqual(migrated?.exec, { legacy_shell_args: true, executable: 'printf' });
  await db.close();
  db = await connect();
  assert.deepEqual(await db.platform().getTool('fixture_migrated_command'), migrated);

  const app = customToolApi(t, db);
  const shell = { key: 'fixture_rejected_shell', kind: 'shell', exec: { command: 'printf test' } };
  assert.equal((await app.inject({ method: 'POST', url: '/api/tools/custom', payload: shell })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/tools/custom/fixture_migrated_command', payload: shell })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/tools/custom/test', payload: shell })).json().is_error, true);

  for (const kind of ['command', 'script', 'http']) {
    const key = `fixture_${kind}`;
    const payload = { key, kind, description: `Description for ${kind}`, schema: { type: 'object' },
      agents: ['worker'], enabled: false, exec: {}, deferred: true };
    assert.equal((await app.inject({ method: 'POST', url: '/api/tools/custom', payload })).statusCode, 201);
    const stored = await db.platform().getTool(key);
    assert.equal(stored?.description, payload.description);
    assert.equal(stored?.enabled, false);
    assert.equal(stored?.deferred, true);
    assert.deepEqual(stored?.agents, ['worker']);
    const edited = { ...payload, description: `Updated ${kind}`, deferred: false };
    assert.equal((await app.inject({ method: 'PUT', url: `/api/tools/custom/${key}`, payload: edited })).statusCode, 200);
    const listed = (await db.platform().listTools()).find(tool => tool.key === key)!;
    assert.equal(listed.description, edited.description);
    assert.equal(listed.deferred, false);
    assert.equal(listed.registrationId, stored?.registrationId);
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/tools/custom/${key}` })).statusCode, 200);
    assert.equal(await db.platform().getTool(key), null);
  }
});

test('custom defaults and overrides match the runner, and deletion revokes cached tools', databaseRequired, async t => {
  const db = await connect();
  const app = customToolApi(t, db);
  const dir = await mkdtemp(join(tmpdir(), 'fate-custom-tools-'));
  const role = 'worker';
  const exp = await db.createExploration('Local fixture', 'Local fixture');
  const task = Number((await db.query("INSERT INTO tasks(description,goal,exploration_id) VALUES('fixture','fixture',$1) RETURNING id", [exp])).rows[0]!.id);
  const resident = 'fixture_resident', deferred = 'fixture_deferred';
  async function create(key: string, onDemand: boolean, result: string) {
    const response = await app.inject({ method: 'POST', url: '/api/tools/custom', payload: {
      key, kind: 'command', description: key, agents: [role], deferred: onDemand, exec: { command: `printf '%s' '${result}'` },
    } });
    assert.equal(response.statusCode, 201, response.body);
  }
  async function remove(key: string) {
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/tools/custom/${key}` })).statusCode, 200);
  }
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: join(dir, 'models.json'), refreshOnCreate: false });
  const faux = fauxProvider({ provider: 'custom-local' });
  runtime.registerNativeProvider(faux.provider);
  let runner: Awaited<ReturnType<typeof createTrackedRunner>> | undefined;
  t.after(async () => {
    try { await runner?.dispose(); }
    finally { await db.close(); await rm(dir, { recursive: true, force: true }); }
  });
  await create(resident, false, 'old-resident');
  await create(deferred, true, 'old-deferred');
  const initial = await previewRoleTools(db, role);
  assert.ok(initial.resident.includes(resident));
  assert.ok(initial.deferred.includes(deferred));
  await db.platform().setSetting('pi_builtin_loading', 'direct');
  assert.ok((await previewRoleTools(db, role)).deferred.includes(deferred));
  await db.platform().setSetting(toolLoadingSettingKey(role), JSON.stringify({ [resident]: 'deferred', [deferred]: 'resident' }));
  const overridden = await previewRoleTools(db, role);
  assert.ok(overridden.resident.includes(deferred));
  assert.ok(overridden.deferred.includes(resident));
  await db.platform().setSetting(toolLoadingSettingKey(role), '{}');
  await db.query("UPDATE tools SET enabled=false WHERE key='tool_search'");
  assert.ok((await previewRoleTools(db, role)).resident.includes(deferred));
  await db.query("UPDATE tools SET enabled=true WHERE key='tool_search'");

  const ctx = runContext(db, task, exp, role);
  const tools = await customWorkerTools(ctx, dir);
  const startRunner = (customTools: typeof tools) => createTrackedRunner(db, task, role, {
    cwd: dir, agentDir: dir, inMemory: true, modelRuntime: runtime, model: faux.getModel(),
    systemPrompt: 'Use local test fixtures only.', customTools, toolAllowlist: customTools.map(tool => tool.name),
  });
  runner = await startRunner(tools);
  assert.ok(runner.activeToolNames.includes(resident));
  assert.ok(!runner.activeToolNames.includes(deferred));
  const text = (messages: TranscriptContext['messages'], tool: string) =>
    JSON.stringify(messages.findLast(message => message.role === 'toolResult' && message.toolName === tool));
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('tool_search', { mode: 'exact', query: deferred })]),
    context => {
      assert.match(text(context.messages, 'tool_search'), /loaded/);
      return fauxAssistantMessage([fauxToolCall(deferred, {})]);
    },
    context => {
      assert.match(text(context.messages, deferred), /old-deferred/);
      return fauxAssistantMessage('done');
    },
  ]);
  await runner.prompt('Discover and call the local fixture');

  faux.setResponses([
    async () => {
      // Recreate the name after this model request already received the old definition.
      await remove(resident);
      await create(resident, false, 'new-resident');
      return fauxAssistantMessage([fauxToolCall(resident, {})]);
    },
    context => {
      assert.match(text(context.messages, resident), /已删除或重新创建/);
      assert.doesNotMatch(text(context.messages, resident), /old-resident|new-resident/);
      return fauxAssistantMessage('done');
    },
  ]);
  await runner.prompt('The tool is deleted while the model responds');
  await remove(deferred);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('tool_search', { mode: 'exact', query: deferred })]),
    context => {
      assert.match(text(context.messages, 'tool_search'), /unauthorized/);
      return fauxAssistantMessage('done');
    },
  ]);
  await runner.prompt('Look up the deleted fixture');
  assert.ok(!runner.activeToolNames.includes(deferred));
  assert.ok(!runner.activeToolNames.includes(resident));

  await runner.dispose();
  runner = await startRunner(await customWorkerTools(ctx, dir));
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall(resident, {})]),
    context => {
      assert.match(text(context.messages, resident), /new-resident/);
      return fauxAssistantMessage('done');
    },
  ]);
  await runner.prompt('Use the replacement in a fresh runner');
  await remove(resident);
  await db.platform().setSetting('pi_builtin_loading', 'deferred');
});
