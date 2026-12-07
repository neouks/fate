import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import {mkdtemp,rm,readFile,writeFile,mkdir,symlink} from 'node:fs/promises';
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
  },transaction:async(fn:any)=>fn(db)} as unknown as Database;
  const app=Fastify(); app.decorate('db',db); app.decorate('dataDir',dir); registerCustomToolRoutes(app);
  return {app,writes,dir,close:async()=>{await app.close();await rm(dir,{recursive:true,force:true});}};
}
const definition={key:'file_info',kind:'bash',description:'读取文件',exec:{when_to_use:'需要文件信息时',timeout_ms:1000,tool_path:process.execPath}};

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


test('tool names preserve case and Bash requires a real absolute file path',async t=>{
  const h=await harness();t.after(h.close);
  const tool_path=path.join(h.dir,"My Tool 'Quoted'.sh");await writeFile(tool_path,'echo hello');
  for(const key of ['Nmap','HTTP_Check','My.Tool-2']) {
    const result=await h.app.inject({method:'POST',url:'/api/tools/custom',payload:{...definition,key,exec:{...definition.exec,tool_path}}});
    assert.equal(result.statusCode,201,result.body);assert.equal(result.json().key,key);
    assert.equal(h.writes.at(-1)![0],key);assert.equal(JSON.parse(h.writes.at(-1)![6] as string).tool_path,tool_path);
  }
  for(const invalid of [undefined,'','relative.sh',h.dir,path.join(h.dir,'missing'),'C:\\fakepath\\tool.exe']){
    const result=await h.app.inject({method:'POST',url:'/api/tools/custom',payload:{...definition,exec:{...definition.exec,tool_path:invalid}}});
    assert.equal(result.statusCode,400,result.body);
  }
  for(const key of ['has space','-bad','.bad','a'.repeat(129)]){
    assert.equal((await h.app.inject({method:'POST',url:'/api/tools/custom',payload:{...definition,key}})).statusCode,400);
  }
  const result=await h.app.inject({method:'POST',url:'/api/tools/custom/test',payload:{kind:'bash',exec:{timeout_ms:1000,tool_path},params:{command:'bash "$TOOL_PATH"'}}});
  assert.equal(result.json().is_error,false,result.body);assert.match(result.json().output,/hello/);
  await rm(tool_path);
  const missing=await h.app.inject({method:'POST',url:'/api/tools/custom/test',payload:{kind:'bash',exec:{timeout_ms:1000,tool_path},params:{command:'echo must-not-run'}}});
  assert.equal(missing.json().is_error,true);assert.match(missing.json().output,/不存在/);
});

test('file picker navigates directories, follows file links and paginates without reading contents',async t=>{
  const h=await harness();t.after(h.close);
  await mkdir(path.join(h.dir,'Child'));
  await Promise.all(Array.from({length:203},(_,i)=>writeFile(path.join(h.dir,`File ${String(i).padStart(3,'0')}.sh`),'private-contents')));
  await symlink(path.join(h.dir,'File 000.sh'),path.join(h.dir,'linked.sh'));
  await symlink(path.join(h.dir,'missing'),path.join(h.dir,'broken'));
  const list=(directory:string,offset=0)=>h.app.inject({method:'GET',url:`/api/tools/custom/files?${new URLSearchParams({directory,offset:String(offset)})}`});
  const first=(await list(h.dir)).json();assert.equal(first.directory,h.dir);assert.equal(first.parent,path.dirname(h.dir));
  assert.equal(first.next_offset,200);assert.ok(first.entries.some((e:any)=>e.kind==='directory'&&e.name==='Child'));
  const second=(await list(h.dir,first.next_offset)).json();assert.equal(second.next_offset,null);
  const all=[...first.entries,...second.entries];assert.equal(all.length,205);
  assert.equal(first.selected_file,null);
  for(const name of ['File 000.sh','File 202.sh','linked.sh']){
    const file=path.join(h.dir,name);
    const located=await list(file);assert.equal(located.statusCode,200,located.body);
    assert.equal(located.json().directory,h.dir);
    assert.deepEqual(located.json().selected_file,{name,path:file,kind:'file'});
    assert.deepEqual(located.json().entries,first.entries,'locating a file must not change pagination');
    assert.equal(located.json().next_offset,first.next_offset);
    assert.ok(!located.body.includes('private-contents'));
  }
  assert.ok(!first.entries.some((e:any)=>e.name==='File 202.sh'),'target exercises selection beyond page one');
  assert.equal(all.find((e:any)=>e.name==='linked.sh').kind,'file');assert.ok(!JSON.stringify(all).includes('private-contents'));
  assert.ok(all.every((e:any)=>path.isAbsolute(e.path)));
  assert.equal((await list(path.join(h.dir,'Child'))).json().entries.length,0);
  assert.equal((await list('relative')).statusCode,400);
  assert.equal((await list(h.dir,-1)).statusCode,400);
  assert.equal((await list(path.join(h.dir,'missing'))).statusCode,400);
  assert.equal((await list(path.join(h.dir,'broken'))).statusCode,400);
  const specialName="中文 工具 'quoted' #?.jar";
  await writeFile(path.join(h.dir,specialName),'private-contents');
  assert.deepEqual((await list(path.join(h.dir,specialName))).json().selected_file,
    {name:specialName,path:path.join(h.dir,specialName),kind:'file'});
});
