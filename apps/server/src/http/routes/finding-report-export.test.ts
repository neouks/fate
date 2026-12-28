import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import {postgresDSN} from '../../config/index.js';
import {Database} from '../../db/index.js';
import {recordExchange} from '../../evidence/store.js';
import {makeFindingsExportHandler} from './findings-extra.js';
import {registerFindingReproductionRoutes} from './finding-reproduction.js';

test('发现详情与单份 ZIP 导出使用同一份完整报告，拒绝过期、不可见和不完整的版本', {
  skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000,
}, async t => {
  const pool=new pg.Pool({connectionString:postgresDSN().dsn}), client=await pool.connect();
  t.after(async()=>{try{await client.query('ROLLBACK');}finally{client.release();await pool.end();}});
  const schema='report_'+randomUUID().replaceAll('-','');
  const db=new Database(pool,client);
  await db.query('BEGIN; CREATE SCHEMA '+schema+'; SET LOCAL search_path='+schema);
  for(const name of ['schema','finding-reproduction']){
    await db.query(readFileSync(new URL('../../db/sql/'+name+'.sql',import.meta.url),'utf8'));
  }
  await db.query(`
    INSERT INTO explorations(id,goal) VALUES(1,'fixture'),(2,'other');
    INSERT INTO tasks(id,exploration_id,description,goal) VALUES(1,1,'a','a'),(2,2,'b','b');
  `);
  const sections={description:'预览内容缺少标题',impact:['阅读受影响'],remediation:['补上标题']};
  const step={id:'a',action:'打开预览',request:'显示文档',response:'正文',expected:'显示标题',proves:'标题缺失',verified:true};
  const repro={entry_point:'文档',prerequisites:[],steps:[step]};
  await db.query(`INSERT INTO findings(id,task_id,name,report_sections,reproduction,report_revision,evidence_version,report_evidence_version)
    VALUES(1,1,'预览问题',$1,$2,3,2,2)`,[sections,repro]);
  const app=Fastify();
  app.decorate('db',db);
  registerFindingReproductionRoutes(app);
  const base='/api/exploration/findings';
  app.get(base+'/export',makeFindingsExportHandler(app));
  t.after(()=>app.close());
  const detail=async()=>{
    const result=await app.inject(base+'/1/reproduction?context_task=1');
    assert.equal(result.statusCode,200,result.body.slice(0,220));
    return result.json();
  };
  const link=base+'/export?scope=selected&format=md-zip&ids=1&report_revision=3';
  const current=await detail();
  assert.equal(current.report_complete,true);
  const zip=await app.inject(link+'&context_task=1');
  assert.equal(zip.statusCode,200,zip.body.slice(0,220));
  assert.match(String(zip.headers['content-disposition']),/finding-1-report-.*\.zip/);
  assert.equal(zip.rawPayload.readUInt32LE(0),0x04034b50);
  const start=30+zip.rawPayload.readUInt16LE(26);
  assert.equal(zip.rawPayload.toString('utf8',30,start),'report.md');
  assert.equal(zip.rawPayload.toString('utf8',start,start+zip.rawPayload.readUInt32LE(18)).trim(),current.markdown.trim());
  const imageID=randomUUID();
  const screenshot=await sharp({create:{width:12,height:8,channels:3,background:'#202B3A'}}).png().toBuffer();
  await db.query("INSERT INTO evidence_blobs(hash,bytes) VALUES('fixture',$1)",[screenshot]);
  await db.query(`INSERT INTO finding_step_images(id,finding_id,step_id,blob_hash,mime,caption)
    VALUES($1,1,'a','fixture','image/png','预览截图')`,[imageID]);
  const withImage=await app.inject(link);
  assert.equal(withImage.statusCode,200);
  assert.ok(withImage.rawPayload.includes(`![预览截图](assets/${imageID}.png)`));
  assert.ok(withImage.rawPayload.includes(screenshot));
  for(const format of ['pdf','docx']){
    const documentLink=link.replace('format=md-zip','format='+format);
    const response=await app.inject(documentLink);
    assert.equal(response.statusCode,200,response.body.slice(0,220));
    assert.match(String(response.headers['content-disposition']),new RegExp('\\.'+format+'"'));
    if(format==='pdf'){
      assert.equal(response.headers['content-type'],'application/pdf');
      assert.match(response.rawPayload.subarray(0,8).toString(),/^%PDF-/);
    }else{
      assert.equal(response.rawPayload.readUInt32LE(0),0x04034b50);
      assert.ok(response.rawPayload.includes('word/document.xml'));
      assert.match(response.rawPayload.toString('latin1'),/word\/media\/[^\x00]+\.png/);
    }
    assert.equal((await app.inject(documentLink+'&context_task=2')).statusCode,404);
    assert.equal((await app.inject(documentLink.replace('revision=3','revision=2'))).statusCode,409);
    assert.equal((await app.inject(documentLink.replace('&report_revision=3',''))).statusCode,400);
  }
  await db.query("UPDATE evidence_blobs SET bytes=NULL WHERE hash='fixture'");
  assert.equal((await app.inject(link)).statusCode,409);
  await db.query('DELETE FROM finding_step_images WHERE id=$1',[imageID]);
  const trafficId=await recordExchange(db,{
    taskID:1,url:'https://fixture.test/preview',method:'GET',status:200,
    reqHead:'GET /preview HTTP/1.1\r\nHost: fixture.test',
    respHead:'HTTP/1.1 200 OK\r\nContent-Type: application/json',
    request:Buffer.alloc(0),response:Buffer.from(JSON.stringify({title:'示例页面',body:'正文\n'.repeat(4200)})),
    source:'proxy',requestState:'complete',responseState:'complete',
  });
  const httpRepro={...repro,steps:[{...step,traffic_id:trafficId,response_excerpts:['"title":"示例页面"']}]};
  await db.query('UPDATE findings SET reproduction=$2 WHERE id=$1',[1,httpRepro]);
  const httpDetail=await detail();
  assert.equal(httpDetail.report_complete,true);
  assert.match(httpDetail.markdown,/```http\nGET \/preview HTTP\/1\.1/);
  assert.match(httpDetail.markdown,/省略无关正文/);
  assert.deepEqual(httpDetail.images.map((image:{id:string;generated:boolean})=>[image.id,image.generated]),[['packet-1-1',true]]);
  const autoImageLink=base+'/1/images/packet-1-1';
  const autoImage=await app.inject(autoImageLink);
  assert.equal(autoImage.statusCode,200,autoImage.body.slice(0,200));
  assert.equal(autoImage.headers['content-type'],'image/png');
  assert.equal((await sharp(autoImage.rawPayload).metadata()).width,2712);
  assert.equal((await app.inject(autoImageLink+'?context_task=2')).statusCode,403);
  await db.query('UPDATE findings SET reproduction=$2 WHERE id=$1',[1,{...repro,steps:[{...step,traffic_id:trafficId}]}]);
  // Changing the report excerpt changes the text, while the image uses the original snapshot.
  assert.deepEqual((await app.inject(autoImageLink)).rawPayload,autoImage.rawPayload);
  const autoZip=await app.inject(link);
  assert.equal(autoZip.statusCode,200);
  assert.ok(autoZip.rawPayload.includes('assets/packet-1-1.png'));
  assert.ok(autoZip.rawPayload.includes(autoImage.rawPayload));
  for(const format of ['pdf','docx']){
    const response=await app.inject(link.replace('format=md-zip','format='+format));
    assert.equal(response.statusCode,200,response.body.slice(0,200));
    if(format==='pdf')assert.ok(response.rawPayload.includes('/Subtype /Image'));
    else assert.match(response.rawPayload.toString('latin1'),/word\/media\/[^\x00]+\.png/);
  }
  assert.equal((await app.inject(link+'&context_task=2')).statusCode,404);
  assert.equal((await app.inject(link.replace('revision=3','revision=2'))).statusCode,409);
  assert.equal((await app.inject(link.replace('ids=1','ids=1,2'))).statusCode,400);
  await db.query('UPDATE findings SET evidence_version=3 WHERE id=1');
  assert.equal((await detail()).report_complete,false);
  assert.equal((await app.inject(link)).statusCode,409);
  await db.query('UPDATE findings SET report_evidence_version=3,reproduction=NULL WHERE id=1');
  assert.equal((await detail()).report_complete,false);
  assert.equal((await app.inject(link)).statusCode,409);
  assert.equal((await app.inject(base+'/export?scope=selected&ids=1&format=md-single')).statusCode,200);
});
