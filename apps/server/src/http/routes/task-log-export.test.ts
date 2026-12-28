import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, link, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import { list } from 'tar';
import { postgresDSN } from '../../config/index.js';
import { Database } from '../../db/index.js';
import { packRecording } from '../../db/recording-storage.js';
import { migrateOperationJournal } from '../../db/operation-journal.js';
import { recordExchange } from '../../evidence/store.js';
import { registerTaskFileRoutes, taskFileAccess } from './task-files.js';
import { setTimeout as wait } from 'node:timers/promises';
import { buffer } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { truncate, readdir } from 'node:fs/promises';
import { saveToolOutput } from '../../evidence/tool-outputs.js';
import { writeVolumes } from './task-log-volumes.js';
import { taskLogStream } from './task-log-export.js';

async function unpack(bytes: Buffer) {
  const files = new Map<string, Buffer>();
  await new Promise<void>((resolve, reject) => {
    const parser = list({ strict: true, onReadEntry(file) {
      assert.equal(file.type, 'File');
      assert.ok(!files.has(file.path));
      const chunks: Buffer[] = [];
      file.on('data', chunk => chunks.push(chunk));
      file.on('end', () => files.set(file.path, Buffer.concat(chunks)));
    } });
    parser.on('error', reject).on('end', resolve);
    parser.end(bytes);
  });
  const json = (name: string) => JSON.parse(files.get(name)!.toString());
  return { files, json, manifest: json('manifest.json') };
}

const url = '/api/tasks/1/logs/export';
test('cancelling a large download closes the input before reading the whole file', { timeout: 5000 }, async () => {
  let reads = 0;
  let closed!: () => void;
  const finished = new Promise<void>(resolve => { closed = resolve; });
  const stream = taskLogStream({
    db: {} as Database, taskID: 1, explorationID: '1', include: new Set(['temporary']),
    async *temporary() {
      try {
        yield {
          path: 'tmp/large.bin', size: 256 * 1024 * 1024, mtime: new Date(),
          async *open() {
            while (reads < 4096) { reads++; yield randomBytes(65536); }
          },
        };
      } finally { closed(); }
    },
  });
  stream.once('data', () => stream.destroy());
  await finished;
  assert.ok(reads < 4096);
});

test('temporary export streams nested files and rejects internal, foreign or linked paths', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'export-files-'));
  const app = Fastify();
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  app.decorate('dataDir', dir);
  app.decorate('db', { async query(sql: string) {
    if (sql.includes('SELECT exploration_id FROM tasks')) return { rows: [{ exploration_id: '4' }] };
    if (sql.includes('FROM exploration_nodes')) return { rows: [{ id: '7' }] };
    throw Error('unexpected query: ' + sql);
  } } as unknown as Database);
  registerTaskFileRoutes(app);
  const root = path.join(dir, 'tasks/1/workspaces');
  const file = 'workers/7/tmp/' + '中文'.repeat(25) + '/结果.bin';
  const data = randomBytes(2 * 1024 * 1024 + 1);
  for (const name of [file, 'main/.tmp/empty', 'workers/8/tmp/other', 'main/tmp/.env', 'planner/outputs/private', 'goals/setup/temp/a.txt']) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), name === file ? data : '');
  }
  await symlink(path.join(root, 'workers/8/tmp'), path.join(root, 'main/tmp/link'), 'dir');
  await link(path.join(root, 'planner/outputs/private'), path.join(root, 'main/tmp/hard'));
  for (const payload of [{include:''}, {include:'llm,x'}, {compression:20}, {full:'true'}]) {
    assert.equal((await app.inject({method:'POST',url,payload})).statusCode, 400);
  }
  const access = taskFileAccess(app);
  const output = taskLogStream({db: app.db, taskID:1, explorationID:'4', include:new Set(['temporary']),
    temporary: estimate => access.temporaryFiles(1, '4', estimate)});
  const {files,manifest}=await unpack(await buffer(output));
  assert.deepEqual([...files.keys()].sort(), ['manifest.json', 'temporary/workspaces/goals/setup/temp/a.txt',
    'temporary/workspaces/main/.tmp/empty', 'temporary/workspaces/' + file]);
  assert.deepEqual(files.get('temporary/workspaces/' + file), data);
  assert.deepEqual(manifest.temporary, { files: 3, bytes: data.length, skipped: 0 });
  assert.equal(manifest.http, undefined);
  assert.equal(manifest.llm, undefined);
  const single = await app.inject({ url: '/api/tasks/1/files/content', query: { ref: 'work:workspaces/' + file, download: '1' } });
  assert.deepEqual(single.rawPayload, data);
});

test('task log archive preserves visible messages, packed and legacy recordings and paired HTTP bytes', {
  skip: process.env.FATE_TEST_POSTGRES !== '1', timeout: 90000,
}, async t => {
  const schema = 'export_' + randomUUID().replaceAll('-', '');
  const pool = new pg.Pool({ connectionString: postgresDSN().dsn, options: '-c search_path=' + schema });
  const db = new Database(pool);
  const app = Fastify();
  const dir = await mkdtemp(path.join(tmpdir(), 'export-task-'));
  t.after(async () => {
    await app.close();
    try { await pool.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE'); }
    finally { await pool.end(); await rm(dir, { recursive: true, force: true }); }
  });
  app.decorate('dataDir', dir);
  app.decorate('db', db);
  registerTaskFileRoutes(app);
  await db.query('CREATE SCHEMA ' + schema);
  for (const name of ['schema', 'usage-ledger', 'tool-call-rollups']) {
    await db.query(await readFile(new URL('../../db/sql/' + name + '.sql', import.meta.url), 'utf8'));
  }
  await migrateOperationJournal(db);
  await db.query(`
    INSERT INTO explorations(id,goal) VALUES(1,'a'),(2,'b');
    INSERT INTO tasks(id,exploration_id,description,goal) VALUES(1,1,'a','a'),(2,2,'b','b');
    INSERT INTO exploration_nodes(id,exploration_id,kind,state) VALUES(777,2,'intent','open'),(778,1,'intent','open');
    INSERT INTO worker_operations(task_id,intent_id,execution_id,tool_call_id,tool_name,fingerprint,status,result)
      VALUES(1,778,gen_random_uuid(),'abc','sample','fixture','returned','{"details":{"count":120}}'),
            (1,777,gen_random_uuid(),'abc','sample','other','returned','{"details":"foreign"}');
    INSERT INTO activity(exploration_id,worker,kind,detail) SELECT 1,'main','user','hello'||i FROM generate_series(1,33) i;
    INSERT INTO activity(exploration_id,worker,kind,detail) VALUES(1,'main','text','回复'),(2,'main','user','foreign');
    INSERT INTO llm_request_attempts(id,task_id,role,model,status)
      SELECT i,CASE WHEN i=5 THEN 2 ELSE 1 END,'main','test','completed' FROM generate_series(1,6) i;
    UPDATE llm_usage_ledger SET intent_id=777 WHERE audit_id=6;
    INSERT INTO llm_recordings(audit_id,request_body,response_body) VALUES(1,'legacy','ok'),(5,'foreign','foreign');
    INSERT INTO llm_recordings(audit_id,request_body,response_body,body_pack) VALUES(4,'','',decode('aaaa','hex'));
  `);
  const bodies = { request_body: '请求'.repeat(2000), response_body: '回复', raw_request: 'body', raw_response: 'result' };
  await db.query("INSERT INTO llm_recordings(audit_id,request_body,response_body,body_pack,truncated) VALUES(2,'','',$1,'{raw_request}')", [await packRecording(bodies)]);
  const data = Buffer.from([0xff, 0x00, 0xaa]);
  const add = (taskID: number, intentID?: number) => recordExchange(db, {
    taskID, intentID, url: 'https://fixture.test/', method: 'POST', status: 200,
    reqHead: 'POST / HTTP/1.1\r\nHost: fixture.test\r\nCookie: hidden\r\nAuthorization: hidden',
    respHead: 'HTTP/1.1 200 OK\r\nSet-Cookie: hidden',
    request: Buffer.from('abc'), response: data, requestState: 'complete', responseState: 'truncated', source: 'proxy',
  });
  const good = await add(1), missing = await add(1);
  await add(1, 777);
  await add(2);
  await db.query("UPDATE traffic_evidence_snapshots SET resp_hash='missing' WHERE id=$1", [missing]);

  const raw = JSON.stringify({ text: '示例📚'.repeat(180000) });
  const args = JSON.stringify({ title: '书'.repeat(140000) });
  const ref = await saveToolOutput(db, {taskID:1}, 'sample', 'abc', raw);
  const foreign = await saveToolOutput(db, {taskID:2}, 'sample', 'abc', 'foreign');
  await db.query(`INSERT INTO activity(exploration_id,worker,kind,tool,tool_use_id,detail,is_error,metadata) VALUES
    (1,'main','tool_use','sample','abc',$1,false,'{"turn_id":"a"}'),
    (1,'main','tool_result','sample','abc',$2,false,'{"turn_id":"a","duration_ms":17}'),
    (1,'main','tool_use','sample','abc','{}',false,'{"turn_id":"b"}'),
    (1,'main','tool_result','sample','abc','failed',true,'{"turn_id":"b"}'),
    (1,'main','tool_result','sample','missing',$3,false,'{"turn_id":"c"}')`,
    [args, JSON.stringify(ref),JSON.stringify({...foreign,content:'no longer available'})]);

  const start = (payload:Record<string,unknown>) => app.inject({method:'POST', url, payload});
  const status = async () => (await app.inject(url+'/status')).json().job;
  const finish = async () => {
    for (;;) {
      const job = await status();
      assert.ok(job);
      assert.notEqual(job.stage,'failed',job.error);
      if (job.stage==='ready'||job.stage==='confirm') return job;
      await wait(80);
    }
  };
  const remove = async (key:string) => {
    const response = await app.inject({method:'DELETE',url:url+'/'+key});
    assert.equal(response.statusCode,200,response.body);
  };
  async function download() {
    const job = await finish();
    assert.equal(job.stage,'ready');
    const response=await app.inject(url+'/'+job.id+'/1');
    assert.equal(response.statusCode,200,response.body.slice(0,100));
    assert.equal(response.headers['cache-control'],'private, no-store');
    assert.equal(response.headers['content-disposition'],'attachment; filename="task-1-logs.tar.gz"');
    assert.equal(response.rawPayload.length,job.bytes);
    return unpack(response.rawPayload);
  }
  const startFull=await start({full:true});
  assert.equal(startFull.statusCode,200,startFull.body);
  assert.equal((await start({})).statusCode,409);
  assert.equal((await app.inject({method:'POST',url:url.replace('/1/','/2/'),payload:{}})).statusCode,409);
  const { files, json, manifest } = await download();
  assert.deepEqual((await status()).warnings, manifest.warnings);
  assert.ok(manifest.warnings.some((s:string) => s.includes('工具原文')));
  assert.deepEqual(manifest.llm, { messages: 34, attempts: 4, unrecorded: 1, truncated: 1, unreadable: 1,
    tool_uses:2, tool_results:3, originals:1, missing_details:0, missing_outputs:1,
    receipts:1, missing_arguments:1, missing_results:0 });
  assert.equal(manifest.http.exchanges,2);
  assert.equal(manifest.http.missing_packets,1);
  assert.equal(manifest.temporary.files, 0);
  assert.equal(json('llm/calls/1.json').request_body, 'legacy');
  assert.equal(json('llm/calls/2.json').request_body, bodies.request_body);
  assert.equal(json('llm/calls/2.json').response_body, bodies.response_body);
  assert.equal(json('llm/calls/3.json').recorded, false);
  assert.ok(json('llm/calls/4.json').export_error);
  assert.ok(!Buffer.concat([...files.values()]).toString().match(/foreign|hidden|body_pack/));
  const info = [...files.keys()].filter(name => name.startsWith('http/exchanges/')).map(json);
  assert.equal(info.find(item => item.id === missing).response.missing,true);
  const pair = info.find(item => item.id===good);
  assert.ok(pair.request.head.endsWith('Authorization: [redacted]'));
  assert.deepEqual(files.get(pair.response.body), data);
  assert.equal((await app.inject(url.replace('/1/','/2/')+'/'+startFull.json().id+'/1')).statusCode,404);
  await db.query('UPDATE tasks SET archived_at=now() WHERE id=1');
  assert.equal((await app.inject(url+'/'+startFull.json().id+'/1')).statusCode,404);
  await db.query('UPDATE tasks SET archived_at=NULL WHERE id=1');
  await remove(startFull.json().id);
  const compact=await start({include:'llm'});
  const small=await download();
  assert.equal(small.json('llm/calls/2.json').request_body, undefined);
  assert.equal(small.manifest.llm.unreadable,0);
  assert.ok([...small.files.keys()].every(name => name==='manifest.json'||name.startsWith('llm/')));
  const events=[...small.files].filter(([name])=>name.endsWith('.jsonl')).flatMap(([,bytes])=>bytes.toString().trim().split('\n').map(line=>JSON.parse(line)));
  assert.equal(small.files.get(events.find(e=>e.kind==='tool_use').content_path)?.toString(),args);
  const output=small.json('llm/outputs/index-1.json')[0];
  assert.equal(output.id,events.find(e=>e.kind==='tool_result').output_ref);
  assert.equal(small.files.get(output.path)?.toString(),raw);
  assert.deepEqual(small.json('llm/receipts/1.json'),{details:{count:120}});
  assert.equal(events.find(e=>e.turn_id==='b'&&e.kind==='tool_result').is_error,true);
  assert.equal(events.find(e=>e.turn_id==='c').missing_output,true);
  await remove(compact.json().id);
  for (let n = 0; n < 32; n++) await add(1);
  await db.query('UPDATE traffic_evidence_snapshots SET captured_at=100 WHERE task_id=1');
  const http=await start({include:'http'});
  const paged=await download();
  const ids = [...paged.files.keys()].filter(name => name.startsWith('http/exchanges/')).map(name => paged.json(name).id);
  assert.equal(new Set(ids).size, 34);
  assert.equal(ids.length, 34);
  assert.equal(paged.manifest.http.unique_bodies,2);
  assert.equal(paged.manifest.http.reused_bytes, 33*3+32*3);
  await remove(http.json().id);
  await db.query("UPDATE evidence_blobs SET bytes=decode('010203','hex') WHERE bytes=decode('ff00aa','hex')");
  const broken=await start({include:'http'});
  await assert.rejects(finish(),/校验失败/);
  assert.deepEqual(await readdir(path.join(dir,'.log-exports')),[]);
  assert.equal((await app.inject(url+'/'+broken.json().id+'/1')).statusCode,404);
  await remove(broken.json().id);
  const tmp = path.join(dir,'tasks/1/workspaces/main/tmp');
  await mkdir(tmp,{recursive:true});
  await writeFile(path.join(tmp,'large'),'');
  await truncate(path.join(tmp,'large'),1024**3+1);
  const large = await start({include:'temporary'});
  assert.equal((await finish()).stage,'confirm');
  assert.equal((await start({confirm:'wrong'})).statusCode,409);
  await truncate(path.join(tmp,'large'),12);
  assert.equal((await start({confirm:large.json().id})).statusCode,200);
  assert.equal((await download()).manifest.temporary.bytes,12);
  await remove(large.json().id);
  const cancel=await start({include:'temporary'});
  await remove(cancel.json().id);
  assert.equal(await status(),null);
  assert.deepEqual(await readdir(path.join(dir,'.log-exports')),[]);
  assert.equal((await app.inject('/api/tasks/99/logs/export/status')).statusCode, 404);
  await db.query('UPDATE tasks SET archived_at=now() WHERE id=1');
  assert.equal((await start({})).statusCode,404);
});

test('compressed volume boundaries preserve every byte and enforce quota',async t=>{
  const dir = await mkdtemp(path.join(tmpdir(), 'volumes-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const data = randomBytes(262144);
  const stream=taskLogStream({db:{} as Database,taskID:1,explorationID:'1',include:new Set(['temporary']),
    async *temporary() { yield {path:'test',mtime:new Date(),size:data.length,async *open(){yield data;}}; }});
  const parts=await writeVolumes(dir,stream,1024*1024,()=>{},65536);
  assert.equal(parts.length,5);
  assert.ok(parts.every(n=>n<=65536));
  const joined=Buffer.concat(await Promise.all(parts.map((_,i)=>readFile(path.join(dir,String(i+1))))));
  assert.ok(gunzipSync(joined).includes(data));
  await assert.rejects(writeVolumes(dir,(async function*(){yield data;})(),1,()=>{}),/8 GiB/);
});
