import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {postgresDSN} from '../config/index.js';
import {Database} from '../db/index.js';
import {putBlob} from '../evidence/blobs.js';
import {saveToolOutput} from '../evidence/tool-outputs.js';
import {recordExchange} from '../evidence/store.js';
import {packetHead} from '../evidence/packets.js';
import {runContext} from './context.js';
import {contextGetTool} from './context-read.js';

test('context evidence pages preserve native coordinates and authorization', {skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000},async t=>{
  const schema='context_test_'+randomUUID().replaceAll('-',''),dsn=postgresDSN().dsn;
  const admin=new pg.Client({connectionString:dsn});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
  const db=new Database(new pg.Pool({connectionString:dsn,options:'-c search_path='+schema}));
  t.after(async()=>{await db.close();try{await admin.query('DROP SCHEMA '+schema+' CASCADE');}finally{await admin.end();}});
  await db.query(`
    CREATE TABLE tasks(id bigint PRIMARY KEY,exploration_id bigint,deleted_at timestamptz);
    INSERT INTO tasks VALUES(1,11,NULL),(2,22,NULL);
    CREATE FUNCTION exploration_node_readable(bigint,bigint) RETURNS boolean LANGUAGE SQL AS $$ SELECT $1=11 AND $2=100 $$;
    CREATE FUNCTION finding_readable(bigint) RETURNS boolean LANGUAGE SQL AS $$ SELECT false $$;
    CREATE TABLE tools(key text,enabled boolean,agents text[],registration_id text);
    CREATE TABLE evidence_blobs(hash text PRIMARY KEY,bytes bytea,file_path text,size bigint);
    CREATE TABLE findings(id bigint,task_id bigint);
    CREATE TABLE finding_traffic_bindings(snapshot_id text,finding_id bigint);
    CREATE TABLE traffic_evidence_snapshots(id text PRIMARY KEY,source_traffic_id text,captured_at bigint,url text,method text,status int,
      content_type text,req_head text,resp_head text,req_hash text,resp_hash text,req_len bigint,resp_len bigint,task_id bigint,intent_id bigint,
      capture_source text,request_state text,response_state text);
    CREATE TABLE traffic_exchanges(id text,task_id bigint,intent_id bigint,host text,truncated boolean);
    CREATE TABLE chat_artifacts(path text,sha256 text,task_id bigint,conversation_id bigint);
    CREATE TABLE tool_output_artifacts(id text,task_id bigint,conversation_id bigint,node_id bigint,tool text,tool_call_id text,body text,authorization_hash text);
  `);
  const ctx=runContext(db,1,11,'worker',{intentID:100});
  const read=async(args:Record<string,unknown>,context=ctx)=>{
    const tool=contextGetTool(context);
    const prepared=tool.prepareArguments!(args);
    const validated=validateToolArguments(tool,{type:'toolCall',name:tool.name,id:'read',arguments:prepared as never});
    const result=await tool.execute('read',validated,undefined,undefined,{} as never);
    return {error:result.isError,data:JSON.parse((result.content[0] as {text:string}).text)};
  };
  const bodies=[Buffer.from(('ASCII 中文 🟢 "\\\n').repeat(80)),Buffer.from(Array.from({length:512},(_,i)=>i%256))];
  const ids=[];
  for(const response of bodies)ids.push(await recordExchange(db,{taskID:1,intentID:100,url:'https://example.invalid/fixture',method:'POST',status:200,
    reqHead:'POST /fixture HTTP/1.1\r\nHost: example.invalid',respHead:'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream',
    request:Buffer.from('request 中文 🟢'),response,source:'http_request',requestState:'complete',responseState:'complete'}));

  await t.test('replay both workers traffic argument shapes through native preparation and validation',async()=>{
    for(const items of [
      [{ref:`traffic:${ids[0]}:response`,max_chars:2000},{ref:`traffic:${ids[1]}:request`,max_chars:2000}],
      [{ref:`traffic:${ids[0]}:request:packet`,max_chars:2000},{ref:`traffic:${ids[0]}:response:packet`,max_chars:4000}],
    ]){
      const result=await read({items});assert.equal(result.error,undefined,JSON.stringify(result.data));
      assert.equal(result.data.items.length,2);
      for(const page of result.data.items)assert.equal(page.offset_unit,'byte');
    }
  });
  await t.test('text and binary pages reassemble exact body and packet bytes at every supported page size',async()=>{
    for(const [index,body] of bodies.entries())for(const packet of [false,true])for(const limit of [1,7,2000,24000]){
      const ref=`traffic:${ids[index]}:response${packet?':packet':''}`;
      let item:Record<string,unknown>|undefined={ref,max_chars:limit};const chunks:Buffer[]=[];
      // The tiny-page cases need a bounded sample, while the larger cases cross full pages.
      if(limit===1&&index===0)continue;
      let previous=0,pages=0;
      while(item){
        const result=await read({items:[item]});assert.equal(result.error,undefined,JSON.stringify(result.data));
        const page=result.data.items[0];assert.equal(page.offset,previous);
        assert.ok(Array.from(page.content).length<=Math.max(4,limit));
        chunks.push(Buffer.from(page.content,page.binary?'base64':'utf8'));
        previous+=chunks.at(-1)!.length;
        item=page.next_item;
        if(item){assert.equal(item.offset,previous);assert.equal(item.max_chars,limit);}
        assert.ok(++pages<20000);
      }
      const head=Buffer.from(packetHead('HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream'),'latin1');
      assert.deepEqual(Buffer.concat(chunks),packet?Buffer.concat([head,body]):body);
    }
  });
  await t.test('attachments and output preserve UTF-16 cursors, emoji, and requested limits',async()=>{
    const body='中文🟢"\\\n'.repeat(100),hash=await putBlob(db,Buffer.from(body));
    await db.query('INSERT INTO chat_artifacts VALUES($1,$2,1,NULL)',['fixture.txt',hash]);
    const outputCtx=runContext(db,0,0,'chat',{conversationID:1});
    const output=await saveToolOutput(db,outputCtx,'fixture','output',body);
    for(const [ref,context] of [['attachment:fixture.txt',ctx],[output.ref,outputCtx]] as const){
      let item:Record<string,unknown>|undefined={ref,max_chars:7},actual='';
      while(item){
        const result=await read({items:[item]},context);assert.equal(result.error,undefined,JSON.stringify(result.data));
        const page=result.data.items[0];assert.equal(page.offset_unit,'utf16');assert.equal(page.offset,actual.length);
        assert.doesNotMatch(page.content,/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);actual+=page.content;item=page.next_item;
      }
      assert.equal(actual,body);
    }
    assert.equal((await read({items:[{ref:output.ref,max_chars:2000}]},runContext(db,0,0,'chat',{conversationID:2}))).error,true);
  });
  await t.test('mixed success, total budgets, revoked sources and disabled tools remain enforced',async()=>{
    const ref=`traffic:${ids[0]}:response`;
    const mixed=await read({items:[{ref,max_chars:2000},{ref:'traffic:missing:response',max_chars:2000}]});
    assert.equal(mixed.error,true);assert.equal(mixed.data.succeeded,1);assert.equal(mixed.data.failed,1);
    const batch=await read({max_chars:256,items:Array.from({length:5},()=>({ref,max_chars:24000}))});
    assert.equal(batch.error,undefined);assert.ok(batch.data.items.reduce((n:number,p:{content:string})=>n+Array.from(p.content).length,0)<=256);
    assert.equal((await read({items:[{ref,max_chars:2000}]},runContext(db,2,22,'worker'))).error,true);
    await db.query('UPDATE tasks SET deleted_at=now() WHERE id=1');
    assert.equal((await read({items:[{ref,max_chars:2000}]})).error,true);
    await db.query('UPDATE tasks SET deleted_at=NULL WHERE id=1');
    await db.query("INSERT INTO tools(key,enabled,agents) VALUES('context_get',false,ARRAY['worker'])");
    assert.equal((await read({items:[{ref,max_chars:2000}]})).error,true);
  });
});
