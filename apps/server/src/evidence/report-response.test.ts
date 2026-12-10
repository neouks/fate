import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import Fastify from 'fastify';
import {postgresDSN} from '../config/index.js';
import {Database} from '../db/index.js';
import {responseBodyExcerpt} from './report-response.js';
import {normalizeReproduction,expandTrafficPackets,prepareReproduction,projectReportReproduction,assembleReport,reportEvidenceIssues,type Reproduction} from './reproduction.js';
import {registerEvidenceRoutes} from '../http/routes/evidence.js';
import {downloadEvidencePacket,evidenceSnapshot} from './store.js';

test('report excerpts preserve source order, merge overlaps and mark omissions',()=>{
 assert.deepEqual(responseBodyExcerpt('short'),{body:'short',excerpted:false});
 assert.deepEqual(responseBodyExcerpt('abcdef',['abcd','cdef']),{body:'abcdef',excerpted:false});
 const selection=responseBodyExcerpt('before secret=123 middle role=admin after',['role=admin','secret=123']);
 assert.equal(selection.body,'[…省略无关正文…]\nsecret=123\n[…省略无关正文…]\nrole=admin\n[…省略无关正文…]');
 assert.equal(selection.excerpted,true);
 assert.throws(()=>responseBodyExcerpt('真实结果',['虚构结果']));
 const fallback=responseBodyExcerpt('😀'.repeat(2000));assert.equal(fallback.excerpted,true);assert.equal(Array.from(fallback.body.split('\n')[0]!).length,1200);
 assert.throws(()=>normalizeReproduction({steps:[{action:'test',response_excerpts:['no source']}]}),/traffic_id/);
 assert.throws(()=>normalizeReproduction({steps:[{action:'test',traffic_id:'a',response_excerpts:['x'.repeat(6001)]}]}),/6000/);
});

test('report response projection and full packet downloads',{skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:60000},async t=>{
 const schema='report_excerpt_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
 const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema}`}));
 const app=Fastify();app.decorate('db',db);registerEvidenceRoutes(app);
 t.after(async()=>{await app.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
 await db.query(`CREATE TABLE tasks(id BIGINT,exploration_id BIGINT,deleted_at TIMESTAMPTZ);
 CREATE TABLE traffic_exchanges(id TEXT,task_id BIGINT);
 CREATE TABLE findings(id BIGINT,task_id BIGINT);
 CREATE TABLE finding_traffic_bindings(snapshot_id TEXT,finding_id BIGINT);
 CREATE TABLE evidence_blobs(hash TEXT PRIMARY KEY,bytes BYTEA,file_path TEXT,size BIGINT);
 CREATE TABLE traffic_evidence_snapshots(id TEXT PRIMARY KEY,task_id BIGINT,intent_id BIGINT,url TEXT,method TEXT,status INT,req_head TEXT,resp_head TEXT,req_hash TEXT,resp_hash TEXT,req_len BIGINT,resp_len BIGINT,capture_source TEXT,request_state TEXT,response_state TEXT);
 CREATE FUNCTION exploration_node_readable(bigint,bigint) RETURNS BOOLEAN LANGUAGE sql AS 'SELECT true';
 CREATE FUNCTION finding_readable(bigint) RETURNS BOOLEAN LANGUAGE sql AS 'SELECT true';
 INSERT INTO tasks VALUES(1,11,NULL),(2,22,NULL);`);
 const req=Buffer.from('a=1'),body=Buffer.from('unrelated '.repeat(30000)+'key_evidence=admin\n'+'tail '.repeat(1000));
 const create=async(id:string,bytes:Buffer,state='complete',head?:string)=>{
  await db.query('INSERT INTO evidence_blobs(hash,bytes) VALUES($1,$2),($3,$4)',[id+'q',req,id+'s',bytes]);
  await db.query(`INSERT INTO traffic_evidence_snapshots VALUES($1,1,NULL,'http://example.test/login','POST',200,$2,$3,$4,$5,$6,$7,'http_request','complete',$8)`,[id,'POST /login HTTP/1.1\r\nHost: example.test\r\nContent-Length: 3',head??`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${bytes.length}`,id+'q',id+'s',req.length,bytes.length,state]);
  await db.query('INSERT INTO traffic_exchanges VALUES($1,1)',[id]);
 };
 await create('text',body);await create('binary',Buffer.from([0,255,12,42]));await create('partial',Buffer.from('partial'),'truncated');await create('chunked',Buffer.from('hello'),'complete','HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked');
 const repro=(id:string,excerpts?:string[]):Reproduction=>({entry_point:'http://example.test/login',prerequisites:[],provenance:'',steps:[{id:'step',action:'读取已有响应',request:'',response:'',expected:'',proves:'关键字段显示管理员身份',traffic_id:id,...(excerpts?{response_excerpts:excerpts}:{})}]});
 await t.test('model-selected evidence beyond preview is validated and assembled without full body',async()=>{
  const result=await prepareReproduction(db,repro('text',['key_evidence=admin']),{taskID:1,evidence:''},true);
  const step=result!.steps[0]!;assert.match(step.response,/key_evidence=admin/);assert.ok(step.response.length<400);assert.equal(step.response_excerpted,true);assert.equal(step.packet_state,'complete');assert.equal(step.truncated,false);assert.match(step.request,/\r\n\r\na=1$/);assert.equal(step.request_excerpted,false);
  assert.deepEqual(reportEvidenceIssues(result),[]);
  const markdown=assembleReport({reproduction:result,evidence_version:1,report_evidence_version:1});assert.match(markdown,/正文节选/);assert.doesNotMatch(markdown,/unrelated/);
  const again=await projectReportReproduction(db,result,1);assert.equal(again!.steps[0]!.response,step.response);
  await assert.rejects(prepareReproduction(db,repro('text',['invented result']),{taskID:1,evidence:''},true),/不匹配/);
 });
 await t.test('fallback is bounded, binary remains downloadable, partial capture stays incomplete',async()=>{
  const preview=await expandTrafficPackets(db,repro('text'),1);assert.ok(preview!.steps[0]!.response.length<1600);assert.equal(preview!.steps[0]!.response_excerpted,true);
  const binary=await expandTrafficPackets(db,repro('binary'),1);assert.match(binary!.steps[0]!.response,/非文本正文/);assert.deepEqual(reportEvidenceIssues(binary),[]);
  const partial=await expandTrafficPackets(db,repro('partial'),1);assert.equal(partial!.steps[0]!.packet_state,'truncated');assert.equal(reportEvidenceIssues(partial).length,1);
 });
 const url=(id:string,side='response',task='1')=>`/api/traffic/exchange/${id}/body?side=${side}&format=packet&download=1&task=${task}`;
 await t.test('downloads retain every byte, enforce ownership and retain bound evidence after inbox deletion',async()=>{
  for(const id of ['text','binary','chunked']){
   const r=await app.inject(url(id));assert.equal(r.statusCode,200,r.body);assert.equal(r.headers['content-type'],'application/octet-stream');assert.match(String(r.headers['content-disposition']),/\.http/);
   assert.deepEqual(r.rawPayload,await downloadEvidencePacket(db,await evidenceSnapshot(db,id,1),'response'));
  }
  const full=await app.inject(url('text'));assert.ok(full.rawPayload.includes(body));
  const request=await app.inject(url('text','request'));assert.ok(request.rawPayload.subarray(-3).equals(req));
  assert.equal((await app.inject(url('text','response','2'))).statusCode,404);
  assert.equal((await app.inject(url('partial'))).statusCode,409);
  await db.query("UPDATE evidence_blobs SET bytes='corrupted'::bytea WHERE hash='binarys'");assert.equal((await app.inject(url('binary'))).statusCode,409);
  await db.query("INSERT INTO findings VALUES(1,1);INSERT INTO finding_traffic_bindings VALUES('text',1);DELETE FROM traffic_exchanges WHERE id='text'");
  assert.equal((await app.inject(url('text'))).statusCode,200);
  await db.query('UPDATE tasks SET deleted_at=now() WHERE id=1');assert.equal((await app.inject(url('text'))).statusCode,403);
 });
});
