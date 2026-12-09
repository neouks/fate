import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import {postgresDSN} from '../../config/index.js';
import {Database} from '../../db/index.js';
import {runContext} from '../../tools/context.js';
import {dictionaryLookupTool} from '../../tools/dictionary-lookup.js';
import {registerDictionaryRoutes} from './dictionaries.js';

test('dictionary text editing (isolated PostgreSQL schema)',{skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
  const schema='dictionary_content_'+randomUUID().replaceAll('-','');
  const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
  const app=Fastify({bodyLimit:64*1024*1024});
  t.after(async()=>{await app.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
  await db.query(await readFile(new URL('../../db/sql/dictionaries.sql',import.meta.url),'utf8'));
  app.decorate('db',db);registerDictionaryRoutes(app);
  const created=await app.inject({method:'POST',url:'/api/dictionaries',payload:{name:'文本编辑测试',tags:['fixture']}});
  assert.equal(created.statusCode,201,created.body);const id=created.json().id;
  const base=`/api/dictionaries/${id}`;
  const read=async()=>{const r=await app.inject(`${base}/content`);assert.equal(r.statusCode,200,r.body);return r.json();};
  const save=(content:string,version:string)=>app.inject({method:'PUT',url:`${base}/content`,payload:{content,version}});
  const ok=(r:{statusCode:number;body:string})=>assert.equal(r.statusCode,200,r.body);
  await t.test('all entries beyond the former 100-row page are edited, normalized, ordered and visible to tools',async()=>{
    const lines=Array.from({length:1205},(_,i)=>`条目-${i}`);
    ok(await app.inject({method:'POST',url:`${base}/import`,payload:{content:lines.join('\n')}}));
    const doc=await read();assert.equal(doc.entry_count,1205);assert.equal(doc.content,lines.join('\n')+'\n');assert.equal(doc.has_more,false);
    const edited=[' 最前面的空格保留 ',...lines.reverse()];
    const r=await save('\uFEFF'+edited.join('\r\n')+'\r\n\r\n条目-0',doc.version);ok(r);
    assert.equal(r.json().duplicates,1);assert.equal(r.json().content,edited.join('\n')+'\n');
    assert.equal((await app.inject(`${base}/export`)).body,r.json().content);
    const tool=dictionaryLookupTool(runContext(db,1,1,'worker'));
    const result=await tool.execute('fixture',{mode:'entries',dictionary_id:id,limit:2} as never);
    assert.deepEqual(JSON.parse((result.content[0] as {text:string}).text).items.map((v:{value:string})=>v.value),edited.slice(0,2));
    const ids=(await db.query('SELECT id FROM dictionary_entries WHERE dictionary_id=$1 ORDER BY id',[id])).rows;
    ok(await save(r.json().content,r.json().version));
    assert.deepEqual((await db.query('SELECT id FROM dictionary_entries WHERE dictionary_id=$1 ORDER BY id',[id])).rows,ids);
  });
  await t.test('every legacy mutation invalidates a stale document; conflicting full saves have one winner',async()=>{
    let doc=await read();
    const added=await app.inject({method:'POST',url:`${base}/entries`,payload:{value:'追加'}});assert.equal(added.statusCode,201);
    assert.equal((await save('stale',doc.version)).statusCode,409);doc=await read();
    ok(await app.inject({method:'PATCH',url:`${base}/entries/${added.json().id}`,payload:{value:'已修改'}}));
    assert.equal((await save('stale',doc.version)).statusCode,409);doc=await read();
    ok(await app.inject({method:'DELETE',url:`${base}/entries/${added.json().id}`}));
    assert.equal((await save('stale',doc.version)).statusCode,409);doc=await read();
    ok(await app.inject({method:'POST',url:`${base}/import`,payload:{content:'外部导入'}}));
    assert.equal((await save('stale',doc.version)).statusCode,409);doc=await read();
    const results=await Promise.all([save('并发一',doc.version),save('并发二',doc.version)]);
    assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
    assert.equal((await read()).content,results.find(r=>r.statusCode===200)!.json().content);
  });
  await t.test('invalid versions and oversized/invalid text never delete existing content; empty save clears',async()=>{
    const doc=await read();
    assert.equal((await app.inject({method:'PUT',url:`${base}/content`,payload:{content:'missing version'}})).statusCode,428);
    for(const content of ['x'.repeat(2049),'null\0byte','x\n'.repeat(50_001),'界'.repeat(4*1024*1024/3+1)])
      assert.equal((await save(content,doc.version)).statusCode,400);
    assert.deepEqual(await read(),doc);
    assert.equal((await app.inject(`${base}/content?offset=-1`)).statusCode,400);
    assert.equal((await app.inject('/api/dictionaries/99999999/content')).statusCode,404);
    const cleared=await save('',doc.version);ok(cleared);assert.equal(cleared.json().entry_count,0);assert.equal(cleared.json().content,'');
    assert.equal((await app.inject(`${base}/export`)).body,'');
  });
  await t.test('large dictionary pages are read-only and cannot replace the full dictionary',async()=>{
    await db.query(`INSERT INTO dictionary_entries(dictionary_id,value) SELECT $1,'row-'||i FROM generate_series(1,50001) i`,[id]);
    const doc=await read();assert.equal(doc.editable,false);assert.equal(doc.next_offset,1000);assert.equal(doc.has_more,true);
    assert.equal(doc.content.split('\n').length,1001);
    const page=(await app.inject(`${base}/content?offset=50000`)).json();assert.equal(page.content,'row-50001\n');assert.equal(page.has_more,false);
    assert.equal((await save('partial overwrite',doc.version)).statusCode,413);
    assert.equal((await read()).entry_count,50001);
  });
});
