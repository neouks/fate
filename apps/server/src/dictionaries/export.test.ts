import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm,readFile,appendFile,readdir,mkdir,symlink} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import pg from 'pg';
import {Database} from '../db/index.js';
import {postgresDSN} from '../config/index.js';
import {runContext} from '../tools/context.js';
import {dictionaryLookupTool} from '../tools/dictionary-lookup.js';
import {exportDictionaries,dictionaryExportStatus} from './export.js';

// Local fixtures only. No authentication endpoints, credential generation or network adapters.
test('complete dictionary export is bounded, snapshot-consistent, isolated and independently verifiable',{
  skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000,
},async t=>{
  const schema='dictionary_export_'+randomUUID().replaceAll('-',''),connectionString=postgresDSN().dsn;
  const admin=new pg.Client({connectionString});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
  const pool=new pg.Pool({connectionString,options:'-c search_path='+schema}),db=new Database(pool);
  const cwd=await mkdtemp(path.join(tmpdir(),'fate-dictionary-export-'));
  t.after(async()=>{try{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');}finally{await admin.end();await rm(cwd,{recursive:true,force:true});}});
  await db.query(readFileSync(new URL('../db/sql/dictionaries.sql',import.meta.url),'utf8'));
  await db.query(`INSERT INTO dictionaries(id,name) VALUES (1,'samples'),(2,'overlap'),(3,'empty');
    INSERT INTO dictionary_entries(dictionary_id,value) SELECT 1,'sample-'||i FROM generate_series(1,4101) i;
    INSERT INTO dictionary_entries(dictionary_id,value) VALUES(2,'sample-1'),(2,'sample-4101');`);
  const exact=['000sample',' leading and trailing ','字典样本','two\nlines'];
  for(const value of exact)await db.query('INSERT INTO dictionary_entries(dictionary_id,value) VALUES(2,$1)',[value]);
  const ctx=runContext(db,1,1,'worker',{cwd});
  const out=await exportDictionaries(ctx,[1,2,1]);
  assert.equal(out.complete_export,true);assert.equal(out.count,4105);assert.equal(out.source_entries,4107);
  assert.equal(out.duplicates_removed,2);assert.equal(out.test_coverage,'not_recorded');
  const content=(await readFile(out.path,'utf8')).trimEnd().split('\n').map(line=>JSON.parse(line));
  assert.equal(content.length,4105);assert.deepEqual(content.slice(-4),exact);
  assert.equal(JSON.stringify(out).includes('000sample'),false,'tool receipts must not contain dictionary entries');
  assert.deepEqual(await dictionaryExportStatus(ctx,out.job_id),out);
  await db.query("INSERT INTO dictionary_entries(dictionary_id,value) VALUES (1,'later')");
  assert.equal((await dictionaryExportStatus(ctx,out.job_id)).count,4105,'exports are immutable snapshots');
  await appendFile(out.path,'"tampered"\n');
  await assert.rejects(dictionaryExportStatus(ctx,out.job_id),/改变|完整/);
  const empty=await exportDictionaries(ctx,[3]);assert.equal(empty.count,0);assert.equal((await dictionaryExportStatus(ctx,empty.job_id)).count,0);
  const parent=path.dirname(out.path),exportsDir=path.dirname(parent),before=await readdir(exportsDir);
  await assert.rejects(exportDictionaries(ctx,[999]),/不存在/);
  assert.deepEqual(await readdir(exportsDir),before,'failed exports leave no published or staging directories');
  await assert.rejects(exportDictionaries(runContext(db,1,1,'worker'),[1]),/工作目录/);
  await assert.rejects(dictionaryExportStatus(ctx,'../../elsewhere'),/job_id/);
  const sibling=path.join(cwd,'sibling');await mkdir(sibling);
  await assert.rejects(dictionaryExportStatus({...ctx,cwd:sibling},out.job_id),{code:'ENOENT'});
  const linked=path.join(cwd,'linked'),outside=path.join(cwd,'outside');await mkdir(linked);await mkdir(outside);
  await symlink(outside,path.join(linked,'outputs'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(exportDictionaries({...ctx,cwd:linked},[1]),/链接/);
  assert.deepEqual(await readdir(outside),[]);
  const tool=dictionaryLookupTool(ctx);
  const filtered=await tool.execute('fixture',{mode:'export',dictionary_id:1,limit:50});assert.equal(filtered.isError,true);

  // Modify source rows after the first FETCH: later chunks must retain the same MVCC snapshot.
  const originalConnect=pool.connect.bind(pool);
  const snapshotPool={connect:async()=>{
    const client=await originalConnect();let fetched=false;
    return {release:()=>client.release(),query:async(sql:string,args?:unknown[])=>{
      const rows=await client.query(sql,args);
      if(sql.startsWith('FETCH')&&!fetched){fetched=true;await admin.query(`DELETE FROM ${schema}.dictionary_entries WHERE value='sample-4000'`);}
      return rows;
    }};
  }};
  const snapshot=await exportDictionaries({...ctx,db:{pool:snapshotPool} as unknown as Database},[1]);
  assert.equal(snapshot.count,4102);assert.match(await readFile(snapshot.path,'utf8'),/sample-4000/);
  // Cancel after a chunk. No partially exported file may look complete.
  const controller=new AbortController();
  const cancelledPool={connect:async()=>{
    const client=await originalConnect();return {release:()=>client.release(),query:async(sql:string,args?:unknown[])=>{
      const rows=await client.query(sql,args);if(sql.startsWith('FETCH'))controller.abort();return rows;
    }};
  }};
  const files=await readdir(exportsDir);
  await assert.rejects(exportDictionaries({...ctx,signal:controller.signal,db:{pool:cancelledPool} as unknown as Database},[1]));
  assert.deepEqual(await readdir(exportsDir),files);
});
