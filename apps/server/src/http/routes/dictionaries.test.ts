import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import Fastify from 'fastify';
import {openDatabase} from '../../db/index.js';
import {runContext} from '../../tools/context.js';
import {dictionaryLookupTool} from '../../tools/dictionary-lookup.js';
import {registerDictionaryRoutes} from './dictionaries.js';

test('dictionary import, editing, export and agent lookup', {
  skip: !process.env.FATE_DICTIONARY_TEST_DSN,
  timeout: 90_000,
}, async t => {
  process.env.FATE_PG_DSN = process.env.FATE_DICTIONARY_TEST_DSN;
  const db = await openDatabase();
  const app = Fastify({bodyLimit: 64*1024*1024});
  app.decorate('db', db);
  registerDictionaryRoutes(app);
  let id = 0;
  t.after(async () => {
    if (id) await db.query('DELETE FROM dictionaries WHERE id=$1',[id]);
    await app.close();
    await db.close();
  });

  const name=`test-${randomUUID()}`;
  const created=await app.inject({method:'POST',url:'/api/dictionaries',payload:{name,kind:'username',category:'login',tags:['test'],description:''}});
  assert.equal(created.statusCode,201,created.body);
  id=created.json<{id:number}>().id;
  const listed=(await app.inject('/api/dictionaries')).json<{items:{id:number}[]}>();
  assert.equal(typeof listed.items.find(item=>item.id===id)?.id,'number');
  assert.equal((await app.inject({method:'POST',url:'/api/dictionaries',payload:{name,kind:'username',tags:[]}})).statusCode,409);
  const base=`/api/dictionaries/${id}`;

  const imported=await app.inject({method:'POST',url:`${base}/import`,payload:{content:'alice\nbob\nalice\n'}});
  assert.deepEqual(imported.json(),{total:3,inserted:2,duplicates:1});
  assert.deepEqual((await app.inject({method:'POST',url:`${base}/import`,payload:{content:'alice\nbob'}})).json(),
    {total:2,inserted:0,duplicates:2});
  assert.equal((await app.inject({method:'POST',url:`${base}/import`,payload:{content:'x'.repeat(4*1024*1024+1)}})).statusCode,400);

  const page=(await app.inject(`${base}/entries`)).json<{items:{id:number;value:string}[];total:number}>();
  assert.equal(page.total,2);
  assert.equal(typeof page.items[0]?.id,'number');
  assert.deepEqual(page.items.map(item=>item.value),['alice','bob']);
  const updated=await app.inject({method:'PATCH',url:`${base}/entries/${page.items[0]!.id}`,payload:{value:'admin'}});
  assert.equal(updated.statusCode,200,updated.body);
  const exported=await app.inject(`${base}/export`);
  assert.equal(exported.headers['cache-control'],'no-store');
  assert.equal(exported.body,'admin\nbob\n');

  const tool=dictionaryLookupTool(runContext(db,1,1,'worker'));
  const catalog=await tool.execute('test-list',{mode:'list',kind:'username',tag:'test'} as never);
  const catalogData=JSON.parse((catalog.content[0] as {text:string}).text) as {items:{id:number}[]};
  assert.ok(catalogData.items.some(item=>Number(item.id)===id));
  const lookup=await tool.execute('test-entries',{mode:'entries',dictionary_id:id,limit:1} as never);
  const lookupData=JSON.parse((lookup.content[0] as {text:string}).text) as {items:{value:string}[];next_offset:number};
  assert.equal(lookupData.items[0]?.value,'admin');
  assert.equal(lookupData.next_offset,1);

  assert.equal((await app.inject({method:'DELETE',url:`${base}/entries/${page.items[1]!.id}`})).statusCode,200);
  assert.equal((await app.inject({method:'DELETE',url:base})).statusCode,200);
  id=0;
  assert.equal((await app.inject(`${base}/entries`)).statusCode,404);
});
