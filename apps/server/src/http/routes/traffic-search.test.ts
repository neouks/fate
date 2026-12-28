import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import {postgresDSN} from '../../config/index.js';
import {Database} from '../../db/index.js';
import {BLOB_BLOCK} from '../../evidence/blob-storage.js';
import {configureEvidenceStore} from '../../evidence/blobs.js';
import {recordExchange} from '../../evidence/store.js';
import {registerEvidenceRoutes} from './evidence.js';

test('traffic body search filters authorized exchanges before pagination and reports matching sides', {
  skip: process.env.FATE_TEST_POSTGRES !== '1', timeout: 30000,
}, async t => {
  const pool = new pg.Pool({connectionString: postgresDSN().dsn});
  const client = await pool.connect();
  const dir = mkdtempSync(path.join(tmpdir(), 'traffic-search-'));
  t.after(async () => {
    try { await client.query('ROLLBACK'); }
    finally { client.release(); await pool.end(); rmSync(dir, {recursive:true, force:true}); }
  });
  const db = new Database(pool, client);
  const schema = 'traffic_' + randomUUID().replaceAll('-', '');
  await db.query('BEGIN; CREATE SCHEMA '+schema+'; SET LOCAL search_path='+schema);
  await db.query(readFileSync(new URL('../../db/sql/schema.sql', import.meta.url), 'utf8'));
  await db.query(`INSERT INTO explorations(id,goal) VALUES(1,'a'),(2,'b');
    INSERT INTO tasks(id,exploration_id,description,goal) VALUES(1,1,'a','a'),(2,2,'b','b');
    INSERT INTO exploration_nodes(id,exploration_id,kind,state) VALUES(777,2,'intent','open')`);
  const keyword = '中文.A%_';
  async function add(urlPath:string, request:string, response:string, taskID=1, intentID?:number) {
    return recordExchange(db, {
      taskID, intentID, url:'https://fixture.test/'+urlPath, method:'POST', status:201,
      reqHead:'POST / HTTP/1.1\r\nHost: fixture.test', respHead:'HTTP/1.1 201 Created\r\nX-Label: '+keyword,
      request:Buffer.from(request), response:Buffer.from(response),
      source:'proxy', requestState:'complete', responseState:'complete',
    });
  }
  const responseID = await add('item-b', '', keyword);
  configureEvidenceStore(db, dir);
  const requestID = await add('item-a', 'x'.repeat(BLOB_BLOCK-1)+keyword, 'other');
  const bothID = await add('shared', keyword, keyword);
  await add('header-only', '', '中文XA12');
  await add('other-task', keyword, keyword, 2);
  const hidden = await add('hidden', keyword, keyword, 1, 777);
  // Missing bodies on an unreadable exchange must never be opened.
  await db.query("UPDATE traffic_evidence_snapshots SET req_hash='missing',resp_hash='missing' WHERE id=$1", [hidden]);
  const app = Fastify();
  app.decorate('db', db);
  registerEvidenceRoutes(app);
  t.after(() => app.close());
  async function search(filters:Record<string,string>) {
    const response = await app.inject({method:'GET',url:'/api/traffic',query:{task:'1',body:keyword.toLowerCase(),...filters}});
    assert.equal(response.statusCode,200,response.body.slice(0,200));
    const {total, exchanges} = response.json();
    return {total, hits:Object.fromEntries(exchanges.map((row:{id:string;body_matches?:string[]})=>[row.id,row.body_matches]))};
  }
  assert.deepEqual(await search({body_scope:'both'}), {total:3,hits:{
    [requestID]:['request'], [responseID]:['response'], [bothID]:['request','response'],
  }});
  assert.deepEqual(await search({body_scope:'request'}), {total:2,hits:{[requestID]:['request'],[bothID]:['request']}});
  assert.deepEqual(await search({}), {total:2,hits:{[responseID]:['response'],[bothID]:['response']}});
  assert.deepEqual(await search({body_scope:'response',path_exact:'/item-a'}), {total:0,hits:{}});
  const filter = {body_scope:'both', q:'item-', host:'fixture.test', method:'POST', status_class:'2', size:'1'};
  const first = await search(filter), second = await search({...filter,page:'1'});
  assert.equal(first.total,2);
  assert.equal(second.total,2);
  assert.deepEqual({...first.hits,...second.hits}, {[requestID]:['request'], [responseID]:['response']});
  assert.equal((await search({body:''})).total,4);
  assert.equal((await app.inject('/api/traffic?task=1&body=x&body_scope=unknown')).statusCode,400);
});
