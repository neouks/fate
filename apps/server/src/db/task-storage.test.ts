import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from './index.js';
import {migrateOperationJournal} from './operation-journal.js';
import {taskStorageReader} from './task-storage.js';

test('task storage batches overlapping requests and scopes files by task and exploration',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'task-storage-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const sessions=path.join(dir,'sessions'),workspace=path.join(dir,'tasks','1','nested');
  await mkdir(sessions);
  await mkdir(workspace,{recursive:true});
  await writeFile(path.join(workspace,'file'),'abc');
  await writeFile(path.join(sessions,'exp9-planner.jsonl'),'12345');
  await writeFile(path.join(sessions,'exp9-worker-i1.jsonl'),'6789');
  await writeFile(path.join(sessions,'exp9-main-2.jsonl'),'00');
  await writeFile(path.join(sessions,'exp90-main.jsonl'),'other');
  if(process.platform!=='win32')await symlink(sessions,path.join(workspace,'outside'),'dir');
  let queries=0,visible=true;
  const db={query:async(sql:string)=>{
    const rows=visible?[{id:'1',exploration_id:'9'}]:[];
    if(!sql.startsWith('WITH'))return {rows};
    queries++;
    return {rows:rows.map(owner=>({...owner,attachment_bytes:6,database_bytes:7,evidence_bytes:8,recording_bytes:9}))};
  }} as unknown as Database;
  const read=taskStorageReader(db,dir);
  const [a,b]=await Promise.all([read([1]),read([1])]);
  assert.deepEqual(a,b);
  assert.deepEqual(a[1],{total_bytes:44,file_bytes:20,recording_bytes:9,database_bytes:7,evidence_bytes:8,partial:false});
  assert.deepEqual(await read([1]),a);
  assert.equal(queries,1);
  visible=false;
  assert.deepEqual(await read([1]),{});
});

test('storage sums all recording bodies and deduplicates evidence within each task',
  {skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'task-storage-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const pool=new pg.Pool({connectionString:postgresDSN().dsn});
  const client=await pool.connect();
  t.after(async()=>{try{await client.query('ROLLBACK');}finally{client.release();await pool.end();}});
  const db=new Database(pool,client);
  const schema='storage_'+randomUUID().replaceAll('-','');
  await db.query('BEGIN; CREATE SCHEMA '+schema+'; SET LOCAL search_path='+schema);
  for(const name of ['schema','finding-reproduction','usage-ledger','agent-history','planner-history']){
    // No need for the shared pg_trgm extension or its index in an isolated schema.
    const sql=readFileSync(new URL('./sql/'+name+'.sql',import.meta.url),'utf8');
    await db.query(sql.replace(/^CREATE (?:EXTENSION|INDEX IF NOT EXISTS planner_history_literal).*$/gm,''));
  }
  await migrateOperationJournal(db);
  await db.query(`INSERT INTO explorations(id,goal) SELECT i+10,'fixture' FROM generate_series(1,4) i;
    INSERT INTO tasks(id,exploration_id,description,goal) SELECT i,i+10,'fixture','fixture' FROM generate_series(1,4) i;
    UPDATE tasks SET archived_at=now() WHERE id=3;
    UPDATE tasks SET deleted_at=now() WHERE id=4;
    INSERT INTO llm_request_attempts(id,task_id,role,model,status) VALUES (11,1,'planner','fixture','completed'),(12,NULL,'chat','fixture','completed');
    INSERT INTO llm_recordings(audit_id,request_body,response_body,raw_request,raw_response)
      VALUES(11,repeat('a',20000),'answer','req','res'),(12,'unbound','unbound','','');
    INSERT INTO evidence_blobs(hash,size) VALUES ('shared',71),('one',43);
    INSERT INTO traffic_evidence_snapshots(id,source_traffic_id,captured_at,url,method,status,req_head,resp_head,req_hash,resp_hash,req_len,resp_len,task_id)
      VALUES ('a','a',1,'fixture','GET',200,'','','shared','one',71,43,1),
             ('b','b',1,'fixture','GET',200,'','','shared','shared',71,71,1),
             ('c','c',1,'fixture','GET',200,'','','shared','shared',71,71,2);
    INSERT INTO chat_artifacts(id,task_id,name,path,mime,size,sha256) VALUES ('f',1,'f','f','text/plain',71,'shared')`);
  const sizes=await taskStorageReader(db,dir)([1,2,3,4,99]);
  assert.deepEqual(Object.keys(sizes),['1','2']);
  const first=sizes[1]!,second=sizes[2]!;
  const expected=(await db.query(`SELECT pg_column_size(request_body)+pg_column_size(response_body)+pg_column_size(raw_request)+pg_column_size(raw_response) n FROM llm_recordings WHERE audit_id=11`)).rows[0]!;
  assert.equal(first.recording_bytes,expected.n);
  assert.equal(first.evidence_bytes,114);
  assert.equal(first.file_bytes,71);
  assert.ok(first.database_bytes>0);
  assert.equal(first.total_bytes,first.recording_bytes+first.database_bytes+114+71);
  assert.equal(second.recording_bytes,0);
  assert.equal(second.evidence_bytes,71);
  assert.equal(second.file_bytes,0);
  assert.equal(second.partial,false);
  await db.query(`UPDATE llm_recordings SET request_body='',response_body='',raw_request='',raw_response='',body_pack=decode('ababab','hex') WHERE audit_id=11;
    UPDATE evidence_blobs SET gzip_ends=ARRAY[28] WHERE hash='shared'`);
  const packed=await taskStorageReader(db,dir)([1,2]);
  assert.equal(packed[1]?.recording_bytes,(await db.query('SELECT pg_column_size(body_pack) n FROM llm_recordings WHERE audit_id=11')).rows[0]?.n);
  assert.equal(packed[1]?.evidence_bytes,28+43);
  assert.equal(packed[2]?.evidence_bytes,28);
  await db.query('DELETE FROM llm_recordings WHERE audit_id=11');
  assert.equal((await taskStorageReader(db,dir)([1]))[1]?.recording_bytes,0);
});
