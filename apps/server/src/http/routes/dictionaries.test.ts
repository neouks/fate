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
  if(process.env.FATE_DICTIONARY_LEGACY_FIXTURE==='1') {
    const migrated=await db.query<{category:string}>('SELECT c.name AS category FROM dictionaries d JOIN dictionary_categories c ON c.id=d.category_id WHERE d.name=$1',['legacy-dictionary']);
    assert.equal(migrated.rows[0]?.category,'Legacy');
    const columns=await db.query<{column_name:string}>("SELECT column_name FROM information_schema.columns WHERE table_name='dictionaries' AND column_name IN ('kind','category')");
    assert.equal(columns.rowCount,0);
  }
  const reopened=await openDatabase();
  await reopened.close();
  const app = Fastify({bodyLimit: 64*1024*1024});
  app.decorate('db', db);
  registerDictionaryRoutes(app);
  let id = 0;
  let categoryID = 0;
  t.after(async () => {
    if (id) await db.query('DELETE FROM dictionaries WHERE id=$1',[id]);
    if (categoryID) await db.query('DELETE FROM dictionary_categories WHERE id=$1',[categoryID]);
    await app.close();
    await db.close();
  });

  const name=`test-${randomUUID()}`;
  const category=await app.inject({method:'POST',url:'/api/dictionary-categories',payload:{name:'login'}});
  assert.equal(category.statusCode,201,category.body);
  categoryID=category.json<{id:number}>().id;
  assert.equal((await app.inject({method:'POST',url:'/api/dictionary-categories',payload:{name:'LOGIN'}})).statusCode,409);
  const created=await app.inject({method:'POST',url:'/api/dictionaries',payload:{name,category_id:categoryID,tags:['test'],description:''}});
  assert.equal(created.statusCode,201,created.body);
  id=created.json<{id:number}>().id;
  const listed=(await app.inject('/api/dictionaries')).json<{items:{id:number;category_id:number;category:string;kind?:string}[]}>();
  const listedItem=listed.items.find(item=>item.id===id);
  assert.equal(typeof listedItem?.id,'number');
  assert.equal(listedItem?.category_id,categoryID);
  assert.equal(listedItem?.category,'login');
  assert.equal(listedItem?.kind,undefined);
  assert.equal((await app.inject({method:'POST',url:'/api/dictionaries',payload:{name,category_id:categoryID}})).statusCode,409);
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
  const catalog=await tool.execute('test-list',{mode:'list',category:'login'} as never);
  const catalogData=JSON.parse((catalog.content[0] as {text:string}).text) as {items:{id:number}[]};
  assert.ok(catalogData.items.some(item=>Number(item.id)===id));
  const lookup=await tool.execute('test-entries',{mode:'entries',dictionary_id:id,limit:1} as never);
  const lookupData=JSON.parse((lookup.content[0] as {text:string}).text) as {items:{value:string}[];next_offset:number};
  assert.equal(lookupData.items[0]?.value,'admin');
  assert.equal(lookupData.next_offset,1);

  assert.equal((await app.inject({method:'PATCH',url:`/api/dictionary-categories/${categoryID}`,payload:{name:'services'}})).statusCode,200);
  const renamed=(await app.inject('/api/dictionaries')).json<{items:{id:number;category:string}[]}>();
  assert.equal(renamed.items.find(item=>item.id===id)?.category,'services');
  assert.equal((await app.inject({method:'DELETE',url:`/api/dictionary-categories/${categoryID}`})).statusCode,200);
  categoryID=0;
  const unclassified=(await app.inject('/api/dictionaries')).json<{items:{id:number;category:string|null;category_id:number|null}[]}>();
  assert.equal(unclassified.items.find(item=>item.id===id)?.category_id,null);
  assert.equal(unclassified.items.find(item=>item.id===id)?.category,null);
  assert.equal((await app.inject(`${base}/entries`)).json<{total:number}>().total,2);

  assert.equal((await app.inject({method:'DELETE',url:`${base}/entries/${page.items[1]!.id}`})).statusCode,200);
  assert.equal((await app.inject({method:'DELETE',url:base})).statusCode,200);
  id=0;
  assert.equal((await app.inject(`${base}/entries`)).statusCode,404);
});
