import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,renameSync,unlinkSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {spawn} from 'node:child_process';
import {acquireDeploymentLock} from './deployment-lock.mjs';
import {runCommand} from './process-runner.mjs';
import {publishBuild,recoverBuild,recoverWebOutput,stageWebOutput} from './build-transaction.mjs';
import {prepareWorkspace} from './workspace.mjs';
function fixture(t){const dir=mkdtempSync(path.join(tmpdir(),'fate deployment '));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;}
function file(dir,name,text){const out=path.join(dir,name);mkdirSync(path.dirname(out),{recursive:true});writeFileSync(out,text);return out;}

test('deployment lock rejects concurrent owners and recovers a dead owner',async t=>{
 const home=fixture(t);const release=acquireDeploymentLock(home);
 assert.throws(()=>acquireDeploymentLock(home),/已有本地部署/);release();
 const child=spawn(process.execPath,['-e','process.exit(0)']);await new Promise(resolve=>child.once('close',resolve));
 file(home,'.local-deployment.lock',JSON.stringify({pid:child.pid,token:'old'}));
 const recovered=acquireDeploymentLock(home);recovered();assert.ok(!existsSync(path.join(home,'.local-deployment.lock')));
});

test('failed or interrupted frontend export leaves live output intact and restores its link',async t=>{
 const home=fixture(t),root=path.join(home,'source'),env={FATE_HOME:path.join(home,'user')};mkdirSync(path.join(root,'web'),{recursive:true});
 prepareWorkspace(root,env);file(env.FATE_HOME,'build/web/out/index.html','old');
 const source=path.join(root,'web/out'),stage=path.join(home,'new-web');
 await assert.rejects(stageWebOutput(root,env.FATE_HOME,stage,async()=>{
  unlinkSync(source);file(root,'web/out/index.html','partial');throw new Error('compile failed');
 }),/compile failed/);
 assert.equal(readFileSync(path.join(source,'index.html'),'utf8'),'old');assert.ok(lstatSync(source).isSymbolicLink());
 await stageWebOutput(root,env.FATE_HOME,stage,async()=>{file(stage,'index.html','new');mkdirSync(path.join(stage,'_next'));});
 assert.equal(readFileSync(path.join(source,'index.html'),'utf8'),'old');
 assert.equal(readFileSync(path.join(stage,'index.html'),'utf8'),'new');
 unlinkSync(source);file(root,'web/out/index.html','interrupted');
 file(env.FATE_HOME,'build/.web-staging.json',JSON.stringify({source,live:path.join(env.FATE_HOME,'build/web/out')}));
 recoverWebOutput(root,env.FATE_HOME);assert.equal(readFileSync(path.join(source,'index.html'),'utf8'),'old');
});

test('two-part publish validates before mutation and recovers a partially committed swap',t=>{
 const home=fixture(t);file(home,'build/server/dist/version','old-server');file(home,'build/web/out/version','old-web');
 const server=path.join(home,'new-server'),web=path.join(home,'new-web');file(server,'version','new-server');
 assert.throws(()=>publishBuild(home,server,web),/缺少完整/);
 assert.equal(readFileSync(path.join(home,'build/server/dist/version'),'utf8'),'old-server');
 const items=[['server','dist',server],['web','out',web]].map(([kind,name,stage])=>{
  const target=path.join(home,'build',kind,name);return {kind,name,stage,target,backup:target+'.previous',existed:true};
 });
 file(home,'build/.publish.json',JSON.stringify({items,committed:false}));
 renameSync(items[0].target,items[0].backup);renameSync(server,items[0].target);
 recoverBuild(home);
 assert.equal(readFileSync(path.join(items[0].target,'version'),'utf8'),'old-server');
 assert.equal(readFileSync(path.join(items[1].target,'version'),'utf8'),'old-web');
 file(server,'version','new-server');file(web,'version','new-web');publishBuild(home,server,web);
 assert.equal(readFileSync(path.join(items[0].target,'version'),'utf8'),'new-server');
 assert.equal(readFileSync(path.join(items[1].target,'version'),'utf8'),'new-web');
 assert.ok(!existsSync(path.join(home,'build/.publish.json')));
});

test('command timeout and Ctrl+C stop the child rather than leave an installation running',async()=>{
 await assert.rejects(runCommand(process.execPath,['-e','setInterval(()=>{},1000)'],process.cwd(),{},'fixture',
  {timeoutMs:200,graceMs:100,stdio:'ignore'}),error=>error.code==='ETIMEDOUT');
 const running=runCommand(process.execPath,['-e','setInterval(()=>{},1000)'],process.cwd(),{},'fixture',
  {timeoutMs:5000,graceMs:100,stdio:'ignore'});
 setTimeout(()=>process.emit('SIGINT'),100);
 await assert.rejects(running,error=>error.code==='ABORT_ERR');
});
