import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {Database} from '../db/index.js';
import {makeModelResolver} from './modelResolver.js';
import {AgentRunner} from './runner.js';
import {configureUsageOutbox,closeUsageOutbox} from './usage-meter.js';

for(const mode of ['reasoning','text','repeated','budget','cancel'] as const){
  test('bounded output recovery: '+mode,{timeout:10000},async t=>{
    const dir=mkdtempSync(path.join(tmpdir(),'fate-output-recovery-'));
    const controller=new AbortController();
    const requests:Record<string,any>[]=[],ids=new Map<string,number>();
    const server=createServer(async(req,res)=>{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      const truncated=requests.length===1||mode==='repeated';
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({id:'fixture',object:'chat.completion',created:0,model:'deepseek-v4.1-flash',
        choices:[{index:0,message:{role:'assistant',content:truncated?(mode==='text'?'incomplete':null):'complete',
          ...(truncated&&mode!=='text'?{reasoning_content:'fixture'}:{})},finish_reason:truncated?'length':'stop'}],
        usage:{prompt_tokens:100,completion_tokens:truncated?8192:2,total_tokens:truncated?8292:102,
          prompt_tokens_details:{cached_tokens:0},completion_tokens_details:{reasoning_tokens:truncated&&mode!=='text'?8192:0}}}));
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const profile={id:1,name:'fixture',model:'deepseek-v4.1-flash',baseURL:`http://127.0.0.1:${address.port}/v1`,apiKey:'fixture',
      contextWindowK:128,maxTokens:8192,format:'openai',streaming:false};
    const db={transaction:async(fn:(tx:Database)=>Promise<unknown>)=>fn(db),query:async(sql:string,args:string[]=[])=>{
      if(sql.includes('FROM tasks'))return {rows:[{active_llm_profile_id:1,llm_chain_revision:1,chain:[{profile_id:1,status:'ready'}]}]};
      if(sql.includes('FROM activity_outbox_identity'))return {rows:[{identity:'aaaabbbb-0000-4000-9000-123456789abc'}]};
      if(sql.includes('INSERT INTO llm_request_attempts')){ids.set(args[0]!,ids.size+1);return {rows:[{id:ids.size,record_bodies:false}]};}
      if(sql.includes('SELECT audit_id FROM llm_usage_ledger'))return {rows:[{audit_id:ids.get(args[0]!)}]};
      return {rows:[]};
    },platform:()=>({getSetting:async()=>null,profileByID:async()=>profile})} as unknown as Database;
    configureUsageOutbox(db,dir);
    const source=await makeModelResolver(db)(1,'worker');
    const runner=await AgentRunner.create({...source,systemPrompt:'Fixture',toolAllowlist:[],customTools:[],cwd:dir,agentDir:dir,inMemory:true,
      maxTurns:mode==='budget'?1:5,maxDurationMs:7000,stopOnFinalResponse:true,signal:controller.signal,
      platform:{role:'worker',taskID:1,policy:{version:'domain-v1',compaction:'native'}},contextLayout:'stable-prefix-v8',
      onActivity:activity=>{if(mode==='cancel'&&activity.kind==='host_status'&&activity.phase==='output_recovery')controller.abort();}});
    t.after(async()=>{await runner.abort();await runner.dispose();await closeUsageOutbox(db);server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
    if(mode==='repeated'||mode==='budget')await assert.rejects(runner.prompt('fixture'),/模型响应达到输出上限/);
    else if(mode==='cancel'){
      try{assert.equal((await runner.prompt('fixture')).aborted,true);}catch{assert.ok(controller.signal.aborted);}
    }else assert.equal((await runner.prompt('fixture')).lastAssistantText,'complete');
    assert.equal(requests.length,mode==='budget'||mode==='cancel'?1:2);
    assert.equal(ids.size,requests.length);
    assert.ok(requests.every(request=>request.max_tokens===8192));
    if(requests.length===2){
      assert.deepEqual(requests[1]!.thinking,{type:'disabled'});
      assert.match(JSON.stringify(requests[1]!.messages),/server_output_recovery|上一条模型回复达到输出上限/);
    }
  });
}
