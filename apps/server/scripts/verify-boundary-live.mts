/** Small, paid semantic check against an explicitly selected saved model profile.
 * Does not start a task, execute tools, or write to the production database.
 * Usage: FATE_CONFIG=... tsx scripts/verify-boundary-live.mts PROFILE_ID
 * This checks delta comprehension/recovery, NOT the production 96% target. */
import pg from 'pg';
import {postgresDSN} from '../src/config/index.js';
import {buildModelSource,describeModelError} from '../src/pi/providerFromProfile.js';
import {boundarySnapshot} from '../src/pi/boundary-snapshot.js';
import type {ContextEvent} from '@earendil-works/pi-coding-agent';
import type {TranscriptContext} from '@earendil-works/pi-ai';
import {LLMRecording,captureLLMHTTP} from '../src/pi/llm-recording.js';
import type {Database} from '../src/db/index.js';

const profileID=Number(process.argv[2]);if(!Number.isSafeInteger(profileID)||profileID<=0)throw new Error('Provide a positive profile ID');
const db=new pg.Client({connectionString:postgresDSN().dsn,options:'-c default_transaction_read_only=on -c statement_timeout=10000'});
await db.connect();
const p=await db.query('SELECT id,model,base_url,api_key,format,proxy,context_window_k,max_tokens,detected_max_tokens FROM llm_profiles WHERE id=$1',[profileID]).then(r=>r.rows[0]).finally(()=>db.end());
if(!p)throw new Error('Profile not found');
const source=await buildModelSource({id:profileID,name:'boundary verification',model:p.model,baseURL:p.base_url,apiKey:p.api_key,format:p.format,
 proxy:p.proxy,contextWindowK:p.context_window_k,maxTokens:p.max_tokens,detectedMaxTokens:p.detected_max_tokens,thinkingType:'disabled',streaming:false});
const system='你是状态读取器。按宿主协议读取 snapshot 和完整对象 delta 更新。只返回 JSON {"done_ids":[],"hint":""}；列出最新 state=done 的 item id，hint 使用最新 priority_hints。不解释。';
const state={priority_hints:'初始提示',items:Array.from({length:8},(_,id)=>({id,state:'open',summary:`合成库存核对项 ${id}`}))};
let native:ContextEvent['messages']=[],history:TranscriptContext['messages']=[];
const records:unknown[]=[];
for(let i=0;i<3;i++){
 if(i===1){state.items[3]!.state='done';state.priority_hints='';}
 if(i===2){native=[];history=[];state.items[5]!.state='done';}
 const entry=boundarySnapshot(native,JSON.stringify(state))!;
 native.push({role:'custom',customType:entry.customType,content:entry.content,details:entry.details,display:false,timestamp:0});
 history.push({role:'user',content:String(entry.content)+'\n返回当前状态。',timestamp:0});
 const context={systemPrompt:system,messages:history};
 const recording=new LLMRecording(context,[p.api_key]);
 const options={maxTokens:256,reasoning:'off' as const,signal:AbortSignal.timeout(45000),[captureLLMHTTP]:recording};
 const response=await source.modelRuntime.completeSimple(source.model,context,options);
 let wire:Record<string,unknown>={};
 // Reuse the production recorder, capturing its SQL parameters into an in-memory sink.
 const sink={transaction:async(fn:(tx:unknown)=>Promise<unknown>)=>fn({query:async(sql:string,args?:unknown[])=>{
  if(sql.includes('INSERT INTO llm_recordings'))wire={request:JSON.parse(String(args![3])),response:String(args![4]),http_status:args![5]};
  return {rows:[]};
 }})} as unknown as Database;
 await recording.save(sink,i+1,response);
 const text=response.content.filter(b=>b.type==='text').map(b=>b.text).join('');
 const expected={done_ids:i===0?[]:i===1?[3]:[3,5],hint:state.priority_hints};
 let correct=false;try{const answer=JSON.parse(text);correct=JSON.stringify(answer.done_ids)===JSON.stringify(expected.done_ids)&&answer.hint===expected.hint;}catch{}
 const usage=response.usage;const complete=response.stopReason==='stop'&&usage.input+usage.cacheRead+usage.output>0;
 records.push({round:i+1,kind:(entry.details as {kind:string}).kind,correct,stop_reason:response.stopReason,
  error:response.errorMessage?describeModelError(response.errorMessage,p.api_key):undefined,usage_complete:complete,usage,
  output:text,...wire});
 if(!correct)break;
 history.push(response);
}
console.log(JSON.stringify({profile_id:profileID,mode:'live_synthetic_state_semantics',passed:records.length===3&&(records as {correct:boolean}[]).every(r=>r.correct),
 production_cache_acceptance:false,records},null,2));
