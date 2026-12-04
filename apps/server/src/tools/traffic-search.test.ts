import assert from 'node:assert/strict';
import test from 'node:test';
import type {Database} from '../db/index.js';
import {runContext} from './context.js';
import {trafficSearchTool} from './traffic-search.js';

test('traffic_search checks finding ownership before searching and returns its version',async()=>{
  let searches=0;
  const db={query:async(sql:string,values:unknown[])=>{
    if(sql.startsWith('SELECT task_id,evidence_version FROM findings')){
      assert.deepEqual(values,[29,14]);
      return {rows:[{task_id:14,evidence_version:3}]};
    }
    searches++;
    assert.equal(values[0],14);
    return {rows:[]};
  }} as unknown as Database;
  const tool=trafficSearchTool(runContext(db,14,20,'reporter'));
  const result=await tool.execute('search-1',{finding_id:29,query:'/login'});
  assert.equal(result.isError,undefined);
  assert.equal(searches,1);
  assert.deepEqual(JSON.parse(result.content[0]!.text),{
    items:[],has_more:false,next_cursor:null,finding_id:29,evidence_version:3,body_tool:'context_get',
  });
});

test('traffic_search rejects an unrelated finding before querying packets',async()=>{
  let searches=0;
  const db={query:async(sql:string,values:unknown[])=>{
    assert.ok(sql.startsWith('SELECT task_id,evidence_version FROM findings'));
    assert.deepEqual(values,[30,14]);
    searches++;
    return {rows:[]};
  }} as unknown as Database;
  const result=await trafficSearchTool(runContext(db,14,20,'reporter')).execute('search-2',{finding_id:30});
  assert.equal(result.isError,true);
  assert.equal(searches,1);
  assert.match(result.content[0]!.text,/漏洞不存在或不属于当前任务/);
});
