import assert from 'node:assert/strict';
import test from 'node:test';
import {boundarySnapshot,compactBoundarySnapshots,HOST_BOUNDARY_SNAPSHOT} from './boundary-snapshot.js';
import type {ContextEvent,CustomMessageEntryDraft} from '@earendil-works/pi-coding-agent';

type Messages=ContextEvent['messages'];
const message=(draft:CustomMessageEntryDraft):Messages[number]=>({role:'custom',customType:draft.customType,content:draft.content,details:draft.details,display:false,timestamp:0});
const payload=(draft:CustomMessageEntryDraft)=>JSON.parse(String(draft.content).split('\n').slice(1).join('\n'));
const initial=()=>({priority_hints:'',current:{goal:'fixture',items:Array.from({length:30},(_,id)=>({id,summary:'unchanged factual reference '.repeat(10),state:'open'}))},evidence_index:{},context_needs:''});

test('state changes append a small delta without rewriting committed messages',()=>{
 const state=initial();const base=boundarySnapshot([],JSON.stringify(state))!;
 const messages=[message(base)];const original=JSON.stringify(messages);
 const next=structuredClone(state);next.current.items[3]!.state='done';next.priority_hints='先检查新消息';
 const delta=boundarySnapshot(messages,JSON.stringify(next))!;
 assert.deepEqual(payload(delta).patch,[
  {op:'replace',path:'/current/items/3/state',value:'done'},
  {op:'replace',path:'/priority_hints',value:'先检查新消息'},
 ]);
 assert.equal(payload(delta).base,payload(base).version);
 assert.ok(String(delta.content).length<String(base.content).length/4);
 assert.equal(JSON.stringify(messages),original);
 assert.equal(boundarySnapshot([...messages,message(delta)],JSON.stringify(next)),undefined);
 const reordered={context_needs:next.context_needs,evidence_index:next.evidence_index,current:next.current,priority_hints:next.priority_hints};
 assert.equal(boundarySnapshot([...messages,message(delta)],JSON.stringify(reordered)),undefined);
});

test('array removals, append and escaped object keys use valid ordered JSON patches',()=>{
 const state={padding:'static'.repeat(1000),values:[1,2,3,4],fields:{'a/b':1,'~key':2}};
 const base=boundarySnapshot([],JSON.stringify(state))!;
 const next={...state,values:[1,9],fields:{'a/b':3}};
 const delta=boundarySnapshot([message(base)],JSON.stringify(next))!;
 assert.deepEqual(payload(delta).patch,[
  {op:'remove',path:'/fields/~0key'},{op:'replace',path:'/fields/a~1b',value:3},
  {op:'replace',path:'/values/1',value:9},{op:'remove',path:'/values/3'},{op:'remove',path:'/values/2'},
 ]);
 const added=boundarySnapshot([message(base),message(delta)],JSON.stringify({...next,values:[1,9,5]}))!;
 assert.deepEqual(payload(added).patch,[{op:'add',path:'/values/-',value:5}]);
});

test('revocation is explicit and large replacement starts a new complete baseline',()=>{
 const state=initial();state.priority_hints='old hint';
 const base=boundarySnapshot([],JSON.stringify(state))!;
 const next={...state,priority_hints:''};
 const delta=boundarySnapshot([message(base)],JSON.stringify(next))!;
 assert.deepEqual(payload(delta).patch,[{op:'replace',path:'/priority_hints',value:''}]);
 const empty=boundarySnapshot([message(base),message(delta)],'{}')!;
 assert.equal(payload(empty).kind,'snapshot');assert.deepEqual(payload(empty).state,{});
});

test('compaction receives complete latest state and continuation rebases a retained orphan delta',()=>{
 const state=initial();const base=boundarySnapshot([],JSON.stringify(state))!;
 state.current.items[0]!.state='done';
 const delta=boundarySnapshot([message(base)],JSON.stringify(state))!;
 const messages=[message(base),{role:'user',content:'question',timestamp:0} as Messages[number],message(delta)];
 const original=JSON.stringify(messages);
 const summary=compactBoundarySnapshots(messages);
 assert.equal(summary.filter(m=>m.role==='custom'&&m.customType===HOST_BOUNDARY_SNAPSHOT).length,1);
 assert.deepEqual(JSON.parse(String(summary.at(-1)!.content).split('\n').slice(1).join('\n')).state,state);
 assert.equal(JSON.stringify(messages),original);
 assert.equal(payload(boundarySnapshot([message(delta)],JSON.stringify(state))!).kind,'snapshot');
 assert.equal(payload(boundarySnapshot([],JSON.stringify(state))!).kind,'snapshot');
});

test('legacy text snapshots remain valid and upgrade to a structured baseline once',()=>{
 const old=boundarySnapshot([],'old text')!;
 assert.equal(boundarySnapshot([message(old)],'old text'),undefined);
 assert.equal(payload(boundarySnapshot([message(old)],JSON.stringify(initial()))!).kind,'snapshot');
});
