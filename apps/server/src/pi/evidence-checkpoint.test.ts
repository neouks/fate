import assert from 'node:assert/strict';
import test from 'node:test';
import {evidenceCheckpoint,attachEvidenceCheckpoint,EVIDENCE_CHECKPOINT_BYTES} from './evidence-checkpoint.js';
import {projectRecallHistory} from './recall-history.js';

const scope={tested:'匿名 GET /example 返回 403',not_tested:'其他身份尚未验证',limitations:'当前请求条件；不能推断所有身份均被拒绝'};
const fact={summary:'当前请求访问被拒绝',scope,observation_type:'negative',evidence:'HTTP/1.1 403 Forbidden'};
const tool=(name:string,data:unknown,id='call'):any=>({role:'toolResult',toolName:name,toolCallId:id,content:[{type:'text',text:JSON.stringify(data)}],isError:false,timestamp:1});
const write=(args:unknown):any=>({role:'assistant',content:[{type:'toolCall',name:'record_fact',id:'call',arguments:args}],timestamp:1});
test('successful write conditions survive two compactions even when generated prose loses qualifiers',()=>{
 const first=evidenceCheckpoint([write(fact),tool('record_fact',{fact_id:42,version:1})]);
 assert.deepEqual(first.conditions[0]?.scope,scope);
 const prose='接口无法访问';
 const summary=attachEvidenceCheckpoint(prose,first);
 assert.ok(summary.includes('其他身份尚未验证'));assert.ok(summary.includes('非语义认证'));
 const second=evidenceCheckpoint([],JSON.parse(JSON.stringify(first)));
 assert.deepEqual(second.conditions,first.conditions);assert.equal(second.requires_evidence_read,true);
 assert.deepEqual(fact.scope,scope);
});
test('failed and unsubmitted writes never become evidence; successful batch items retain their matching conditions',()=>{
 assert.equal(evidenceCheckpoint([write(fact)]).conditions.length,0);
 assert.equal(evidenceCheckpoint([write(fact),tool('record_fact',{error:'rejected'})]).conditions.length,0);
 const checkpoint=evidenceCheckpoint([write({facts:[fact,{...fact,scope:{...scope,tested:'different'}}]}),
  tool('record_fact',{results:[{fact_id:42,version:1},{fact_id:0,error:'rejected'}]})]);
 assert.equal(checkpoint.conditions.length,1);assert.deepEqual(checkpoint.conditions[0]?.scope,scope);
});
test('full original reads preserve conditions, partial JSON and previews cannot masquerade as complete scope',()=>{
 const read={ref:'node:42',version:2,view:'detail',field:'/payload',content:JSON.stringify(fact),next_offset:null,read_receipt:{start:0}};
 assert.deepEqual(evidenceCheckpoint([tool('context_get',{items:[read]})]).conditions[0]?.scope,scope);
 assert.equal(evidenceCheckpoint([tool('context_get',{items:[{...read,read_receipt:{start:20}}]})]).conditions.length,0);
 const preview=evidenceCheckpoint([tool('context_search',{items:[{ref:'node:42',version:2,kind:'fact',scope_preview:{tested:'匿名'},observation_type:'negative'}]})]);
 assert.equal(preview.conditions[0]?.scope_status,'incomplete');assert.equal(preview.conditions[0]?.scope,undefined);
});
test('bounds omit whole conditions explicitly instead of truncating a qualifier into a false claim',()=>{
 const items=Array.from({length:40},(_,i)=>({ref:`node:${i+1}`,version:1,kind:'fact',...fact}));
 items[39]!.scope={...scope,limitations:'限制'.repeat(3000)};
 const checkpoint=evidenceCheckpoint([tool('context_search',{items})]);
 assert.ok(Buffer.byteLength(JSON.stringify(checkpoint))<=EVIDENCE_CHECKPOINT_BYTES);
 assert.ok(checkpoint.omitted>=24);assert.equal(checkpoint.conditions.at(-1)?.scope_status,'omitted');
 assert.equal(checkpoint.conditions.at(-1)?.scope,undefined);
 assert.equal(evidenceCheckpoint([],checkpoint).conditions.at(-1)?.scope_status,'omitted');
});
test('history excerpting retains scoped qualifiers and does not change persisted tool results',()=>{
 const input=[tool('context_search',{items:[{ref:'node:42',kind:'fact',scope,observation_type:'negative',summary:'观察'.repeat(300)}]}),
  {role:'assistant',content:[]},{role:'assistant',content:[]}] as any;
 const original=JSON.stringify(input);const result=projectRecallHistory(input);
 const parsed=JSON.parse((result[0] as any).content[0].text);
 assert.deepEqual(parsed.items[0].scope,scope);assert.equal(parsed.items[0].observation_type,'negative');
 assert.ok(parsed.items[0].summary_history_excerpt);assert.equal(JSON.stringify(input),original);
});
