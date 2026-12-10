import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import pg from 'pg';
import {postgresDSN} from '../../config/index.js';
import {Database} from '../../db/index.js';
import {projectResourceUsage,resourceUsageDetail} from '../../db/resource-usage.js';
import {classifyResourceCall} from '../../pi/resource-usage.js';
import {DictionaryImport,dictionaryZip} from '../../dictionaries/archive.js';
import {registerDictionaryRoutes} from './dictionaries.js';

test('dictionary transfer and native reference metering (isolated PostgreSQL schema)',{skip:process.env.FATE_TEST_DB!=='1',timeout:60_000},async t=>{
  const schema='dictionary_transfer_'+randomUUID().replaceAll('-','');
  const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
  const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema} -c lock_timeout=5s`}));
  const app=Fastify();await app.register(multipart);app.decorate('db',db);registerDictionaryRoutes(app);
  t.after(async()=>{await app.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
  // Start from the prior schema, then run the real migration twice.
  const sql=await readFile(new URL('../../db/sql/dictionaries.sql',import.meta.url),'utf8');
  await db.query(`CREATE TABLE dictionaries(id BIGSERIAL PRIMARY KEY,name TEXT NOT NULL,tags TEXT[] NOT NULL DEFAULT '{}',description TEXT NOT NULL DEFAULT '',created_at TIMESTAMPTZ DEFAULT now(),updated_at TIMESTAMPTZ DEFAULT now());
    CREATE UNIQUE INDEX dictionaries_name_key ON dictionaries(lower(name));INSERT INTO dictionaries(name) VALUES('existing');`);
  await db.query(sql);await db.query(sql);
  assert.equal((await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='dictionaries' AND column_name IN ('tags','description')`,[schema])).rowCount,0);
  const upload=async(files:{name:string;data:Buffer}[])=>{
    const boundary='fate-fixture-boundary';
    const body=Buffer.concat([...files.flatMap(file=>[Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),file.data,Buffer.from('\r\n')]),Buffer.from(`--${boundary}--\r\n`)]);
    return app.inject({method:'POST',url:'/api/dictionaries/import',headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload:body});
  };
  let dictionaryID=0;
  await t.test('atomic ZIP import, category-scoped names, duplicates and export roundtrip',async()=>{
    const zip=dictionaryZip([{path:'账号/users.txt',data:Buffer.from('alice\nbob\nalice')},{path:'服务/users.txt',data:Buffer.from('guest')},{path:'plain.txt',data:Buffer.from('root')}]);
    const imported=await upload([{name:'test.zip',data:zip}]);assert.equal(imported.statusCode,201,imported.body);
    assert.equal(imported.json().inserted,4);assert.equal(imported.json().duplicates,1);
    dictionaryID=imported.json().items.find((v:{category:string})=>v.category==='账号').id;
    const second=await upload([{name:'test.zip',data:zip}]);assert.equal(second.statusCode,201,second.body);assert.equal(second.json().inserted,0);assert.equal(second.json().duplicates,5);
    const downloaded=await app.inject('/api/dictionaries/export');assert.equal(downloaded.statusCode,200,downloaded.body);
    const parsed=new DictionaryImport();await parsed.addUpload('export.zip',downloaded.rawPayload);
    assert.deepEqual(parsed.files.find(file=>file.category==='账号')?.lines,['alice','bob']);
    const roundtrip=await upload([{name:'roundtrip.zip',data:downloaded.rawPayload}]);assert.equal(roundtrip.json().inserted,0);
    const categories=(await app.inject('/api/dictionary-categories')).json().items;
    const categoryID=categories.find((v:{name:string})=>v.name==='账号').id;
    const categoryExport=await app.inject(`/api/dictionaries/export?category_id=${categoryID}`);
    const one=new DictionaryImport();await one.addUpload('one.zip',categoryExport.rawPayload);assert.equal(one.files.length,1);
    const conflict=await app.inject({method:'POST',url:'/api/dictionaries',payload:{name:'USERS',category_id:categoryID}});assert.equal(conflict.statusCode,409);
    const root=await app.inject({method:'POST',url:'/api/dictionaries',payload:{name:'users'}});assert.equal(root.statusCode,201);
    const removed=await app.inject({method:'DELETE',url:`/api/dictionary-categories/${categoryID}`});assert.equal(removed.statusCode,409);
    assert.equal((await app.inject(`/api/dictionaries/${dictionaryID}/content`)).json().entry_count,2);
  });
  await t.test('folder paths retained, failed batch leaves no partial dictionaries, concurrent imports deduplicate',async()=>{
    const imported=await upload([{name:'Folder/nested/a.txt',data:Buffer.from('line')}]);assert.equal(imported.statusCode,201,imported.body);assert.equal(imported.json().items[0].category,'nested');
    const before=(await app.inject('/api/dictionaries')).json().items.length;
    const failed=await upload([{name:'never-created.txt',data:Buffer.from('valid')},{name:'bad.txt',data:Buffer.from('x'.repeat(2049))}]);assert.equal(failed.statusCode,400,failed.body);
    assert.equal((await app.inject('/api/dictionaries')).json().items.length,before);
    const concurrent=await Promise.all([upload([{name:'same.txt',data:Buffer.from('a\nb')}]),upload([{name:'same.txt',data:Buffer.from('a\nb')}])]);
    for(const result of concurrent)assert.equal(result.statusCode,201,result.body);
    assert.equal(concurrent.reduce((n,r)=>n+r.json().inserted,0),2);
  });
  await t.test('native resource receipts deduplicate replays and out-of-order results; usage paginates',async()=>{
    await db.query(`CREATE TABLE runtime_role_configs(id TEXT PRIMARY KEY,role TEXT,task_id BIGINT,conversation_id BIGINT,effective JSONB,finished_at TIMESTAMPTZ,expires_at TIMESTAMPTZ);
      CREATE TABLE native_activity_runs(runtime_id TEXT PRIMARY KEY,identity JSONB,session_id TEXT);
      CREATE TABLE skill_usage(id BIGSERIAL,skill TEXT,agent_key TEXT,task_id BIGINT,intent_id BIGINT,session_id TEXT,ts TIMESTAMPTZ);
      CREATE TABLE mcp_usage(id BIGSERIAL,server_name TEXT,server_id BIGINT,tool_name TEXT,agent_key TEXT,task_id BIGINT,intent_id BIGINT,session_id TEXT,ts TIMESTAMPTZ);`);
    const resourceSQL=await readFile(new URL('../../db/sql/resource-usage.sql',import.meta.url),'utf8');
    await db.query(resourceSQL.split('-- Dictionary reads')[0]!.replace("'skill','mcp','dictionary'", "'skill','mcp'"));
    await db.query(`INSERT INTO resource_usage(runtime_id,call_key,kind,resource_name,server_id,operation,tool_call_id,agent_key,turn_id,outcome)
      VALUES('old-runtime','old-call','mcp','existing-server',9,'lookup','old-call','planner','turn','succeeded')`);
    await db.query(resourceSQL);await db.query(resourceSQL);
    const previous=await resourceUsageDetail(db,'mcp',9,20);assert.equal(previous.stats[0]?.calls,1);assert.equal(previous.calls[0]?.outcome,'succeeded');
    await db.query(`INSERT INTO runtime_role_configs VALUES('runtime','worker',42,NULL,'{"usage_scope":{"intentID":7}}',NULL,now()+interval '1 hour');
      INSERT INTO native_activity_runs VALUES('runtime','{"source":{"scope":"task","scopeID":5},"turn_id":"turn"}','session');`);
    assert.equal(classifyResourceCall('dictionary_lookup',{mode:'list'},{cwd:'.'},new Map(),new Map()),undefined);
    const descriptor=classifyResourceCall('dictionary_lookup',{mode:'entries',dictionary_id:dictionaryID},{cwd:'.'},new Map(),new Map());assert.equal(descriptor?.kind,'dictionary');
    for(let i=0;i<23;i++){
      const native={runtime_id:'runtime',key:'event',source_hash:'hash',call_key:i.toString(16).padStart(64,'0')};
      const end={kind:'tool_result',tool:'dictionary_lookup',tool_use_id:`call-${i}`,is_error:i===0};
      const start={kind:'tool_use',tool:'dictionary_lookup',tool_use_id:`call-${i}`,metadata:{resource_call:descriptor}};
      await projectResourceUsage(db,end,native);await projectResourceUsage(db,start,native);await projectResourceUsage(db,start,native);await projectResourceUsage(db,end,native);
    }
    const usage=await app.inject(`/api/dictionaries/${dictionaryID}/usage`);assert.equal(usage.statusCode,200,usage.body);
    assert.equal(usage.json().stats.calls,23);assert.equal(usage.json().stats.failed,1);assert.equal(usage.json().stats.succeeded,22);assert.equal(usage.json().items.length,20);assert.equal(usage.json().items[0].task_id,42);assert.equal(usage.json().items[0].intent_id,7);
    assert.equal((await app.inject(`/api/dictionaries/${dictionaryID}/usage?page=2`)).json().items.length,3);
    assert.equal((await app.inject(`/api/dictionaries/${dictionaryID}/usage?outcome=failed&agent=work`)).json().stats.calls,1);
    assert.equal((await app.inject(`/api/dictionaries/${dictionaryID}/usage?page=-1`)).statusCode,400);
  });
});
