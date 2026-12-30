import assert from 'node:assert/strict';
import test from 'node:test';
import {createReadCache} from './read-cache.js';

test('read cache keeps recently used entries and retries after a failed refresh', async () => {
  let time = 0;
  const read = createReadCache<string>(10, 2, () => time);
  let calls = 0;
  const load = (key: string) => read(key, async () => `${key}-${++calls}`);

  assert.equal(await load('a'), 'a-1');
  assert.equal(await load('b'), 'b-2');
  assert.equal(await load('a'), 'a-1');
  assert.equal(await load('c'), 'c-3');
  assert.equal(await load('a'), 'a-1');
  assert.equal(await load('b'), 'b-4');

  time = 11;
  await assert.rejects(read('b', async () => { throw new Error('offline'); }), /offline/);
  assert.equal(await load('b'), 'b-5');
});
