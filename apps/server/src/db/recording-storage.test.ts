import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdtemp,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import {registerAttachmentRoutes} from '../http/routes/attachments.js';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {BLOB_BLOCK} from '../evidence/blob-storage.js';
import {blobContains,configureEvidenceStore,putBlob,readBlob,readBlobRange} from '../evidence/blobs.js';
import {captureBody,MAX_CAPTURE_BYTES} from '../evidence/packets.js';
import {registerLLMManagementRoutes} from '../http/routes/llm-management.js';
import {LLMRecording} from '../pi/llm-recording.js';
import {compactRecordings} from './compact-recordings.js';
import {Database} from './index.js';
import {LLM_RECORD_BODY_LIMIT,packRecording,unpackRecording,withRecordingSlot} from './recording-storage.js';

test('recording codec preserves exact UTF-8 and rejects corruption',async()=>{
 const empty={raw_request:'',raw_response:'',request_body:'',response_body:''};
 assert.equal(await packRecording(empty),null);
 const bodies={...empty,request_body:'x'.repeat(LLM_RECORD_BODY_LIMIT),raw_request:'🟢\n中文'.repeat(50000),response_body:'\n\r\"\\'};
 const packed=await packRecording(bodies);
 assert.ok(packed&&packed.length<4096);
 assert.deepEqual(await unpackRecording(packed),bodies);
 packed[0]=packed[0]!^1;
 await assert.rejects(unpackRecording(packed),/校验/);
 await assert.rejects(unpackRecording(packed.subarray(0,50)));
});

test('expensive recording work has two slots and releases them after failure',async()=>{
 let active=0,peak=0;
 await Promise.allSettled(Array.from({length:16},(_,i)=>withRecordingSlot(async()=>{
   active++;peak=Math.max(peak,active);
   await new Promise(resolve=>setImmediate(resolve));active--;
   if(i%2)throw new Error('fixture');
 })));
 assert.equal(active,0);assert.equal(peak,2);
});

test('bounded capture keeps a stable prefix without concatenating it for each read',()=>{
 const sample=captureBody(),chunk=Buffer.alloc(1024,5);
 for(let i=0;i<MAX_CAPTURE_BYTES/chunk.length;i++)sample.append(chunk);
 assert.equal(sample.state(true),'complete');
 const prefix=sample.bytes();chunk.fill(7);sample.append(chunk);
 assert.equal(sample.state(true),'truncated');
 assert.equal(prefix.buffer,sample.bytes().buffer);
 assert.equal(prefix.length,MAX_CAPTURE_BYTES);
 assert.equal(prefix.at(-1),5);
});

test('packed storage coexists with legacy data',{skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000},async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'packed-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const pool=new pg.Pool({connectionString:postgresDSN().dsn}),client=await pool.connect();
 t.after(async()=>{try{await client.query('ROLLBACK');}finally{client.release();await pool.end();}});
 const db=new Database(pool,client);
 const schema='pack_'+randomUUID().replaceAll('-','');
 await db.query('BEGIN; CREATE SCHEMA '+schema+'; SET LOCAL search_path='+schema);
 for(const name of ['schema','usage-ledger'])await db.query(readFileSync(new URL('./sql/'+name+'.sql',import.meta.url),'utf8'));
 await db.query(`INSERT INTO explorations(id,goal) VALUES(10,'fixture');
 INSERT INTO tasks(id,exploration_id,description,goal) VALUES(1,10,'fixture','fixture');
 INSERT INTO llm_request_attempts(id,task_id,role,model,status) SELECT i,1,'planner','fixture','completed' FROM generate_series(1,3) i;
 INSERT INTO llm_recordings(audit_id,request_body,response_body,raw_request,raw_response)
   VALUES(1,repeat('example',12000),'legacy','plain','body'),(2,'small','legacy','plain','body')`);
 const app=Fastify();app.decorate('db',db);app.decorate('dataDir',dir);
 app.register(multipart);registerAttachmentRoutes(app);registerLLMManagementRoutes(app);
 configureEvidenceStore(db,dir);
 t.after(()=>app.close());
 const url='/api/llm/records/';
 await t.test('explicit maintenance verifies bytes, skips tiny rows and is idempotent',async()=>{
   const before=(await app.inject(url+'1')).json();
   assert.equal(before.response_body,'legacy');
   const options={taskID:1,after:0,limit:10,apply:false};
   const preview=await compactRecordings(db,options);
   assert.equal(preview.updated,0);assert.equal(preview.eligible,1);
   assert.equal((await compactRecordings(db,{...options,apply:true})).updated,1);
   assert.deepEqual((await app.inject(url+'1')).json(),before);
   assert.equal((await compactRecordings(db,{...options,apply:true})).updated,0);
   assert.equal((await app.inject(url+'2')).json().request_body,'small');
 });
 await t.test('live recording is redacted before compression, list stays metadata-only and deletion retains usage',async()=>{
   const secret='private-fixture-marker';
   const capture=new LLMRecording({messages:[],systemPrompt:'复测'.repeat(4000)+secret},[secret]);
   const wrapped=capture.wrap(async()=>new Response('answer-'+secret));
   await (await wrapped('https://example.invalid',{method:'POST',body:secret+'🟢'.repeat(LLM_RECORD_BODY_LIMIT/4)})).text();
   await capture.save(db,3,{stopReason:'stop',usage:{},content:[],model:'fixture'} as never);
   const row=(await db.query('SELECT * FROM llm_recordings WHERE audit_id=3')).rows[0]!;
   assert.ok(Buffer.isBuffer(row.body_pack));assert.equal(row.raw_request,'');
   const item=(await app.inject(url+'3')).json();
   assert.equal(item.raw_response,'answer-[redacted]');
   assert.ok(item.raw_request.startsWith('[redacted]🟢'));
   assert.ok(!item.raw_request.endsWith('�'));
   assert.ok(!JSON.stringify(item).includes(secret));
   assert.deepEqual(item.truncated,['raw_request']);
   const list=(await app.inject('/api/llm/records?recorded=true')).json();
   assert.equal(list.total,3);assert.ok(list.records.every((r:object)=>!('body_pack' in r)&&!('request_body' in r)));
   assert.equal((await app.inject({url:url+'3',method:'DELETE'})).json().deleted,1);
   assert.equal((await db.query('SELECT 1 FROM llm_usage_ledger WHERE audit_id=3')).rowCount,1);
 });
 await t.test('compressed files support exact cross-block ranges, search, deduplication and corruption detection',async()=>{

   const bytes=Buffer.alloc(2*BLOB_BLOCK+23,65);
   bytes.write('你好 world',BLOB_BLOCK-2);
   const id=await putBlob(db,bytes);
   const row=(await db.query('SELECT file_path,gzip_ends,size FROM evidence_blobs WHERE hash=$1',[id])).rows[0]!;
   const file=path.join(dir,'evidence',String(row.file_path)),before=await stat(file,{bigint:true});
   assert.equal(Number(row.size),bytes.length);
   assert.equal(Number(before.size),(row.gzip_ends as number[]).at(-1));
   assert.ok(Number(before.size)<bytes.length/4);
   assert.equal(await putBlob(db,bytes),id);
   assert.equal((await stat(file,{bigint:true})).ino,before.ino);
   assert.deepEqual(await readBlob(db,id),bytes);
   assert.equal((await readBlobRange(db,id,2,0)).bytes.length,0);
   assert.ok(await blobContains(db,id,'你好 World'));
   for(const offset of [0,BLOB_BLOCK-2,BLOB_BLOCK,2*BLOB_BLOCK-2,bytes.length,bytes.length+1]){
     const part=await readBlobRange(db,id,offset,20);
     assert.deepEqual(part.bytes,bytes.subarray(offset,offset+20));assert.equal(part.total,bytes.length);
   }
   await writeFile(file,'invalid');
   await assert.rejects(readBlobRange(db,id,0,1));
   await putBlob(db,bytes);
   assert.deepEqual(await readBlob(db,id),bytes);
   const raw=randomBytes(BLOB_BLOCK);
   const rawID=await putBlob(db,raw);
   await db.query('UPDATE evidence_blobs SET size=NULL WHERE hash=$1',[rawID]);
   assert.deepEqual(await readBlob(db,rawID),raw);
   assert.deepEqual((await readBlobRange(db,rawID,10,20)).bytes,raw.subarray(10,30));
 });
 await t.test('streaming upload preserves order, shares content and cleans partial batches',async()=>{
   const upload=(bodies:string[])=>app.inject({method:'POST',url:'/api/chat/upload?scope=staging',
     headers:{'content-type':'multipart/form-data; boundary=fixture'},
     payload:bodies.map((body,i)=>`--fixture\r\nContent-Disposition: form-data; name="file"; filename="${i}.txt"\r\nContent-Type: text/plain\r\n\r\n${body}\r\n`).join('')+'--fixture--\r\n'});
   const messages=['中文'.repeat(4000),'small','中文'.repeat(4000)];
   const response=await upload(messages);
   assert.equal(response.statusCode,200);
   const attachments=response.json().attachments;
   assert.equal(attachments.length,3);
   for(const [i,text] of messages.entries()){
      assert.equal(attachments[i].name,i+'.txt');
      assert.equal(attachments[i].size,Buffer.byteLength(text));
      assert.equal(readFileSync(path.join(dir,attachments[i].path),'utf8'),text);
   }
   const stored=await db.query('SELECT DISTINCT sha256 FROM chat_artifacts');
   assert.equal(stored.rowCount,2);
   for(const row of stored.rows)assert.ok(messages.includes((await readBlob(db,String(row.sha256))).toString()));
   const rejected=await upload(['first','x'.repeat(10*1024*1024+1)]);
   assert.equal(rejected.statusCode,413);
   assert.equal((await readdir(path.join(dir,'artifacts'))).length,3);
   assert.equal((await db.query('SELECT id FROM chat_artifacts')).rowCount,3);
 });
});
