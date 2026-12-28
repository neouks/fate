import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer as httpServer} from 'node:http';
import {createServer as httpsServer} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import {registerConfigRoutes} from '../http/routes/config.js';
import {literalBaseURL} from './literal-base-url.js';
import {profileFetch} from './profile-fetch.js';
import {profileTLS,tlsDiagnostic} from './profile-tls.js';
import {buildModelSource} from './providerFromProfile.js';

test('TLS settings reject private keys, unsafe overrides, invalid hosts and non-HTTPS endpoints',()=>{
  const url='https://127.0.0.1/v1';
  for (const input of [{serverName:'*.example.com'},{serverName:'test.invalid:443'},{serverName:'127.0.0.1'},
    {ca:'-----BEGIN PRIVATE KEY-----'},{ca:'-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----'},
    {rejectUnauthorized:false},{system:'false'}]) assert.throws(()=>profileTLS(input,url));
  assert.throws(()=>profileTLS({system:true},'http://127.0.0.1'));
  assert.throws(()=>profileTLS({serverName:'other.invalid'},'https://model.invalid'));
  assert.match(tlsDiagnostic(new Error('Connection error: certificate has expired'))!,/过期/);
});

test('local HTTPS catalogue, limits and PI use scoped trust, SNI and the literal IP route',{
  skip:spawnSync('openssl',['version']).status!==0?'requires openssl':false, timeout:30000,
},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fate-model-tls-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const serverName='model.invalid';
  writeFileSync(join(dir,'req.cnf'),'[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=model.invalid\n[ext]\nsubjectAltName=DNS:model.invalid\n');
  execFileSync('openssl',['req','-config','req.cnf','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-keyout','key.pem','-out','cert.pem'],{cwd:dir,stdio:'pipe'});
  const ca=readFileSync(join(dir,'cert.pem'),'utf8');
  const requests:Array<{path?:string;host?:string;sni?:string}>=[];
  const entry={id:'fixture',max_output_tokens:2048,context_length:128000};
  const server=httpsServer({cert:ca,key:readFileSync(join(dir,'key.pem'))},(req,res)=>{
    requests.push({path:req.url,host:req.headers.host,sni:(req.socket as {servername?:string}).servername});
    res.setHeader('Content-Type','application/json');
    res.setHeader('Connection','close');
    const reply={id:'test',object:'chat.completion',created:1,model:'fixture',
      choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'ok'}}],
      usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}};
    res.end(JSON.stringify(req.method==='POST'?reply:req.url?.endsWith('/fixture')?entry:{data:[entry]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const target=server.address();assert.ok(target&&typeof target!=='string');
  const path='/literal/../v1';
  const baseURL='https://127.0.0.1:'+target.port+path;
  const tls={serverName,ca};
  const normalURL=baseURL.replace(path,'/v1');
  const normal=literalBaseURL(normalURL);
  const ordinary=profileFetch(normal,'',undefined,{ca});
  await assert.rejects(ordinary(normalURL+'/models'),e=>!!tlsDiagnostic(e)?.includes('不匹配'));
  const app=Fastify();registerConfigRoutes(app);
  t.after(()=>app.close());
  const post=async (settings:object,proxy='',endpoint='models')=>(await app.inject({
    method:'POST',url:'/api/llm/'+endpoint,payload:{base_url:baseURL,model:entry.id,proxy,tls:settings},
  })).json();
  assert.match((await post({})).error,/不受信任/);
  assert.match((await post({ca})).error,/不匹配/);
  assert.equal(requests.length,0);
  assert.deepEqual((await post(tls)).models,['fixture']);
  assert.deepEqual(requests[0],{host:serverName+':'+target.port,path:path+'/models',sni:serverName});
  assert.equal((await post(tls,'','model-output-limit')).max_tokens,2048);
  assert.equal((await post({ca},'','model-output-limit')).ok,false);
  const transport=literalBaseURL(baseURL);
  await assert.rejects(profileFetch(transport,'',undefined,tls)('https://other.invalid'),/其他地址/);
  const proxy=httpServer();
  const tunnels:string[]=[];
  proxy.on('connect',(req,socket)=>{
    tunnels.push(req.url!);
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    server.emit('connection',socket);
  });
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  t.after(()=>proxy.close());
  const addr=proxy.address();assert.ok(addr&&typeof addr!=='string');
  const proxyURL='http://127.0.0.1:'+addr.port;
  assert.deepEqual((await post(tls,proxyURL)).models,['fixture']);
  assert.deepEqual(tunnels,['127.0.0.1:'+target.port]);
  const prev={...process.env};
  try {
    delete process.env.https_proxy;
    delete process.env.no_proxy;
    process.env.HTTPS_PROXY=proxyURL;
    process.env.NO_PROXY='';
    assert.deepEqual((await post({...tls,system:true},'env')).models,['fixture']);
    assert.equal(tunnels.length,2);
    process.env.NO_PROXY='127.0.0.1';
    assert.deepEqual((await post({...tls,system:true},'env')).models,['fixture']);
    assert.equal(tunnels.length,2);
  } finally {
    for (const key of ['https_proxy','no_proxy','HTTPS_PROXY','NO_PROXY']) {
      if (prev[key]===undefined) delete process.env[key]; else process.env[key]=prev[key];
    }
  }
  const run=async (settings:object,base=baseURL)=>{
    const src=await buildModelSource({id:1,name:'fixture',model:'fixture',apiKey:'local-test',
      baseURL:base,format:'openai',streaming:false,tls:settings,maxTokens:0,contextWindowK:0});
    return src.modelRuntime.completeSimple(src.model,{messages:[{role:'user',content:'ping',timestamp:0}]},
      {signal:AbortSignal.timeout(4000)});
  };
  const answer=await run(tls);
  assert.equal(answer.stopReason,'stop',answer.errorMessage);
  assert.equal(requests.at(-1)?.path,path+'/chat/completions');
  assert.match((await run({})).errorMessage??'',/不受信任/);
  assert.match((await run({},normalURL)).errorMessage??'',/不受信任/);
  assert.equal((await run(tls,normalURL)).stopReason,'stop');
  assert.equal(requests.at(-1)?.path,'/v1/chat/completions');
  assert.match((await post({serverName:'wrong.invalid',ca})).error,/不匹配/);
  assert.match((await post({})).error,/不受信任/);
});
