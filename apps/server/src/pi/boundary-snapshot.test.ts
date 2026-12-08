import assert from 'node:assert/strict';
import test from 'node:test';
import {boundarySnapshot,compactBoundarySnapshots,HOST_BOUNDARY_SNAPSHOT,BOUNDARY_CHECKPOINT_POLICY} from './boundary-snapshot.js';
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
 assert.deepEqual(payload(delta).updates,[
  {path:'/current/items',key:'id',upsert:[next.current.items[3]],remove:[]},
  {path:'/priority_hints',current:'先检查新消息'},
 ]);
 assert.equal(payload(delta).base,payload(base).version);
 assert.ok(String(delta.content).length<String(base.content).length/4);
 assert.equal(JSON.stringify(messages),original);
 assert.equal(boundarySnapshot([...messages,message(delta)],JSON.stringify(next)),undefined);
 const reordered={context_needs:next.context_needs,evidence_index:next.evidence_index,current:next.current,priority_hints:next.priority_hints};
 assert.equal(boundarySnapshot([...messages,message(delta)],JSON.stringify(reordered)),undefined);
});

test('non-entity arrays and small objects are complete replacements',()=>{
 const state={padding:'static'.repeat(1000),values:[1,2,3,4],fields:{'a/b':1,'~key':2}};
 const base=boundarySnapshot([],JSON.stringify(state))!;
 const next={...state,values:[1,9],fields:{'a/b':3}};
 const delta=boundarySnapshot([message(base)],JSON.stringify(next))!;
 assert.deepEqual(payload(delta).updates,[{path:'/fields',current:{'a/b':3}},{path:'/values',current:[1,9]}]);
 const added=boundarySnapshot([message(base),message(delta)],JSON.stringify({...next,values:[1,9,5]}))!;
 assert.deepEqual(payload(added).updates,[{path:'/values',current:[1,9,5]}]);
});

test('revocation is explicit and large replacement starts a new complete baseline',()=>{
 const state=initial();state.priority_hints='old hint';
 const base=boundarySnapshot([],JSON.stringify(state))!;
 const next={...state,priority_hints:''};
 const delta=boundarySnapshot([message(base)],JSON.stringify(next))!;
 assert.deepEqual(payload(delta).updates,[{path:'/priority_hints',current:''}]);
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


test('stable IDs survive reordering/removal and duplicate identities fall back to complete values',()=>{
 const state=initial(),base=boundarySnapshot([],JSON.stringify(state))!;
 const next=structuredClone(state);next.current.items.reverse();next.current.items.pop();next.current.items[0]!.state='done';
 const delta=payload(boundarySnapshot([message(base)],JSON.stringify(next))!);
 assert.deepEqual(delta.updates,[{path:'/current/items',key:'id',upsert:[next.current.items[0]],remove:[0],order:next.current.items.map(n=>n.id)}]);
 next.current.items[1]!.id=next.current.items[0]!.id;
 assert.deepEqual(payload(boundarySnapshot([message(base)],JSON.stringify(next))!).updates,[{path:'/current/items',current:next.current.items}]);
});

test('periodic checkpoints bound dependency chains and preserve committed prefixes and corrections',()=>{
 const state=initial(),messages:Messages=[message(boundarySnapshot([],JSON.stringify(state))!)];
 messages.push({role:'user',content:'保留用户纠偏',timestamp:0});
 for(let i=0;i<=BOUNDARY_CHECKPOINT_POLICY.maxUpdates;i++){
  const prefix=JSON.stringify(messages);state.current.items[i]!.state='done';
  const draft=boundarySnapshot(messages,JSON.stringify(state))!;
  assert.equal(payload(draft).kind,i===BOUNDARY_CHECKPOINT_POLICY.maxUpdates?'snapshot':'delta');
  assert.equal(JSON.stringify(messages),prefix);messages.push(message(draft));
 }
 const compacted=compactBoundarySnapshots(messages);
 assert.ok(compacted.some(m=>m.role==='user'&&m.content==='保留用户纠偏'));
 assert.equal(compacted.length,2);
 assert.deepEqual(payload(compacted.at(-1)! as unknown as CustomMessageEntryDraft).state,state);
});

test('an existing RFC patch transcript upgrades once without changing old messages',()=>{
 const state=initial(),entry=message(boundarySnapshot([],JSON.stringify(state))!);
 if(entry.role==='custom')entry.details={...(entry.details as object),format:'json-patch-v1'};
 const prefix=JSON.stringify(entry),draft=boundarySnapshot([entry],JSON.stringify(state))!;
 assert.equal(payload(draft).kind,'snapshot');assert.equal(JSON.stringify(entry),prefix);
 assert.equal(boundarySnapshot([entry,message(draft)],JSON.stringify(state)),undefined);
});
