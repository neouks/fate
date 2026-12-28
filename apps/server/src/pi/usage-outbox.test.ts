import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setImmediate} from 'node:timers/promises';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {closeUsageOutbox,configureUsageOutbox,replayUsageOutbox,saveUsageReceipt,type UsageReceipt} from './usage-outbox.js';

test('shutdown waits for the in-flight receipt and storage replays it after reopening', {timeout:10000}, async t => {
 const directory = await mkdtemp(path.join(tmpdir(),'fate-usage-shutdown-'));
 t.after(() => rm(directory,{recursive:true,force:true}));
 let entered!: () => void;
 let release!: () => void;
 const saving = new Promise<void>(resolve => {entered=resolve;});
 const resume = new Promise<void>(resolve => {release=resolve;});
 t.after(release);
 const receipt: UsageReceipt = {
  requestID:randomUUID(),auditID:42,status:'completed',finishedAt:new Date().toISOString(),
  usage:{input:15,output:5,cacheRead:0,cacheWrite:0,inputTotal:15,totalTokens:20,
   _input_total_known:true,_cache_read_known:true,_quality:'complete',
   _known_fields:['input','output','cacheRead','cacheWrite'],_source:'provider',_receipt_seq:1},
 };
 const identity = randomUUID();
 let databaseAvailable = false;
 let restoredUsage: unknown;
 const db = {
  query:async () => ({rows:[{identity}]}),
  transaction:async (callback:(tx:Database)=>Promise<void>) => {
   const tx = {query:async (sql:string, values: unknown[]) => {
    if (sql.startsWith('UPDATE llm_usage_ledger')) restoredUsage=JSON.parse(String(values[2]));
    if (!sql.startsWith('SELECT audit_id')) return {rowCount:1};
    entered();
    await resume;
    if (!databaseAvailable) throw new Error('fixture database unavailable');
    return {rows:[{audit_id:42}]};
   }} as unknown as Database;
   return callback(tx);
  },
 } as unknown as Database;
 configureUsageOutbox(db,directory);
 const save = saveUsageReceipt(db,receipt);
 await saving;
 let closed = false;
 const close = closeUsageOutbox(db).then(() => {closed=true;});
 await setImmediate();
 try {
  assert.equal(closed,false);
  assert.deepEqual(await readdir(path.join(directory,'usage-outbox')),[receipt.requestID+'.1.json']);
 } finally {
  release();
  await Promise.all([save,close]);
 }
 assert.equal(await save,true);
 assert.ok(closed);
 assert.deepEqual(await readdir(path.join(directory,'usage-outbox')),[receipt.requestID+'.1.json']);

 databaseAvailable=true;
 configureUsageOutbox(db,directory);
 try {
  assert.equal(await replayUsageOutbox(db),0);
  assert.deepEqual(restoredUsage,receipt.usage);
 } finally {
  await closeUsageOutbox(db);
 }
 assert.deepEqual(await readdir(path.join(directory,'usage-outbox')),[]);
});
