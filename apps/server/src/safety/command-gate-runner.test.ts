import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {defineTool} from '@earendil-works/pi-coding-agent';
import {buildModelSource} from '../pi/providerFromProfile.js';
import {AgentRunner} from '../pi/runner.js';
import {evaluateGate,DEFAULT_GATE_CONFIG} from './command-gate-policy.js';

test('PI model tool loop receives denial without entering the execution function',{timeout:30000},async t=>{
 let requests=0,executions=0;const payloads:unknown[]=[];
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const c of req)chunks.push(c);payloads.push(JSON.parse(Buffer.concat(chunks).toString()));requests++;
  const message=requests===1?{role:'assistant',content:null,tool_calls:[{id:'call-denied',type:'function',function:{name:'probe',arguments:JSON.stringify({query:'DROP DATABASE production'})}}]}:{role:'assistant',content:'平台拒绝，停止当前操作。'};
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:'review-loop',object:'chat.completion',created:0,model:'fixture',choices:[{index:0,message,finish_reason:requests===1?'tool_calls':'stop'}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}}));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=(server.address() as {port:number}).port;
 const dir=mkdtempSync(path.join(tmpdir(),'fate-gate-loop-'));
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true});});
 const source=await buildModelSource({id:123,name:'fixture',model:'fixture',baseURL:`http://127.0.0.1:${port}/v1`,apiKey:'test',contextWindowK:32,maxTokens:2048,format:'openai',streaming:false});
 const runner=await AgentRunner.create({...source,cwd:dir,agentDir:dir,inMemory:true,nativeMinimal:true,systemPrompt:'Test fixture',maxTurns:3,toolAllowlist:['probe'],customTools:[defineTool({name:'probe',label:'probe',description:'Test probe',parameters:{type:'object',properties:{query:{type:'string'}},required:['query']} as never,async execute(){executions++;return {content:[{type:'text',text:'executed'}],details:{}};}})],guard:input=>{const match=evaluateGate(DEFAULT_GATE_CONFIG,input);return match?{block:true,reason:match.reason}:undefined;}});
 try{await runner.prompt('Run the probe once');assert.equal(executions,0);assert.equal(requests,2);assert.match(JSON.stringify(payloads[1]),/阻止 DELETE/);}finally{await runner.dispose();}
});
