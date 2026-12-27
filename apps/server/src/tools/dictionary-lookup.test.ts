import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {Database} from '../db/index.js';
import {postgresDSN} from '../config/index.js';
import {runContext} from './context.js';
import {dictionaryLookupTool} from './dictionary-lookup.js';

const prepare=(tool:ReturnType<typeof dictionaryLookupTool>,args:Record<string,unknown>)=>validateToolArguments(tool,
  {type:'toolCall',id:'fixture',name:tool.name,arguments:tool.prepareArguments!(args) as never});

test('dictionary schema supports categories and rejects invalid paging',()=>{
  const tool=dictionaryLookupTool(runContext({} as Database,1,1,'worker'));
  for(const mode of ['categories','list','info','entries'])assert.equal(prepare(tool,{mode}).mode,mode);
  assert.equal(prepare(tool,{mode:'list',category:''}).category,'');
  for(const args of [{mode:'unknown'},{mode:'categories',offset:-1},{mode:'categories',limit:1001}])
    assert.throws(()=>prepare(tool,args));
});

test('dictionary tool traverses categories, uncategorized dictionaries and exact string content',{
  skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000,
},async t=>{
  const schema='dictionary_lookup_'+randomUUID().replaceAll('-','');
  const connectionString=postgresDSN().dsn;
  const admin=new pg.Client({connectionString});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
  const db=new Database(new pg.Pool({connectionString,options:'-c search_path='+schema}));
  t.after(async()=>{try{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');}finally{await admin.end();}});
  await db.query(readFileSync(new URL('../db/sql/dictionaries.sql',import.meta.url),'utf8'));
  await db.query(`INSERT INTO dictionary_categories(id,name,nkey) VALUES(1,'Users','users'),(2,'Passwords','passwords'),(3,'Empty','empty');
    INSERT INTO dictionaries(id,name,category_id) VALUES(1,'sample-a',1),(2,'sample-b',1),(3,'sample-c',2),(4,'sample-d',NULL),(5,'sample-empty',2);`);
  const entries=['000sample',' leading and trailing ','字典样本'];
  for(const value of entries)await db.query('INSERT INTO dictionary_entries(dictionary_id,value) VALUES(1,$1)',[value]);
  await db.query('INSERT INTO dictionary_entries(dictionary_id,value) VALUES(3,$1)',['other sample']);
  for(const role of ['planner','worker'] as const){
    const tool=dictionaryLookupTool(runContext(db,1,1,role));
    async function call(args:Record<string,unknown>){
      const result=await tool.execute(randomUUID(),prepare(tool,args));
      const text=result.content.find(c=>c.type==='text');assert.ok(text&&text.type==='text');
      assert.equal(result.isError,undefined,text.text);return JSON.parse(text.text);
    }
    const categories=[];
    let offset:number|null=0;
    do{
      const page=await call({mode:'categories',offset,limit:1});
      assert.equal(page.uncategorized_count,1);categories.push(...page.items);offset=page.next_offset;
    }while(offset!==null);
    assert.deepEqual(categories,[{name:'Empty',dictionary_count:0},{name:'Passwords',dictionary_count:2},{name:'Users',dictionary_count:2}]);
    assert.deepEqual((await call({mode:'categories',search:'users'})).items,[{name:'Users',dictionary_count:2}]);
    assert.deepEqual((await call({mode:'categories',offset:99})).items,[]);
    assert.deepEqual((await call({mode:'list',category:' USERS ',limit:1})).items.map((v:{id:number})=>v.id),[1]);
    const second=await call({mode:'list',category:'Users',offset:1,limit:1});
    assert.deepEqual(second.items.map((v:{id:number})=>v.id),[2]);assert.equal(second.next_offset,null);
    assert.deepEqual((await call({mode:'list',category:''})).items.map((v:{id:number})=>v.id),[4]);
    assert.equal((await call({mode:'list'})).items.length,5);
    assert.deepEqual((await call({mode:'list',category:'Empty'})).items,[]);
    const values=[];offset=0;
    do{const page=await call({mode:'entries',dictionary_id:1,offset,limit:1});values.push(...page.items);offset=page.next_offset;}while(offset!==null);
    assert.deepEqual(values,entries);
    assert.deepEqual((await call({mode:'entries',dictionary_id:1,search:'000'})).items,['000sample']);
    assert.deepEqual((await call({mode:'entries',dictionary_id:5})).items,[]);
    const info=(await call({mode:'info',dictionary_id:1})).dictionary;
    assert.equal(info.entry_count,3);assert.equal(info.size_bytes,Buffer.byteLength(entries.join('\n')+'\n'));
    const missing=await tool.execute(randomUUID(),prepare(tool,{mode:'entries',dictionary_id:999}));assert.equal(missing.isError,true);
  }
});
