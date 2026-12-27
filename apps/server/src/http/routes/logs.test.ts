import assert from 'node:assert/strict';
import test from 'node:test';
import type {Database} from '../../db/index.js';
import {systemLogs} from './logs.js';

test('queued logs preserve the bounded original text and recover after a failed write', async () => {
  const writes: string[][] = [];
  const logs = systemLogs({
    async query(_sql: string, values: string[]) {
      writes.push(values);
      if (writes.length === 2) throw new Error('unavailable');
      const [level, tag, text] = values;
      return {rows: [{id: writes.length, created_at: new Date(), level, tag, text}]};
    },
  } as unknown as Database);
  const delivered: {seq: number; text: string}[] = [];
  logs.listeners.add(item => delivered.push(item));
  const original = 'https://user:secret@example.test/?token=secret Bearer secret ' + '文'.repeat(20000);
  logs.write('info', '标'.repeat(100), original);
  logs.write('warn', 'second', 'skip');
  logs.write('error', 'third', 'last');
  await logs.flush();

  assert.equal(writes.length, 3);
  const [, tag, message] = writes[0]!;
  assert.equal(tag, '标'.repeat(80));
  assert.equal(message, original.slice(0, 8000));
  assert.equal(delivered[0]?.text, message);
  assert.deepEqual(writes[2], ['error', 'third', 'last']);
  assert.deepEqual(delivered.map(item => item.seq), [1, 3]);
});
