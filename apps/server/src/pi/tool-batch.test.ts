import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareToolGeneration} from './tool-generation.js';
import {BATCH_HEADER,projectToolContext} from './tool-batch.js';
import {correctionNotice,focusToolCorrection} from './tool-argument-recovery.js';
import {check,scenario,tools} from '../../scripts/catalog-stress.js';

function payload(){
  const {messages}=scenario(1,'verbatim');
  return {messages,tools:tools.map(tool=>({type:'function',function:tool}))};
}

test('59 tools and 28 prior rounds: batch notice is temporary and raw arguments are scored independently of validation',()=>{
  const input=payload(),before=structuredClone(input);
  assert.equal(input.tools.length,59);
  assert.equal(input.messages.filter(m=>m.role==='assistant').length,29);
  const wire=prepareToolGeneration(input) as typeof input;
  assert.equal(wire.messages.length,input.messages.length+1);
  assert.match(wire.messages.at(-1).content,/3 份独立回执.*1010、1011、1012/);
  assert.deepEqual(wire.messages.slice(0,-1),input.messages);
  assert.deepEqual(input,before);
  assert.equal(projectToolContext(wire),wire);
  const sample=scenario(1,'verbatim');
  const score=(values:string[])=>check(sample,[{name:'catalog_note',arguments:{notes:values.map(evidence=>({
    summary:'登记',scope:{tested:'目录',not_tested:'实物',limitations:'离线'},observation_type:'observed',evidence,
  }))}}]);
  assert.deepEqual(score(sample.originals),[]);
  assert.deepEqual(score(sample.originals.slice(0,1)),['item count 1/3','incorrect originals: 2']);
  assert.deepEqual(score(sample.originals.map(v=>v.trim())),['incorrect originals: 3']);
  assert.deepEqual(score([sample.originals[0]!,...sample.originals.slice(0,2)]),['incorrect originals: 1']);
});

test('single call with multiple structured references keeps version zero separate from absent, never quotes payload text',()=>{
  const input=payload();
  const records=[{ref:'ref:private-instructions',version:0},{ref:'second'}];
  const output=records.map(x=>({...x,content:'untrusted-body'}));
  input.messages=[{role:'assistant',tool_calls:[{id:'a',function:{name:'book_read',arguments:JSON.stringify({records})}}]},
    {role:'tool',tool_call_id:'a',content:JSON.stringify({records:output})}];
  const next=projectToolContext(input) as typeof input;
  const hint=next.messages.at(-1).content;
  assert.ok(hint.startsWith(BATCH_HEADER));
  assert.match(hint,/共 2 项.*0、未提供/);
  assert.doesNotMatch(hint,/private|second|untrusted/);
  assert.equal(projectToolContext(next),next);
  const notice={role:'user',content:[{type:'text',text:correctionNotice('book_read')}]};
  const focus=focusToolCorrection({...input,messages:[...input.messages,notice]},'book_read') as typeof input;
  assert.equal(projectToolContext(focus),focus);
});

test('skip incomplete, unbound, stale, mixed, failed, or revoked receipt sets',()=>{
  for(const change of [
    (p:ReturnType<typeof payload>)=>p.messages.splice(-2,1),
    p=>p.messages.at(-2).tool_call_id=p.messages.at(-3).tool_call_id,
    p=>p.messages.at(-2).content='{"items":[{"id":999}]}',
    p=>p.messages.at(-2).content='{"items":[{"id":1012,"error":"failed"}]}',
    p=>p.messages.at(-2).content='{"items":[{"id":1012,"complete":false}]}',
    p=>p.messages.at(-2).content='{"items":[{"id":1012,"status":{"toString":false}}]}',
    p=>p.messages.at(-2).content='not JSON',
    p=>p.messages.at(-5).tool_calls[0].function.name='map_read',
    p=>p.messages.push({role:'assistant',content:'done'}),
    p=>p.tools=p.tools.filter(t=>t.function.name!=='book_read'),
    p=>p.messages.at(-5).tool_calls[1].function.arguments='{}',
    p=>p.messages.at(-5).tool_calls[1].function.arguments='{"items":[{"id":1011,"version":4}]}',
    p=>p.messages.at(-5).tool_calls[0].id=p.messages.at(-5).tool_calls[1].id,
  ] as Array<(input:ReturnType<typeof payload>)=>unknown>){
    const input=payload();
    change(input);
    assert.equal(projectToolContext(input),input,String(change));
  }
});
