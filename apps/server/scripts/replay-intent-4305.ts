// Read-only. No API keys, model calls, tool execution or raw content output.
import assert from 'node:assert/strict';
import pg from 'pg';
import {restoreRecording} from '../src/db/recording-storage.js';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {postgresDSN} from '../src/config/index.js';
import {bindReferenceTools} from '../src/pi/reference-bindings.js';
import {rawCalls,reconstruct} from './intent-4305.js';

const db=new pg.Client({connectionString:postgresDSN().dsn,options:'-c default_transaction_read_only=on'});
await db.connect();
try{
  const {rows}=await db.query(`SELECT r.* FROM llm_recordings r
    JOIN llm_usage_ledger USING(audit_id) WHERE task_id=54 AND profile_id=6
    AND audit_id IN (61228,61232,61233) ORDER BY audit_id`);
  for(const row of rows)await restoreRecording(row);
  const sample=reconstruct(rows,3);
  const name='context_get',enabled=new Set([name]);
  const validate=(body:any,args:any)=>validateToolArguments(body.tools[6].function,{name,id:'test',type:'toolCall',arguments:args});
  const originals=sample.original;
  for(const [i,recorded] of originals.entries()){
    const body={messages:sample.messages.slice(0,18+2*i),tools:sample.tools};
    const fixed=bindReferenceTools(body,enabled);
    const corrected=i===0?{...recorded,items:[{ref:sample.target,view:'detail',offset:0},recorded.items[1]]}
      :{...recorded,items:[recorded.items[0]]};
    assert.deepEqual(validate(body,recorded),recorded);
    assert.throws(()=>validate(fixed.payload,recorded),/Validation failed/);
    assert.ok(fixed.issue(name,recorded));
    assert.deepEqual(validate(fixed.payload,corrected),corrected);
    assert.equal(fixed.issue(name,corrected),undefined);
    const originalWire=JSON.parse(rows[i]!.raw_request);
    const oldArgs=rawCalls(rows[i]!.raw_response);
    assert.ok(bindReferenceTools(originalWire,enabled).issue(name,oldArgs));
    console.log(rows[i]!.audit_id,'old schema accepted, new schema + dispatch rejected, valid control accepted');
  }
  const diagnostics=await db.query(`SELECT r.* FROM llm_recordings r
    JOIN llm_usage_ledger USING(audit_id) WHERE task_id IS NULL AND purpose='diagnostic' AND profile_id=6
    AND turn_id=$1 AND audit_id IN (61264,61265,61266,61267) ORDER BY audit_id`,['04b351f2-e90b-4529-91a3-a4b5209d86f7']);
  for(const row of diagnostics.rows)await restoreRecording(row);
  const [before,one,two,after]=diagnostics.rows.map(x=>JSON.parse(x.raw_request));
  assert.equal(diagnostics.rows.length,4);
  assert.deepEqual(one.messages,sample.messages.slice(0,18));
  assert.deepEqual(two.messages,sample.messages);
  for(const wire of [one,two])assert.deepEqual(wire.tools,sample.tools);
  const bound=bindReferenceTools(before,enabled);
  assert.deepEqual(after,bound.payload);
  const old=rawCalls(diagnostics.rows[0].raw_response),next=rawCalls(diagnostics.rows[3].raw_response);
  assert.ok(bound.issue(name,old));
  assert.equal(bound.issue(name,next),undefined);
  assert.deepEqual(next.items,[old.items[0]]);
  assert.deepEqual(validate(after,next),next);
  console.log('61265/61266 reconstructed. 61264/61267 identical except binding schema. Mixed retry 2 -> 1 item.');
}finally{await db.end();}
