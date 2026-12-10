import assert from 'node:assert/strict';
import test from 'node:test';
import {createReadCache} from './read-cache.js';

test('coalesces concurrent reads, expires, and retries failed refreshes',async()=>{
 let clock=0,calls=0;
 const cache=createReadCache<number>(10,2,()=>clock);
 const read=async()=>++calls;
 assert.deepEqual(await Promise.all([cache('a',read),cache('a',read),cache('a',read)]),[1,1,1]);
 assert.equal(await cache('a',read),1);
 clock=11;
 await assert.rejects(cache('a',async()=>{throw Error('offline');}));
 assert.equal(await cache('a',read),2);
 await cache('b',read);await cache('c',read);
 assert.equal(await cache('a',read),5);
});
