import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import type {ContextEvent} from '@earendil-works/pi-coding-agent';
import {boundarySnapshot,PLANNER_BOUNDARY_CHECKPOINT_POLICY} from './boundary-snapshot.js';

type Messages=ContextEvent['messages'];
const state=(count:number)=>JSON.stringify({count,items:Array.from({length:250},(_,id)=>({id,label:'档案条目'+id}))});
function append(messages:Messages,count:number){
 const draft=boundarySnapshot(messages,state(count))!;
 assert.ok(draft);
 const saved=JSON.parse(JSON.stringify({...draft,role:'custom',timestamp:0}));
 messages.push(saved);
 return saved;
}
test('boundaries survive persistence without repeating the protocol or sending compressed metadata',()=>{
 const messages:Messages=[];
 const full=append(messages,0);
 assert.equal(full.details.kind,'snapshot');
 assert.ok(full.details.packedState);
 assert.ok(!full.content.includes(full.details.packedState));
 assert.equal(boundarySnapshot(messages,state(0)),undefined);
 for(let i=1;i<=8;i++){
  const delta=append(messages,i);
  assert.equal(delta.details.kind,'delta');
  assert.ok(Buffer.byteLength(delta.content)<300);
  assert.deepEqual(JSON.parse(delta.content.split('\n').at(-1)).updates,[{path:'/count',current:i}]);
  assert.equal(boundarySnapshot(messages,state(i)),undefined);
 }
 assert.equal(append(messages,9).details.kind,'snapshot');
});
test('missing bases, broken links and damaged state force a fresh snapshot even at unchanged state',()=>{
 const messages:Messages=[];
 const full=append(messages,0),first=append(messages,1),second=append(messages,2);
 for(const broken of [[first,second],[full,second],[full,{...first,content:first.content.slice(0,30)},second],[full,first,{...second,details:{...second.details,packedState:'broken'}}]]){
  assert.equal(append(broken,2).details.kind,'snapshot');
 }
 const saved=JSON.stringify({count:0,items:JSON.parse(state(0)).items});
 const legacy={...full,details:{format:'entity-updates-v2',kind:'snapshot',state:saved,version:createHash('sha256').update(saved).digest('hex').slice(0,16)}};
 assert.equal(boundarySnapshot([legacy],state(0)),undefined);
 assert.equal(append([legacy],1).details.kind,'delta');
});

test('Planner retains exact state through 32 append-only updates with fewer full snapshots',()=>{
 const normal:Messages=[],planner:Messages=[];
 let expected=JSON.parse(state(0));
 let reconstructed=expected;
 for(let i=0;i<=33;i++){
  expected={...expected,count:i};
  const content=JSON.stringify(expected);
  const previous=JSON.stringify(planner);
  for(const [messages,policy] of [[normal,undefined],[planner,PLANNER_BOUNDARY_CHECKPOINT_POLICY]] as const){
   const draft=boundarySnapshot(messages,content,policy)!;
   assert.ok(draft);
   messages.push(JSON.parse(JSON.stringify({...draft,role:'custom',timestamp:0})));
  }
  assert.equal(JSON.stringify(planner.slice(0,-1)),previous);
  const last=planner.at(-1)!;
  assert.equal(last.role,'custom');
  const body=JSON.parse(String(last.content).split('\n').at(-1)!);
  if(body.kind==='snapshot')reconstructed=body.state;
  else for(const update of body.updates){
   assert.equal(update.path,'/count');
   reconstructed.count=update.current;
  }
  assert.deepEqual(reconstructed,expected);
  assert.equal(boundarySnapshot(planner,content,PLANNER_BOUNDARY_CHECKPOINT_POLICY),undefined);
 }
 const bytes=(messages:Messages)=>messages.reduce((sum,m)=>sum+Buffer.byteLength(String(m.content)),0);
 assert.ok(bytes(planner)<bytes(normal)*0.65);
 assert.equal((planner.at(-1) as {details:{kind:string}}).details.kind,'snapshot');
 // Once native compaction drops the base, refresh from the current state.
 const retained=planner.slice(16,25);
 const refreshed=boundarySnapshot(retained,JSON.stringify(expected),PLANNER_BOUNDARY_CHECKPOINT_POLICY)!;
 assert.equal((refreshed.details as {kind:string}).kind,'snapshot');
 assert.deepEqual(JSON.parse(String(refreshed.content).split('\n').at(-1)!).state,expected);
});
