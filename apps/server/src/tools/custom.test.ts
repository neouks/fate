import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { customWorkerTools, renderToolTemplate } from './custom.js';
import { BASH_COMMAND_SCHEMA } from './custom-bash.js';
import { runContext } from './context.js';
import {journalTools} from '../pi/operation-tools.js';
import type {WorkerOperationJournal} from '../db/operation-journal.js';
import type { Database } from '../db/index.js';

export function customDatabase(timeout = 30000) {
  const row = { key: 'file_info', kind: 'bash', system: false, enabled: true, agents: ['worker'],
    description: '使用 Bash 读取文件信息。', schema: { type: 'object', properties: { stale: {type:'string'} } },
    exec: { when_to_use: '需要查看文件时。', timeout_ms: timeout }, registrationId: 'test-registration' };
  const db = {
    platform: () => ({ listTools: async () => [row], getSetting: async () => 'cmd' }),
    query: async () => ({ rows: [{ ...row, registration_id: row.registrationId }] }),
  } as unknown as Database;
  return { row, db };
}

test('HTTP interpolation still supports declared placeholders', () => {
  assert.equal(renderToolTemplate('/items/{id}', {id:42}), '/items/42');
  assert.throws(() => renderToolTemplate('/items/{id}', {}), /缺少模板参数/);
});

test('custom Bash exposes only command and preserves raw Bash syntax, env and cwd', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'fate bash '));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { db, row } = customDatabase();
  const seen: unknown[] = [];
  const [tool] = await customWorkerTools(runContext(db,1,1,'worker'),cwd,async input => { seen.push(input.args); },{ FATE_BASH_TEST: 'from-env' });
  assert.deepEqual(tool!.parameters, BASH_COMMAND_SCHEMA);
  assert.match(tool!.description,/需要查看文件时/);
  assert.match(tool!.description,/30000 毫秒/);
  const command = 'v="hello world"\nprintf \'%s\\n\' "${v}" "{literal}" "$FATE_BASH_TEST" > result.txt\ncat result.txt | tr a-z A-Z';
  const result = await tool!.execute('raw', {command},undefined,undefined,undefined as never);
  assert.match(JSON.stringify(result.content),/HELLO WORLD\\n\{LITERAL\}\\nFROM-ENV/);
  assert.deepEqual(seen,[{command,custom_tool:row.key}]);
  await assert.rejects(tool!.execute('bad',{command:'echo forbidden',timeout:999},undefined,undefined,undefined as never),/只接受 command/);
  row.enabled = false;
  await assert.rejects(tool!.execute('revoked',{command:'echo forbidden'},undefined,undefined,undefined as never),/已禁用/);
  assert.deepEqual(await customWorkerTools(runContext(db,1,1,'worker'),cwd),[]);
});

test('custom Bash uses operator timeout, reports failure and honours cancellation', {timeout:10000}, async () => {
  const {db} = customDatabase(150);
  const [tool] = await customWorkerTools(runContext(db,1,1,'worker'),os.tmpdir());
  const failed = await tool!.execute('exit',{command:'echo diagnostic >&2; exit 7'},undefined,undefined,undefined as never);
  assert.equal(failed.isError,true); assert.match(JSON.stringify(failed.content),/7/);
  const saved: unknown[] = [];
  const journal = {begin:async()=>({id:1}), finish:async(_id:number,result:unknown)=>{saved.push(result);}, uncertain:async()=>{assert.fail('settled custom Bash timeout must not block the worker');}} as unknown as WorkerOperationJournal;
  const wrapped = journalTools(journal,runContext(db,1,1,'worker'),new Set(['file_info']))(tool!);
  const timedOut = await wrapped.execute('timeout',{command:'echo before-timeout; sleep 5'},undefined,undefined,undefined as never);
  assert.equal(timedOut.isError,true); assert.match(JSON.stringify(timedOut.content),/before-timeout[\s\S]*timed out/i);
  assert.equal(saved.length,1);
  const next=await wrapped.execute('next',{command:'printf next-ok'},undefined,undefined,undefined as never);
  assert.match(JSON.stringify(next.content),/next-ok/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(tool!.execute('cancel',{command:'sleep 5'},controller.signal,undefined,undefined as never));
});


test('selected file path reaches model and each executor without leaking across tools',async t=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'fate tool paths '));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const firstPath=path.join(cwd,"Tool 'One'.sh"),secondPath=path.join(cwd,'Tool Two.sh');
  await writeFile(firstPath,'printf selected-one');await writeFile(secondPath,'printf selected-two');
  const {db,row}=customDatabase();
  Object.assign(row.exec,{tool_path:firstPath});
  const [first]=await customWorkerTools(runContext(db,1,1,'worker'),cwd);
  assert.ok(first!.description.includes(JSON.stringify(firstPath)));
  const one=await first!.execute('one',{command:'bash "$TOOL_PATH"'},undefined,undefined,undefined as never);
  assert.match(JSON.stringify(one.content),/selected-one/);
  Object.assign(row.exec,{tool_path:secondPath});
  const [second]=await customWorkerTools(runContext(db,1,1,'worker'),cwd);
  const two=await second!.execute('two',{command:'bash "$TOOL_PATH"'},undefined,undefined,undefined as never);
  assert.match(JSON.stringify(two.content),/selected-two/);
  await rm(secondPath);
  const missing=await second!.execute('missing',{command:'echo should-not-run'},undefined,undefined,undefined as never);
  assert.equal(missing.isError,true);assert.match(JSON.stringify(missing.content),/不存在.*命令未执行/);
});
