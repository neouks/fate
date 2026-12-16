import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import type {ContextEvent} from '@earendil-works/pi-coding-agent';
import {boundarySnapshot} from './boundary-snapshot.js';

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
