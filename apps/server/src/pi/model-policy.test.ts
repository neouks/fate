import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolveModelProfiles,makeModelResolver,reserveRequest} from './modelResolver.js';
import {buildModelSource} from './providerFromProfile.js';
const profile=(id:number,extra={})=>({id,name:`p${id}`,model:'deepseek-flash',format:'openai',baseURL:'http://127.0.0.1:1',apiKey:'synthetic',contextWindowK:128,maxTokens:0,priority:0,poolExclude:false,streaming:id===1,ratePerSecond:0,ratePerMinute:0,retry:{connect:{attempts:-1,interval_ms:0}},...extra});
function database(){
 const profiles=[profile(1),profile(2)];
 const platform={getBool:async()=>true,activeProfile:async()=>profiles[0],listProfiles:async()=>profiles,profileByID:async(id:number)=>profiles.find(p=>p.id===id),getSetting:async()=>null};
 const db:any={tasks:()=>({getTask:async()=>({id:1})}),platform:()=>platform,query:async(sql:string,args:any[])=>{
  assert.doesNotMatch(sql,/llm_profile_health/,'retired availability state must never be read or written');
  if(sql.startsWith('SELECT llm_profile_id'))return {rows:[{id:null,enabled:true}]};
  return {rows:[],rowCount:0};}};
 return {db,profiles};
}
test('repeated failures never exclude global or explicit profiles from fresh sessions',async()=>{
 const {db}=database();
 // Persisted settings from an older installation cannot gate availability.
 db.platform().getSetting=async()=>JSON.stringify({breaker:{attempts:1,interval_ms:3_600_000}});
 const resolve=makeModelResolver(db,buildModelSource);
 for(let i=0;i<4;i++){
  const source=await resolve(1,'worker');const policy=source.modelPolicy!;
  assert.equal(policy.isStreaming?.(),true);
  assert.equal((await source.modelRuntime.resolveModel(source.model,[],{reason:'direct',thinkingLevel:'off'})).model.provider,'series-p1');
  await policy.onResponse({provider:'series-p1',stopReason:'error',errorMessage:'503: overloaded'});
  assert.equal(await policy.retry(),true);assert.equal(policy.isStreaming?.(),false);
  assert.equal((await source.modelRuntime.resolveModel(source.model,[],{reason:'direct',thinkingLevel:'off'})).model.provider,'series-p2');
  await policy.onResponse({provider:'series-p2',stopReason:'error',errorMessage:'401: invalid API key'});
  assert.equal(await policy.retry(),false);
  assert.deepEqual((await resolveModelProfiles(db,1,'worker')).profiles.map(p=>p.id),[1,2]);
  for(const id of [1,2])assert.equal((await resolveModelProfiles(db,1,'worker',{profileID:id})).resolution.available,true);
 }
});
test('bounded request retries still precede fallback and success resets the retry count',async()=>{
 const {db,profiles}=database();
 profiles[0]!.retry.connect={attempts:2,interval_ms:1};
 const policy=(await makeModelResolver(db,buildModelSource)(1,'worker')).modelPolicy!;
 const failure=()=>policy.onResponse({provider:'series-p1',stopReason:'error',errorMessage:'429: rate limit'});
 await failure();assert.equal(await policy.retry(),true);
 await policy.onResponse({provider:'series-p1',stopReason:'stop',content:[{type:'text',text:'ok'}]});
 assert.equal(await policy.retry(),false);
 for(let i=0;i<2;i++){await failure();assert.equal(await policy.retry(),true);assert.equal(policy.isStreaming?.(),true);}
 await failure();assert.equal(await policy.retry(),true);assert.equal(policy.isStreaming?.(),false);
});
test('fallback changes streaming and bad arguments are not retried',async()=>{
 const {db}=database();const source=await makeModelResolver(db,buildModelSource)(1,'worker');const policy=source.modelPolicy!;
 assert.equal(policy.isStreaming?.(),true);
 await policy.onResponse({provider:'series-p1',stopReason:'error',errorMessage:'400: Invalid arguments'});
 assert.equal(await policy.retry(),false);assert.equal(policy.isStreaming?.(),true);
 await policy.onResponse({provider:'series-p1',stopReason:'error',errorMessage:'503: overloaded'});
 assert.equal(await policy.retry(),true);assert.equal(policy.isStreaming?.(),false);
});
test('limiter uses stricter spacing and cancellation cannot reserve another slot',async()=>{
 const updates:number[]=[];let wait=0;const db:any={transaction:async(fn:any)=>fn({query:async(sql:string,args:any[])=>{
  if(sql.startsWith('UPDATE'))updates.push(args[1]);return {rows:[{wait}]};}})};
 await reserveRequest(db,profile(1,{ratePerSecond:4,ratePerMinute:30}) as never);assert.equal(updates[0],2000);
 wait=10000;await assert.rejects(reserveRequest(db,profile(1,{ratePerSecond:1}) as never,AbortSignal.abort()),{name:'AbortError'});assert.equal(updates.length,1);
});
test('session override failures do not exhaust the task fallback chain',async()=>{
 const {db}=database();const query=db.query,updates:string[]=[];
 db.query=async(sql:string,args:any[])=>{
  if(sql.startsWith('SELECT profile_id FROM task_session_profiles'))return {rows:[{profile_id:2}]};
  if(sql.startsWith('UPDATE task_llm_profiles'))updates.push(sql);
  return query(sql,args);
 };
 const source=await makeModelResolver(db,buildModelSource)(1,'worker',{sessionKey:'intent:99'});
 await source.modelPolicy!.onResponse({provider:'series-p2',stopReason:'error',errorMessage:'401: invalid API key'});
 assert.equal(await source.modelPolicy!.retry(),false);
 assert.deepEqual(updates,[]);
});
