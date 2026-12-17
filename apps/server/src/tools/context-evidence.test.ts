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
import {searchPlannerHistory} from './planner-history.js';
import {contextGetTool} from './context-read.js';
import {projectRecallHistory} from '../pi/recall-history.js';
import {plannerReadCoverage} from '../agent/planner-grounding.js';

test('context evidence pages preserve native coordinates and authorization', {skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000},async t=>{
  const schema='context_test_'+randomUUID().replaceAll('-',''),dsn=postgresDSN().dsn;
  const admin=new pg.Client({connectionString:dsn});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
  const db=new Database(new pg.Pool({connectionString:dsn,options:'-c search_path='+schema}));
  t.after(async()=>{await db.close();try{await admin.query('DROP SCHEMA '+schema+' CASCADE');}finally{await admin.end();}});
  await db.query(`
    CREATE TABLE tasks(id bigint PRIMARY KEY,exploration_id bigint,deleted_at timestamptz);
    INSERT INTO tasks VALUES(1,11,NULL),(2,22,NULL);
    CREATE FUNCTION exploration_node_readable(bigint,bigint) RETURNS boolean LANGUAGE SQL AS $$ SELECT $1=11 AND $2=100 $$;
    CREATE FUNCTION goal_display_state(bigint) RETURNS text LANGUAGE SQL AS $$ SELECT 'open'::text $$;
    CREATE TABLE task_relations(task_id bigint,source_task_id bigint);
    CREATE TABLE exploration_nodes(id bigint PRIMARY KEY,exploration_id bigint,kind text,state text,owner text,payload jsonb,
      priority integer,origin text,blocked_reason text,created_at timestamptz DEFAULT now(),content_version integer,report_revision integer);
    INSERT INTO exploration_nodes(id,exploration_id,kind,state,payload,content_version)
      VALUES(100,11,'intent','running',jsonb_build_object('summary',repeat('example',400)),3);
    CREATE TABLE exploration_anchors(node_id bigint,asset_id bigint);
    CREATE TABLE worker_observations(exploration_id bigint,intent_id bigint,node_id bigint,published_at timestamptz);
    CREATE TABLE assets(id bigint,type text,url text,method text,domain text,ip text,port integer);
    INSERT INTO assets(id,type,domain) VALUES(7,'root_domain','example.invalid');
    CREATE TABLE task_asset_links(task_id bigint,asset_id bigint);
    INSERT INTO task_asset_links VALUES(1,7);
    CREATE TABLE exploration_context_assets(node_id bigint,asset_id bigint);
    INSERT INTO exploration_context_assets VALUES(100,7);
    CREATE FUNCTION finding_readable(bigint) RETURNS boolean LANGUAGE SQL AS $$ SELECT false $$;
    CREATE TABLE tools(key text,enabled boolean,agents text[],registration_id text);
    CREATE TABLE evidence_blobs(hash text PRIMARY KEY,bytes bytea,file_path text,size bigint,gzip_ends integer[]);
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
  const ids:string[]=[];
  for(const response of bodies)ids.push(await recordExchange(db,{taskID:1,intentID:100,url:'https://example.invalid/fixture',method:'POST',status:200,
    reqHead:'POST /fixture HTTP/1.1\r\nHost: example.invalid',respHead:'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream',
    request:Buffer.from('request 中文 🟢'),response,source:'http_request',requestState:'complete',responseState:'complete'}));

  await t.test('4305 first batch returns the current first page separately and keeps the successful binary read',async()=>{
    const ref='node:100',traffic='traffic:'+ids[1];
    const first=await read({items:[{ref,view:'detail',version:0,offset:0},{ref:traffic+':response',view:'detail'}],max_chars:6000});
    assert.equal(first.error,undefined,JSON.stringify(first.data));
    const [change,body]=first.data.items;
    assert.equal(change.status,'version_changed');
    assert.equal(change.requested_version,0);
    assert.equal(change.current_version,3);
    assert.equal(change.read_receipt,undefined);
    const page=change.current_page;
    assert.equal(page.read_receipt.coordinate.version,3);
    assert.equal(page.read_receipt.start,0);
    assert.equal(page.next_item.version,3);
    assert.equal(body.binary,true);
    assert.deepEqual(Buffer.from(body.content,'base64'),bodies[1]);
    const next=await read({items:[page.next_item]});
    assert.equal(next.error,undefined);
    assert.equal(next.data.items[0].read_receipt.start,page.read_receipt.end);
    const message={role:'toolResult',toolName:'context_get',isError:false,content:[{type:'text',text:JSON.stringify(first.data)}]};
    const coverage=(...results:unknown[])=>plannerReadCoverage(results.map((data,id)=>({
      id:String(id),type:'message',message:{...message,content:[{type:'text',text:JSON.stringify(data)}]},
    })) as never);
    assert.deepEqual(coverage({items:[{...change,current_version:0}]}),[]);
    const merged=coverage(first.data,next.data);
    assert.equal(merged.length,1);
    assert.equal(merged[0]!.version,3);
    assert.equal(merged[0]!.fully_delivered,true);
    assert.deepEqual(merged[0]!.delivered,[[0,page.total_chars]]);
    const projected=projectRecallHistory([message,{role:'assistant'},{role:'assistant'}] as never);
    const history=JSON.parse((projected[0] as typeof message).content[0]!.text).items[0];
    assert.equal(history.current_page.content,undefined);
    assert.deepEqual(history.current_page.next_item,page.next_item);
    const big={...message,content:[{type:'text',text:JSON.stringify({items:[change],content:'x'.repeat(25000)})}]};
    const indexed=projectRecallHistory([big] as never);
    const saved=JSON.parse((indexed[0] as typeof message).content[0]!.text).items[0];
    assert.equal(saved.status,'version_changed');
    assert.equal(saved.current_page.content,undefined);
    assert.deepEqual(saved.current_page.next_item,page.next_item);
  });
  await t.test('4305 second batch resolves a bare traffic ref to an authorized index, never guesses a side',async()=>{
    const ref='traffic:'+ids[1];
    const second=await read({items:[{ref:'node:100',view:'detail',version:3,offset:0},{ref,view:'detail'}],max_chars:8000});
    assert.equal(second.error,undefined,JSON.stringify(second.data));
    const [page,index]=second.data.items;
    assert.equal(page.version,3);
    assert.equal(index.status,'traffic_index');
    assert.equal(index.content,undefined);
    assert.equal(index.read_receipt,undefined);
    assert.deepEqual(index.read_options.map((x:{ref:string})=>x.ref),[ref+':request:packet',ref+':response:packet']);
    const packets=await read({items:index.read_options});
    assert.equal(packets.error,undefined);
    for(const p of packets.data.items)assert.equal(p.offset_unit,'byte');
    const scoped=await read({asset_id:7,items:[{ref,max_chars:10}]});
    for(const option of scoped.data.items[0].read_options){
      assert.equal(option.asset_id,7);assert.equal(option.max_chars,10);
    }
    for(const bad of [{ref,offset:1},{ref,asset_id:8},{ref:ref+':unknown'},{ref:'traffic:missing'}])
      assert.equal((await read({items:[bad]})).error,true);
    assert.equal((await read({items:[{ref}]},runContext(db,2,22,'worker'))).error,true);
  });
  await t.test('a version is never silently replaced on a continuation, field selection, or future pin',async()=>{
    const ref='node:100';
    for(const args of [{offset:1},{field:'/payload/summary'},{cursor:'old'},{view:'summary'},{version:4}]){
      const result=await read({asset_id:7,items:[{ref,version:0,max_chars:12,...args}]});
      assert.equal(result.error,true);
      const failure=result.data.items[0];
      assert.equal(failure.error_code,'READ_VERSION_CHANGED');
      assert.equal(failure.current_page,undefined);
      assert.deepEqual(failure.read_options,[{ref,view:'view' in args?args.view:'detail',version:3,field:'',offset:0,asset_id:7,max_chars:12}]);
    }
    await db.query('UPDATE exploration_nodes SET content_version=0 WHERE id=100');
    const exact=await read({items:[{ref,version:0,max_chars:10}]});
    assert.equal(exact.data.items[0].next_item.version,0);
    await db.query('UPDATE exploration_nodes SET content_version=3 WHERE id=100');
    const changed=await read({items:[exact.data.items[0].next_item]});
    assert.equal(changed.data.items[0].error_code,'READ_VERSION_CHANGED');
    assert.equal((await read({items:[{ref,version:0,asset_id:8}]})).error,true);
  });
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


test('planner page cursors bind session and preserve the original window when new entries arrive',async()=>{
  const db={tasks:()=>({getTask:async()=>({exploration_id:11})})} as unknown as Database;
  const entries=['one','two','three'].map(id=>({id,type:'message',message:{role:'user',content:id}}));
  let key='first';
  const ctx=runContext(db,1,11,'planner',{plannerSession:{identity:()=>key,entries:()=>entries as never}});
  const page=await searchPlannerHistory(ctx,{limit:1});
  assert.match(page.next_cursor!,/^w2\./);
  entries.push({id:'four',type:'message',message:{role:'user',content:'four'}});
  const next=await searchPlannerHistory(ctx,{limit:1,cursor:page.next_cursor!});
  assert.equal(next.items[0]!.ref,'session:two');
  key='other';
  await assert.rejects(searchPlannerHistory(ctx,{limit:1,cursor:page.next_cursor!}),/游标/);
});
