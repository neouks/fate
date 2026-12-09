import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {mcpStdioEnvironment} from './mcpTransport.js';
import {mcpStartupDiagnostic} from './platform-mcp.js';
import {AgentRunner} from './runner.js';
import {buildModelSource} from './providerFromProfile.js';

test('npx MCP prefers cached packages, bounds registry failures and respects operator configuration',()=>{
  const expected={npm_config_prefer_offline:'true',npm_config_fetch_retries:'0',npm_config_fetch_timeout:'10000'};
  assert.deepEqual(mcpStdioEnvironment('npx',{},{}),expected);
  assert.deepEqual(mcpStdioEnvironment('/usr/local/bin/npx',{},{}),expected);
  assert.deepEqual(mcpStdioEnvironment('npx.cmd',{},{}),expected);
  assert.deepEqual(mcpStdioEnvironment('node',{CUSTOM:'value'},{}),{CUSTOM:'value'});
  assert.equal(mcpStdioEnvironment('npx',{npm_config_prefer_offline:'false'},{}).npm_config_prefer_offline,'false');
  assert.equal(mcpStdioEnvironment('npx',{}, {NPM_CONFIG_FETCH_TIMEOUT:'60000'}).npm_config_fetch_timeout,undefined);
  const env={npm_config_fetch_retries:'2'};mcpStdioEnvironment('npx',env,{});assert.deepEqual(env,{npm_config_fetch_retries:'2'});
});
test('MCP diagnostics expose stages and network codes without stderr secrets',()=>{
  const detail=mcpStartupDiagnostic('connecting','initialize','','npm error ECONNRESET https://user:secret@registry.example/?token=secret');
  assert.match(detail,/initialize.*ECONNRESET.*30 秒/);assert.ok(!detail.includes('secret'));assert.ok(!detail.includes('registry.example'));
  assert.match(mcpStartupDiagnostic('failed','启动进程/连接','spawn ENOENT',''),/ENOENT/);
});
test('native Runner declares ready MCP tools and blocks failed startup before HTTP model requests',{timeout:20_000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'fate-mcp-startup-'));
  const requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:1,model:'deepseek-flash',choices:[{index:0,message:{role:'assistant',content:'{"ok":true}'},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:5,total_tokens:105}}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});});
  const source=await buildModelSource({id:1,name:'fixture',model:'deepseek-flash',baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiKey:'fixture',format:'openai',streaming:false,thinkingType:'disabled',contextWindowK:128,maxTokens:256});
  const fixture=`const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line',line=>{const m=JSON.parse(line);if(m.id==null)return;const result=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:m.method==='tools/list'?{tools:[{name:'lookup',description:'Read-only fixture',inputSchema:{type:'object',properties:{}}}]}:{};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});`;
  for(const healthy of [true,false]){
    const runner=await AgentRunner.create({...source,cwd:root,agentDir:path.join(root,healthy?'good':'bad'),inMemory:true,systemPrompt:'Return JSON.',customTools:[],toolAllowlist:['mcp__*'],
      mcpEntries:[{name:'fixture',config:{command:healthy?process.execPath:path.join(root,'missing-command'),args:healthy?['-e',fixture]:[],exposure:'direct'}}]});
    try{
      if(healthy){await runner.prompt('Check.');assert.equal(requests.length,1);assert.ok(requests[0].tools.some((tool:any)=>tool.function?.name?.startsWith('mcp__')));}
      else{await assert.rejects(runner.prompt('Check.'),/MCP 初始化未完成或不可用.*ENOENT/);assert.equal(requests.length,1);}
    }finally{await runner.dispose();}
  }
});
