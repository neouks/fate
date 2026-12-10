import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from '../db/index.js';
import {classifyResourceCall} from '../pi/resource-usage.js';
import {runContext} from './context.js';
import {dictionaryLookupTool} from './dictionary-lookup.js';

test('dictionary metadata/content separation and bounded pagination',{skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
  const schema='dictionary_lookup_'+randomUUID().replaceAll('-','');
  const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
  t.after(async()=>{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
  await db.query(await readFile(new URL('../db/sql/dictionaries.sql',import.meta.url),'utf8'));
  await db.query(`INSERT INTO dictionary_categories(name,nkey) VALUES('分类','分类');
    INSERT INTO dictionaries(name,category_id) SELECT 'fixture-'||lpad(i::text,3,'0'),1 FROM generate_series(1,53)i;`);
  const id=Number((await db.query('SELECT min(id) AS id FROM dictionaries')).rows[0]!.id);
  const values=['private-content-unique','中文条目',' spaced ','😀'];
  await db.query('INSERT INTO dictionary_entries(dictionary_id,value) SELECT $1,unnest($2::text[])',[id,values]);
  const tool=dictionaryLookupTool(runContext(db,1,1,'worker'));
  const call=async(args:Record<string,unknown>)=>{
    const result=await tool.execute('fixture',args as never);
    const data=JSON.parse((result.content[0] as {text:string}).text);
    return {error:!!result.isError,data};
  };
  await t.test('info returns only metadata with precise UTF-8 exported text size',async()=>{
    const result=await call({mode:'info',dictionary_id:id});assert.equal(result.error,false);
    assert.deepEqual(result.data,{dictionary:{id,name:'fixture-001',category:'分类',entry_count:4,size_bytes:Buffer.byteLength(values.join('\n')+'\n')}});
    assert.equal(JSON.stringify(result.data).includes('private-content-unique'),false);
    const empty=await call({mode:'info',dictionary_id:id+1});assert.equal(empty.data.dictionary.entry_count,0);assert.equal(empty.data.dictionary.size_bytes,0);
    assert.equal((await call({mode:'info',dictionary_id:999999})).error,true);
    assert.equal((await call({mode:'info'})).error,true);
    assert.equal(classifyResourceCall('dictionary_lookup',{mode:'info',dictionary_id:id},{cwd:'.'},new Map(),new Map()),undefined);
  });
  await t.test('list honors page size/defaults and filters without returning content',async()=>{
    const first=await call({mode:'list'});assert.equal(first.error,false);assert.equal(first.data.items.length,20);assert.equal(first.data.next_offset,20);
    assert.deepEqual(Object.keys(first.data.items[0]).sort(),['category','entry_count','id','name']);
    assert.equal(JSON.stringify(first.data).includes('private-content-unique'),false);
    const ids:number[]=[];let offset:number|null=0;
    while(offset!==null){const result=await call({mode:'list',category:'分类',limit:7,offset});assert.ok(result.data.items.length<=7);ids.push(...result.data.items.map((item:{id:number})=>item.id));offset=result.data.next_offset;}
    assert.equal(ids.length,53);assert.equal(new Set(ids).size,53);
    const match=await call({mode:'list',search:'fixture-001',limit:1});assert.equal(match.data.items[0].id,id);assert.equal(match.data.next_offset,null);
    assert.deepEqual((await call({mode:'list',category:'不存在'})).data,{items:[],next_offset:null});
    assert.deepEqual((await call({mode:'list',offset:100})).data,{items:[],next_offset:null});
    assert.equal((await call({mode:'list',limit:50})).data.items.length,50);
  });
  await t.test('entries remain explicit, paginated and bounded; invalid mode never falls through to content',async()=>{
    const first=await call({mode:'entries',dictionary_id:id,limit:2});assert.deepEqual(first.data.items.map((item:{value:string})=>item.value),values.slice(0,2));assert.equal(first.data.next_offset,2);
    const next=await call({mode:'entries',dictionary_id:id,limit:2,offset:first.data.next_offset});assert.deepEqual(next.data.items.map((item:{value:string})=>item.value),values.slice(2));assert.equal(next.data.next_offset,null);
    assert.equal((await call({mode:'entries',dictionary_id:id})).data.items.length,4);
    assert.deepEqual((await call({mode:'entries',dictionary_id:id,search:'中文'})).data.items.map((item:{value:string})=>item.value),['中文条目']);
    for(const mode of ['list','entries'])for(const limit of [0,51,1.5])assert.equal((await call({mode,dictionary_id:id,limit})).error,true);
    for(const mode of ['list','entries'])assert.equal((await call({mode,dictionary_id:id,offset:-1})).error,true);
    assert.equal((await call({mode:'unknown',dictionary_id:id})).error,true);
    assert.equal((await call({dictionary_id:id})).error,true);
  });
});
