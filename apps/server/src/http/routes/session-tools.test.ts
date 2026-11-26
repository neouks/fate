import assert from 'node:assert/strict';
import test from 'node:test';
import {sessionTools} from './session-tools.js';

function fixture(row?:Record<string,unknown>){
 const calls:{sql:string;params:unknown[]}[]=[];
 const db:any={query:async(sql:string,params:unknown[])=>{calls.push({sql,params});return {rows:row?[row]:[]};}};
 return {db,calls};
}
test('tool snapshots isolate concurrent workers, main segments, planner and conversations',async()=>{
 for(const [scope,params,filter] of [
  [{taskID:10,role:'worker',intentID:20},[10,'worker','20'],"effective->'usage_scope'->>'intentID'=$3"],
  [{taskID:10,role:'mainagent',mainSeg:0},[10,'mainagent','0'],"effective->'usage_scope'->>'mainSegment'=$3"],
  [{taskID:10,role:'planner'},[10,'planner'],'role=$2'],
  [{conversationID:30,taskID:10,role:'auto'},[30,'auto'],'conversation_id=$1'],
 ] as const){
  const {db,calls}=fixture();await sessionTools(db,scope);
  assert.deepEqual(calls[0]?.params,params);assert.ok(calls[0]?.sql.includes(filter));
  if(!('conversationID' in scope))assert.ok(calls[0]?.sql.includes('conversation_id IS NULL'));
  assert.ok(calls[0]?.sql.includes("COALESCE(effective->>'run_kind','agent')<>'compaction'"));
 }
});
test('actual declarations include discovered and MCP tools without counting dormant permissions',async()=>{
 const {db}=fixture({id:'live',running:true,effective:{active_tools:['read','web_search','mcp__docs__find','read'],tools:['bash','read','mcp__*'],tool_loading:{deferred:['web_search','fetch_content']}}});
 const snapshot=await sessionTools(db,{taskID:10,role:'worker',intentID:20});
 assert.equal(snapshot.status,'running');assert.equal(snapshot.recorded,true);
 assert.deepEqual(snapshot.active,['mcp__docs__find','read','web_search']);assert.deepEqual(snapshot.deferred,['fetch_content']);
});
test('missing, initializing and explicitly empty snapshots stay distinct',async()=>{
 const empty=await sessionTools(fixture().db,{taskID:10,role:'planner'});
 assert.equal(empty.status,'not_started');assert.equal(empty.recorded,false);
 const initializing=await sessionTools(fixture({running:true,effective:{tools:['bash']}}).db,{taskID:10,role:'planner'});
 assert.equal(initializing.recorded,false);assert.deepEqual(initializing.active,[]);
 const none=await sessionTools(fixture({running:false,effective:{active_tools:[]}}).db,{taskID:10,role:'planner'});
 assert.equal(none.status,'last_run');assert.equal(none.recorded,true);assert.deepEqual(none.active,[]);
});
