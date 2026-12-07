import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test from 'node:test';
import {PlatformStore} from '../db/platform.js';
import type {Database} from '../db/index.js';
import {detectModelOutputLimit} from './model-output-limit.js';
import {testProfileConnection} from './providerFromProfile.js';

test('preserves a configured Base URL when saving a profile', async () => {
  const input='  https://example.test/v1/oneapi/proxy/4/../../../v1/  ';
  let saved:unknown;
  const db={query:async (_sql:string,params:unknown[])=>{
    saved=params[2];
    return {rows:[{id:'1'}]};
  }} as unknown as Database;
  await new PlatformStore(db).saveProfile({name:'test',format:'openai',model:'local',baseURL:input,apiKey:'test'});
  assert.equal(saved,input);
});

test('model requests and metadata retain literal dot segments without adding /v1', async t => {
  const requests:string[]=[];
  const completionBodies:Record<string,unknown>[]=[];
  const server=createServer(async (req,res) => {
    requests.push(req.url??'');
    const body:string[]=[];
    for await (const chunk of req) body.push(String(chunk));
    if(req.url?.endsWith('/models/local')) {
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({id:'local',max_output_tokens:8192}));
      return;
    }
    if(req.url?.endsWith('/chat/completions')) {
      const completionBody=JSON.parse(body.join('')) as Record<string,unknown>;
      completionBodies.push(completionBody);
      if(completionBody.stream===true){
        res.setHeader('content-type','text/event-stream');
        res.end(`data: ${JSON.stringify({id:'local',object:'chat.completion.chunk',created:0,model:'local',
          choices:[{index:0,delta:{role:'assistant',content:'{"status":"ok"}'},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({id:'local',object:'chat.completion',created:0,model:'local',
        choices:[{index:0,message:{role:'assistant',content:'{"status":"ok"}'},finish_reason:'stop'}]}));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const baseURL=`http://127.0.0.1:${address.port}/v1/oneapi/proxy/4/../../../v1`;
  const profile={id:0,name:'local',model:'local',baseURL,apiKey:'test',format:'openai',
    contextWindowK:8,maxTokens:0,streaming:false};
  const connection=await testProfileConnection(profile);
  assert.equal(connection.ok,true,connection.error);
  const streaming=await testProfileConnection({...profile,streaming:true});
  assert.equal(streaming.ok,true,streaming.error);
  assert.deepEqual(completionBodies.map(body=>body.stream),[false,true]);
  assert.ok(completionBodies.every(body=>body.model==='local'));
  const limit=await detectModelOutputLimit({model:'local',baseURL,apiKey:'test',format:'openai'});
  assert.equal(limit.max_tokens,8192);
  assert.deepEqual(requests,[
    '/v1/oneapi/proxy/4/../../../v1/chat/completions',
    '/v1/oneapi/proxy/4/../../../v1/chat/completions',
    '/v1/oneapi/proxy/4/../../../v1/models/local',
  ]);
});

test('connection test identifies a gateway that only accepts non-streaming completions', async t => {
  const streams:boolean[]=[];
  const server=createServer(async(req,res)=>{
    if(!req.url?.endsWith('/chat/completions')){res.writeHead(404).end();return;}
    const chunks:string[]=[];
    for await(const chunk of req)chunks.push(String(chunk));
    const body=JSON.parse(chunks.join('')) as {stream:boolean};
    streams.push(body.stream);
    res.setHeader('content-type','application/json');
    if(body.stream){
      res.writeHead(500).end(JSON.stringify({message:"invalid character 'd' looking for beginning of value",code:'unmarshal_response_body_failed'}));
      return;
    }
    res.end(JSON.stringify({id:'local',object:'chat.completion',created:0,model:'deepseek-flash',
      choices:[{index:0,message:{role:'assistant',content:'{"status":"ok"}'},finish_reason:'stop'}]}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const result=await testProfileConnection({id:0,name:'local',model:'deepseek-flash',
    baseURL:`http://127.0.0.1:${address.port}/v1/oneapi/proxy/4/../../../../v1`,
    apiKey:'test',format:'openai',contextWindowK:8,maxTokens:0,streaming:true});
  assert.equal(result.ok,false);
  assert.match(result.error??'',/非流式请求成功.*关闭「流式输出」/);
  assert.deepEqual(streams,[true,false]);
});
