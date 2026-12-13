import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import test from 'node:test';
import Fastify from 'fastify';
import ssh2 from 'ssh2';
import {WebSocket} from 'ws';
import {requireJWT,signJWT} from '../http/auth.js';
import {isSshTerminalUpgrade,registerSshRoutes} from '../http/routes/ssh.js';
import {SshSession,SshSessions} from './sessions.js';
import type {Profile,SshProfiles} from './profiles.js';

test('only a terminal WebSocket upgrade can bypass the HTTP token guard',()=>{
  const path='/api/ssh/sessions/123e4567-e89b-12d3-a456-426614174000/terminal';
  assert.equal(isSshTerminalUpgrade(path,'websocket'),true);
  assert.equal(isSshTerminalUpgrade(path,'WebSocket'),true);
  assert.equal(isSshTerminalUpgrade(path,undefined),false);
  assert.equal(isSshTerminalUpgrade(path.replace('/terminal','/files'),'websocket'),false);
  assert.equal(isSshTerminalUpgrade(path.replace('/terminal','/terminal/extra'),'websocket'),false);
  assert.equal(isSshTerminalUpgrade(path.replace('123e4567-e89b-12d3-a456-426614174000','invalid'),'websocket'),false);
});

test('terminal tickets are session-bound and single-use; downloads still require login',()=>{
  const profiles={} as SshProfiles;
  const manager=new SshSessions(profiles);
  const session=new SshSession({id:'server'} as Profile,{login:'first',tab:'tab',expiresAt:Date.now()+60_000},profiles,()=>{});
  session.status='ready';
  (manager as unknown as {sessions:Map<string,SshSession>}).sessions.set(session.id,session);
  const ticket=manager.ticket('terminal',session);
  assert.throws(()=>manager.redeem(ticket,'terminal','wrong-id'),/无效或已过期/);
  assert.throws(()=>manager.redeem(ticket,'download',session.id,'first'),/无效或已过期/);
  assert.equal(manager.redeem(ticket,'terminal',session.id).session,session);
  assert.throws(()=>manager.redeem(ticket,'terminal',session.id),/无效或已过期/);
  const download=manager.ticket('download',session,'/tmp/report');
  assert.throws(()=>manager.redeem(download,'download',session.id),/无效或已过期/);
  assert.throws(()=>manager.redeem(download,'download',session.id,'other'),/无效或已过期/);
  assert.equal(manager.redeem(download,'download',session.id,'first').path,'/tmp/report');
  manager.close();
});

test('an authenticated HTTP session attaches a terminal without a browser cookie',async t=>{
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{format:'pem',type:'pkcs1'},publicKeyEncoding:{format:'pem',type:'spki'}});
  const server=new ssh2.Server({hostKeys:[privateKey]},client=>{
    client.on('authentication',context=>context.method==='password'&&context.password==='test-password'?context.accept():context.reject(['password']));
    client.on('ready',()=>client.on('session',accept=>{
      const session=accept();
      session.on('pty',accept=>accept());
      session.on('shell',accept=>accept().write('terminal-ready\r\n'));
    }));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  let app:ReturnType<typeof Fastify>|undefined;
  let socket:WebSocket|undefined;
  t.after(async()=>{
    socket?.terminate();
    await app?.close();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const port=(server.address() as AddressInfo).port;
  const profile={id:randomUUID(),revision:randomUUID(),name:'test',host:'127.0.0.1',port,username:'root',host_key:null,auth_type:null,credential:null};
  const db={async query(sql:string){
    if(sql.startsWith('SELECT * FROM ssh_servers'))return {rows:[profile]};
    if(sql.startsWith('UPDATE ssh_servers SET host_key'))return {rowCount:1};
    throw new Error(`Unexpected query: ${sql}`);
  }} as unknown as ConstructorParameters<typeof SshProfiles>[0];
  app=Fastify();
  const key='test-http-key-with-enough-characters';
  app.decorate('db',db);
  app.decorate('dataDir','/tmp');
  app.addHook('preHandler',async(req,reply)=>{
    if(isSshTerminalUpgrade(req.url,req.headers.upgrade))return;
    await requireJWT(key)(req,reply);
  });
  await app.register(registerSshRoutes);
  const address=await app.listen({host:'127.0.0.1',port:0});
  const headers={'X-Fate-Token':signJWT(key),'X-SSH-Tab':randomUUID()};
  const opened=await app.inject({method:'POST',url:`/api/ssh/servers/${profile.id}/sessions`,headers,payload:{credential:{type:'password',password:'test-password'}}});
  assert.equal(opened.statusCode,201,opened.body);
  const id=opened.json().id as string;
  let state:{status:string;fingerprint?:string;error?:string}={status:'connecting'};
  for(let attempt=0;attempt<100&&state.status==='connecting';attempt++){
    await new Promise(resolve=>setTimeout(resolve,20));
    const reply=await app.inject({method:'GET',url:`/api/ssh/sessions/${id}`,headers});
    state=reply.json();
  }
  assert.equal(state.status,'verify_host');
  const trusted=await app.inject({method:'POST',url:`/api/ssh/sessions/${id}/trust`,headers,payload:{fingerprint:state.fingerprint}});
  assert.equal(trusted.statusCode,200,trusted.body);
  for(let attempt=0;attempt<100;attempt++){
    const reply=await app.inject({method:'GET',url:`/api/ssh/sessions/${id}`,headers});
    state=reply.json();
    if(state.status==='ready')break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(state.status,'ready',JSON.stringify(state));
  const ticketReply=await app.inject({method:'POST',url:`/api/ssh/sessions/${id}/terminal-ticket`,headers});
  assert.equal(ticketReply.statusCode,200,ticketReply.body);
  socket=new WebSocket(`${address.replace(/^http/,'ws')}/api/ssh/sessions/${id}/terminal`,
    ['fate-ssh',`ticket.${ticketReply.json().ticket}`],{origin:address});
  const received=await Promise.race([
    new Promise<string>((resolve,reject)=>{
      socket.on('message',data=>{if(data.toString().includes('attached'))resolve(data.toString());});
      socket.on('error',reject);
      socket.on('close',()=>reject(new Error('Terminal socket closed before attach')));
    }),
    new Promise<never>((_resolve,reject)=>setTimeout(()=>reject(new Error('Terminal socket timed out')),3000)),
  ]);
  assert.match(received,/attached/);
});
