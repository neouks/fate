import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {registerCustomToolRoutes} from './custom-tools.js';
import {BASH_COMMAND_SCHEMA} from '../../tools/custom-bash.js';
import type {Database} from '../../db/index.js';

async function harness() {
  const dir = await mkdtemp(path.join(os.tmpdir(),'fate-bash-api-'));
  const writes: unknown[][] = [];
  const db = {platform:()=>({getSetting:async()=>''}),query:async (_sql:string,values:unknown[])=>{
    writes.push(values); return {rows:[{key:values[0],system:false,registration_id:'test'}]};
  }} as unknown as Database;
  const app=Fastify(); app.decorate('db',db); app.decorate('dataDir',dir); registerCustomToolRoutes(app);
  return {app,writes,dir,close:async()=>{await app.close();await rm(dir,{recursive:true,force:true});}};
}
const definition={key:'file_info',kind:'bash',description:'读取文件',exec:{when_to_use:'需要文件信息时',timeout_ms:1000}};

test('Bash CRUD requires operator metadata and owns the model schema',async t=>{
  const h=await harness();t.after(h.close);
  const create=await h.app.inject({method:'POST',url:'/api/tools/custom',payload:{...definition,schema:{properties:{unwanted:{}}},exec:{...definition.exec,command:'old template'}}});
  assert.equal(create.statusCode,201);
  assert.deepEqual(JSON.parse(h.writes[0]![2] as string),BASH_COMMAND_SCHEMA);
  assert.deepEqual(JSON.parse(h.writes[0]![6] as string),definition.exec);
  const saved=await h.app.inject({method:'PUT',url:'/api/tools/custom/file_info',payload:definition});
  assert.equal(saved.statusCode,200);
  for(const payload of [{...definition,description:''},{...definition,exec:{timeout_ms:1000}},
    ...[0,-1,300001,NaN,1.5,undefined].map(timeout_ms=>({...definition,exec:{...definition.exec,timeout_ms}})),
    {...definition,kind:'command'},{...definition,kind:'shell'}]) {
    const reply=await h.app.inject({method:'POST',url:'/api/tools/custom',payload});
    assert.equal(reply.statusCode,400,reply.body);
  }
});

test('test endpoint runs raw Bash command with configured timeout and reports errors',async t=>{
  const h=await harness();t.after(h.close);
  const call=(params:unknown,timeout_ms=1000)=>h.app.inject({method:'POST',url:'/api/tools/custom/test',payload:{kind:'bash',exec:{timeout_ms},params}});
  const ok=(await call({command:'v="from bash"; printf "%s\\n" "${v}" "{literal}" | tr a-z A-Z'})).json();
  assert.equal(ok.is_error,false,ok.output); assert.match(ok.output,/FROM BASH\n\{LITERAL\}/);
  const exit=(await call({command:'echo failure; exit 9'})).json();assert.equal(exit.is_error,true);assert.match(exit.output,/9/);
  const timeout=(await call({command:'sleep 5'},100)).json();assert.equal(timeout.is_error,true);assert.match(timeout.output,/timed out|timeout/i);
  for(const params of [{command:''},{command:5},{args:'echo hello'},{command:'echo hello',timeout:1}]) {
    assert.equal((await call(params)).json().is_error,true);
  }
});


test('cancelling a Bash test request terminates its running process', {skip:process.platform==='win32',timeout:10000}, async t=>{
  const h=await harness();t.after(h.close);
  const address=await h.app.listen({host:'127.0.0.1',port:0});
  const controller=new AbortController();t.after(()=>controller.abort());
  const response=fetch(`${address}/api/tools/custom/test`,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({kind:'bash',exec:{timeout_ms:30000},params:{command:'echo $$ > cancel.pid; exec sleep 20'}}),signal:controller.signal}).catch(error=>error);
  let pid=0;
  for(let i=0;i<100&&!pid;i++){
    try{pid=Number(await readFile(path.join(h.dir,'tmp/tool-test/cancel.pid'),'utf8'));}catch{}
    if(!pid)await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.ok(pid>0,'the test command started');
  controller.abort();await response;
  let alive=true;
  for(let i=0;i<100&&alive;i++){
    try{process.kill(pid,0);}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')alive=false;else throw error;}
    if(alive)await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(alive,false,'cancel must stop execution, not just hide the UI result');
});
