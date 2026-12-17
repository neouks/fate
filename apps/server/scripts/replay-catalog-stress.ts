// Offline re-score of one synthetic diagnostic series. No provider or executor.
import assert from 'node:assert/strict';
import pg from 'pg';
import {restoreRecording} from '../src/db/recording-storage.js';
import {postgresDSN} from '../src/config/index.js';
import {projectToolContext} from '../src/pi/tool-batch.js';
import {check,followUp,scenario,type Scenario} from './catalog-stress.js';

const turn='30d3c8c5-20ab-46bf-bc8a-fd28e9e519b0';
const cases:[number,Scenario,number,number?][]=[
  [61245,'paging',1],[61246,'notes',1],[61247,'chain',1],[61248,'chain',2],
  [61249,'upgrade',1],[61250,'resume',1],[61251,'compound',1],[61252,'queue',1],
  [61253,'verbatim',1],[61254,'verbatim',2],[61255,'verbatim',1,61253],[61256,'verbatim',2,61254],
  [61257,'version',1],[61258,'follow',1],[61259,'follow',1,61258],
];

function readCalls(raw:string){
  const calls:Parameters<typeof followUp>[0][]=[];
  let reason='';
  for(const line of raw.split('\n')){
    if(!line.startsWith('data: {'))continue;
    const choice=JSON.parse(line.slice(6)).choices?.[0];
    if(choice?.finish_reason)reason=choice.finish_reason;
    for(const part of choice?.delta?.tool_calls??[]){
      const call=calls[part.index]??={id:part.id,type:'function',function:{name:part.function.name,arguments:''}};
      call.function.arguments+=part.function?.arguments??'';
    }
  }
  assert.equal(reason,'tool_calls');
  return calls;
}

const db=new pg.Client({connectionString:postgresDSN().dsn,options:'-c default_transaction_read_only=on'});
await db.connect();
try{
  const {rows}=await db.query(`SELECT r.* FROM llm_recordings r
    JOIN llm_usage_ledger u USING(audit_id) WHERE u.turn_id=$1 AND u.role='system' AND u.purpose='diagnostic'
    AND u.profile_id=6 AND u.task_id IS NULL AND u.status='completed' ORDER BY audit_id`,[turn]);
  for(const row of rows)await restoreRecording(row);
  assert.equal(rows.length,cases.length,'Expected all 15 local synthetic recordings');
  const wire=new Map(rows.map(r=>[Number(r.audit_id),JSON.parse(r.raw_request)]));
  const generated=new Map(rows.map(r=>[Number(r.audit_id),readCalls(r.raw_response)]));
  for(const [audit,kind,seed,baseline] of cases){
    const sample=kind==='follow'?followUp(generated.get(61257)![0]!):scenario(seed,kind);
    const request=wire.get(audit);
    assert.equal(request.tools.length,59);
    assert.equal(request.messages[0].content,sample.instructions);
    assert.deepEqual(request.messages.slice(1,baseline?-1:undefined),sample.messages);
    if(baseline){
      const before=wire.get(baseline);
      assert.equal(request.messages.length,before.messages.length+1);
      assert.deepEqual(request,projectToolContext(before));
    }
    const calls=generated.get(audit)!.map(t=>({name:t.function.name,arguments:JSON.parse(t.function.arguments)}));
    const errors=check(sample,calls);
    const actual=calls.flatMap(c=>c.arguments.notes?.map((n:{evidence:string})=>n.evidence)??[]);
    const matched=sample.originals.filter(text=>actual.includes(text)).length;
    console.log(audit,kind,baseline?'paired':'baseline',sample.originals.length?matched+'/'+sample.originals.length:'',errors.length?errors:'ok');
    const expectedFailure=sample.originals.length&&!baseline;
    assert.deepEqual(errors,expectedFailure?['item count 1/'+sample.originals.length,'incorrect originals: '+(sample.originals.length-1)]:[]);
  }
}finally{await db.end();}
