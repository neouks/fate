import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {AgentRunner} from './runner.js';
import {buildModelSource} from './providerFromProfile.js';
import {nativeToolDefinitions,NATIVE_TOOLS} from '../agent/native-tools.js';

test('minimal PI runs native tools with no hidden prompt and resumes the committed transcript',{timeout:30_000},async t=>{
 const cwd=await mkdtemp(path.join(tmpdir(),'fate-pi-minimal-'));
 t.after(()=>rm(cwd,{recursive:true,force:true}));
 const source=await buildModelSource({id:1,name:'fixture',model:'deepseek-flash',baseURL:'https://fixture.invalid/v1',
  apiKey:'fixture',format:'openai',streaming:false,thinkingType:'disabled',contextWindowK:128,maxTokens:256});
 const calls:[string,Record<string,unknown>][]=[
  ['write',{path:'note.txt',content:'alpha\n'}],['read',{path:'note.txt'}],
  ['edit',{path:'note.txt',oldText:'alpha',newText:'beta'}],['grep',{pattern:'beta',path:'.'}],
  ['find',{pattern:'*.txt',path:'.'}],['ls',{path:'.'}],['bash',{command:'printf native-ok',timeout:5}],
 ];
 const requests:any[]=[];
 t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
  const body=init?.body??(input instanceof Request?await input.text():undefined);
  requests.push(JSON.parse(String(body)));
  const tool=calls[requests.length-1];
  return new Response(JSON.stringify({id:'fixture',object:'chat.completion',created:1,model:'deepseek-flash',
   choices:[{index:0,message:{role:'assistant',content:tool?null:'{"ok":true}',
    ...(tool?{tool_calls:[{id:`call_${requests.length}`,type:'function',function:{name:tool[0],arguments:JSON.stringify(tool[1])}}]}:{})},
    finish_reason:tool?'tool_calls':'stop'}],usage:{prompt_tokens:100,completion_tokens:5,total_tokens:105}}),
   {headers:{'Content-Type':'application/json'}});
 });
 const results:any[]=[];
 const options={...source,cwd,agentDir:path.join(cwd,'agent'),sessionDir:path.join(cwd,'sessions'),nativeMinimal:true,
  systemPrompt:'',toolAllowlist:[...NATIVE_TOOLS],maxTurns:20,compactionSettings:{keepRecentTokens:128,reserveTokens:1024},
  onActivity:(event:any)=>{if(event.kind==='tool_end')results.push(event);}};
 const runner=await AgentRunner.create(options);
 let file:string;
 try{
  assert.deepEqual([...runner.activeToolNames].sort(),[...NATIVE_TOOLS].sort());
  await runner.prompt('Use the seven basic tools to change alpha to beta, then report success.');
  assert.equal(results.length,7);
  assert.ok(results.every(r=>!r.isError),JSON.stringify(results));
  assert.equal(await readFile(path.join(cwd,'note.txt'),'utf8'),'beta\n');
  file=runner.sessionFile!;assert.ok(file);
 }finally{await runner.dispose();}
 const resumed=await AgentRunner.create({...options,resumeSessionPath:file});
 try{
  await resumed.prompt('Recall the completed file operation.');
  assert.equal(requests.length,9);
  assert.deepEqual(requests[8].messages.slice(0,requests[7].messages.length),requests[7].messages);
  for(const request of requests){
   assert.ok(request.messages.filter((m:any)=>m.role==='system').every((m:any)=>!m.content?.trim()),'empty prompt must not fall back to PI/Fate instructions');
   assert.deepEqual(request.tools.map((tool:any)=>tool.function.name).sort(),[...NATIVE_TOOLS].sort());
   assert.ok(!JSON.stringify(request.messages).includes('宿主状态'));
  }
  for(const tool of nativeToolDefinitions(cwd)){
   const wire=requests[0].tools.find((item:any)=>item.function.name===tool.name).function;
   assert.equal(wire.description,tool.description);
   assert.deepEqual(wire.parameters,tool.parameters);
  }
  await resumed.compact();
  assert.equal(resumed.compactionDiagnostics.completed,1);
 }finally{await resumed.dispose();}
});
