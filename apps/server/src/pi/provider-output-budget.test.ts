import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test from 'node:test';
import {buildModelSource} from './providerFromProfile.js';

test('PI final HTTP request uses a bounded default and preserves explicit summary budgets',{timeout:20_000},async t=>{
 const requests:Record<string,unknown>[]=[];
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:1,model:'deepseek-flash',
    choices:[{index:0,message:{role:'assistant',content:'{"ok":true}'},finish_reason:'stop'}],
    usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:10}}));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
 const port=(server.address() as {port:number}).port;
 for(const [userBudget,capability,requested,expected] of [
  [0,393216,undefined,8192],[0,393216,256,256],[0,393216,16384,16384],[4096,393216,8192,4096],[0,1024,undefined,1024],
 ] as const){
  const source=await buildModelSource({id:1,name:'fixture',model:'deepseek-flash',baseURL:`http://127.0.0.1:${port}/v1`,
    apiKey:'fixture-key',format:'openai',streaming:false,thinkingType:'disabled',contextWindowK:128,
    maxTokens:userBudget,detectedMaxTokens:capability});
  const result=await source.modelRuntime.completeSimple(source.model,
    {systemPrompt:'Return JSON.',messages:[{role:'user',content:'Return {"ok":true}.',timestamp:0}]},
    {reasoning:'off',...(requested?{maxTokens:requested}:{}),signal:AbortSignal.timeout(5000)});
  assert.equal(result.stopReason,'stop',result.errorMessage);
  assert.equal(requests.at(-1)?.max_tokens,expected);
 }
 assert.equal(requests.length,5);
});

test('Anthropic thinking budget fits the final host output cap',{timeout:10_000},async t=>{
 let request:Record<string,any>={};
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({id:'fixture',type:'message',role:'assistant',model:'claude-sonnet-4-20250514',
    content:[{type:'text',text:'OK'}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:10,output_tokens:2}}));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
 const source=await buildModelSource({id:1,name:'fixture',model:'claude-sonnet-4-20250514',baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}`,
  apiKey:'fixture-key',format:'anthropic',streaming:false,thinkingType:'enabled',reasoningEffort:'high',contextWindowK:200,maxTokens:0,detectedMaxTokens:32768});
 const result=await source.modelRuntime.completeSimple(source.model,{systemPrompt:'Return OK.',messages:[{role:'user',content:'OK',timestamp:0}]},
  {reasoning:'high',signal:AbortSignal.timeout(5000)});
 assert.equal(result.stopReason,'stop',result.errorMessage);
 assert.equal(request.max_tokens,8192);
 assert.equal(request.thinking.type,'enabled');
 assert.ok(request.thinking.budget_tokens<request.max_tokens);
 assert.ok(request.thinking.budget_tokens>=1024);
});
