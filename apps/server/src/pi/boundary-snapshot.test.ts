import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {AgentRunner} from './runner.js';
import {buildModelSource} from './providerFromProfile.js';
import {boundarySnapshot,HOST_BOUNDARY_SNAPSHOT} from './boundary-snapshot.js';
import {CONTEXT_LAYOUT_VERSION} from '../agent/prompt-context.js';

test('native Worker snapshots preserve tool-loop prefixes, changes, restore, fork and compaction',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fate-boundary-'));
  const requests:any[]=[];
  let state='hint A',calls=0,toolMode=true;
  let readState=async()=>state;
  const server=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);requests.push(body);
    const summary=body.thinking?.type==='disabled';
    const tools=!summary&&toolMode&&calls<3;
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'fixture',object:'chat.completion',model:'deepseek-flash',
      choices:[{index:0,message:{role:'assistant',content:summary?'Checkpoint of local fixture.':tools?'':'{"ok":true}',
        reasoning_content:'fixture reasoning',...(tools?{tool_calls:[{id:`call-${calls}`,type:'function',function:{name:'local_step',arguments:'{}'}}]}:{})},finish_reason:tools?'tool_calls':'stop'}],
      usage:{prompt_tokens:100,completion_tokens:8,prompt_cache_hit_tokens:64}}));
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  try{
    const source=await buildModelSource({id:996,name:'fixture',model:'deepseek-flash',baseURL:`http://127.0.0.1:${(server.address() as {port:number}).port}`,
      apiKey:'fixture',contextWindowK:1000,maxTokens:2048,streaming:false,reasoningEffort:'high'});
    const file=join(dir,'parent.jsonl');
    const open=(file:string,assignment='WORKER-A')=>AgentRunner.create({...source,cwd:assignment==='WORKER-B'?join(dir,'sibling-workspace'):dir,agentDir:dir,resumeSessionPath:file,
      systemPrompt:'Local fixture.',contextLayout:CONTEXT_LAYOUT_VERSION,contextPrefix:async()=>'SHARED-TASK',assignmentContext:assignment,
      persistBoundaryContext:true,boundaryContext:()=>readState(),compactionSettings:{keepRecentTokens:32},toolAllowlist:['local_step'],customTools:[{
        name:'local_step',label:'Local',description:'Local fixture step.',parameters:{type:'object',properties:{}},
        execute:async()=>{calls++;if(calls===2)state='hint B';return {content:[{type:'text',text:`receipt ${calls}`}],details:{}};},
      }]});
    let runner=await open(file);
    try{
      await runner.prompt('run local fixture');
      assert.equal(calls,3);
      assert.equal(requests.length,4);
      for(let i=1;i<4;i++)assert.deepEqual(requests[i].messages.slice(0,requests[i-1].messages.length),requests[i-1].messages,'each tool turn extends the complete preceding wire request');
      assert.match(JSON.stringify(requests[2]),/hint B/);
      const snapshots=runner.sessionEntries.filter(e=>e.type==='custom_message'&&e.customType===HOST_BOUNDARY_SNAPSHOT);
      assert.equal(snapshots.length,2,'unchanged host state must not be appended every tool turn');
      toolMode=false;
    }finally{await runner.dispose();}
    const original=await readFile(file,'utf8');
    runner=await open(file);
    try{await runner.prompt('resume');}finally{await runner.dispose();}
    assert((await readFile(file,'utf8')).startsWith(original));
    assert.deepEqual(requests[4].messages.slice(0,requests[3].messages.length),requests[3].messages);
    const parent=await readFile(file,'utf8');
    const child=SessionManager.forkFrom(file,dir,dir).getSessionFile()!;
    state='';
    runner=await open(child);
    try{
      await runner.prompt('child only');
      assert.match(JSON.stringify(requests.at(-1)),/（空）/,'revoked hints need an explicit clearing snapshot');
      await runner.compact();
      state='hint after compaction';
      await runner.prompt('continue child');
      assert.match(JSON.stringify(requests.at(-1)),/hint after compaction/);
    }finally{await runner.dispose();}
    assert.equal(await readFile(file,'utf8'),parent,'fork must not mutate its parent');
    runner=await open(join(dir,'sibling.jsonl'),'WORKER-B');
    try{await runner.prompt('independent sibling');}finally{await runner.dispose();}
    assert.deepEqual(requests.at(-1).messages.slice(0,2),requests[0].messages.slice(0,2),'new Worker inherits the same role/task prefix');
    assert.doesNotMatch(JSON.stringify(requests.at(-1)),/WORKER-A|receipt 1|child only/);
    let reads=0;
    readState=async()=>++reads===1?'older hint':'new hint before request';
    runner=await open(join(dir,'racing-hint.jsonl'));
    try{await runner.prompt('check latest hint');}finally{await runner.dispose();}
    assert.match(JSON.stringify(requests.at(-1).messages.at(-1).content),/new hint before request/,'a hint arriving after the native start boundary is still delivered immediately');
    readState=async()=>{throw new Error('state unavailable');};
    const before=requests.length;
    runner=await open(join(dir,'failed-state.jsonl'));
    try{await assert.rejects(runner.prompt('must fail closed'),/宿主.*(?:读取|构建)失败/);}finally{await runner.dispose();}
    assert.equal(requests.length,before,'authoritative state failures cannot fall back to stale context');
  }finally{
    server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});

test('state equality requires an active snapshot, not an archived receipt',()=>{
  const draft=boundarySnapshot([],'state')!;
  const message={role:'custom' as const,customType:draft.customType,content:draft.content,display:false,timestamp:0,details:draft.details};
  assert.equal(boundarySnapshot([message],'state'),undefined);
  assert(boundarySnapshot([message],''));
  assert(boundarySnapshot([],'state'),'compacted-away state must be reintroduced');
});
