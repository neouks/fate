import {targetProxy,upstreamAgent} from './upstream.js';
import {mkdir,chmod} from 'node:fs/promises';
import {Proxy} from 'http-mitm-proxy';
import type {IContext} from 'http-mitm-proxy/dist/lib/types.js';
import type {IncomingHttpHeaders} from 'node:http';
import path from 'node:path';
import type {Database} from '../db/index.js';
import {authorizeTaskRequest} from './gateway.js';
import {parseAndVerify} from './credentials.js';
import {recordExchange} from '../evidence/store.js';
import {captureBody,recordedHead} from '../evidence/packets.js';
import type {EgressGateway} from './index.js';
import {TARGET_TLS_OPTIONS} from '../evidence/target-transport.js';
function clean(headers:IncomingHttpHeaders){
 const result={...headers};
 for(const name of ['proxy-authorization','proxy-authenticate','proxy-connection'])delete result[name];
 return result;
}
export async function startRecordingGateway(db:Database,host:string,port:number,dataDir:string):Promise<EgressGateway>{
 const proxy=new Proxy(),caDir=path.join(dataDir,'proxy-ca');
 await mkdir(caDir,{recursive:true,mode:0o700});
 if(process.platform!=='win32')await chmod(caDir,0o700);
 const pending=new Set<Promise<unknown>>();
 const captures=new WeakMap<IContext,()=>Promise<unknown>>();
 proxy.onError(ctx=>{if(ctx)void captures.get(ctx)?.().catch(()=>{});});
 proxy.onConnect((req,socket,_head,callback)=>{
  void (async()=>{
   const scope=parseAndVerify(req.headers['proxy-authorization']);
   const target=new URL(`https://${req.url}`);
   if(scope.tagged)await authorizeTaskRequest(db,scope.taskID,target.hostname,Number(target.port)||443,scope.scope);
   callback();
  })().catch(()=>socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n目标未获授权'));
 });
 proxy.onRequest((ctx,callback)=>{
  void (async()=>{
   const req=ctx.clientToProxyRequest;
   const scope=parseAndVerify(req.headers['proxy-authorization']??ctx.connectRequest?.headers['proxy-authorization']);
   const url=new URL(req.url??'/',`${ctx.isSSL?'https':'http'}://${req.headers.host}`);
   if(!['http:','https:'].includes(url.protocol))throw new Error('unsupported protocol');
   if(scope.tagged)await authorizeTaskRequest(db,scope.taskID,url.hostname,Number(url.port)||(url.protocol==='https:'?443:80),scope.scope);
   if(ctx.proxyToServerRequestOptions){
    Object.assign(ctx.proxyToServerRequestOptions,TARGET_TLS_OPTIONS);
    const upstream=await targetProxy(db);if(upstream){const agent=upstreamAgent(upstream,ctx.isSSL);ctx.proxyToServerRequestOptions.agent=agent;ctx.proxyToClientResponse.once('close',()=>agent.destroy());}
    ctx.proxyToServerRequestOptions.headers=Object.fromEntries(Object.entries(clean(req.headers)).filter(([,v])=>v!==undefined).map(([k,v])=>[k,Array.isArray(v)?v.join(', '):String(v)]));
   }
   // Only tagged traffic has a trustworthy task attribution. Read recording switch per request.
   if(scope.tagged&&await db.platform().getBool('traffic_capture',false)){
    const request=captureBody(),response=captureBody();
    const method=req.method??'GET';
    const reqHead=recordedHead(`${method} ${req.url??'/'} HTTP/${req.httpVersion}`,req.rawHeaders);
    const intent= /^worker:(\d+)(?::.+)?$/.exec(scope.scope);
    let requestEnded=false,responseEnded=false,work:Promise<unknown>|undefined;
    ctx.onRequestData((_c,chunk,next)=>{request.append(chunk);next(null,chunk);});
    ctx.onRequestEnd((_c,next)=>{requestEnded=true;next();});
    ctx.onResponseData((_c,chunk,next)=>{response.append(chunk);next(null,chunk);});
    const persist=()=>{
     if(work)return work;
     const upstream=ctx.serverToProxyResponse;
     work=recordExchange(db,{taskID:scope.taskID,intentID:intent?Number(intent[1]):undefined,
      url:url.toString(),method,status:upstream?.statusCode??0,source:'proxy',
      reqHead,respHead:upstream?recordedHead(`HTTP/${upstream.httpVersion} ${upstream.statusCode} ${upstream.statusMessage??''}`,upstream.rawHeaders):'',
      contentType:String(upstream?.headers['content-type']??''),request:request.bytes(),response:response.bytes(),
      requestState:req.rawTrailers.length?'unverified':request.state(requestEnded&&req.complete),
      responseState:upstream?.rawTrailers.length?'unverified':response.state(responseEnded&&upstream?.complete===true)});
     pending.add(work);void work.catch(()=>{}).finally(()=>pending.delete(work!));
     return work;
    };
    captures.set(ctx,persist);
    ctx.onResponseEnd((_c,next)=>{
     responseEnded=true;
     void persist().then(()=>next(),()=>next(new Error('流量证据保存失败')));
    });
   }
   callback();
  })().catch(()=>{ctx.proxyToClientResponse.writeHead(403,{'content-type':'text/plain; charset=utf-8'});ctx.proxyToClientResponse.end('请求未获授权或无法记录');});
 });
 await new Promise<void>((resolve,reject)=>proxy.listen({host,port,sslCaDir:caDir,keepAlive:false,timeout:60000},e=>e?reject(e):resolve()));
 if(process.platform!=='win32')await chmod(path.join(caDir,'keys','ca.private.key'),0o600);
 const server=proxy.httpServer!;const address=server.address();
 const actualPort=typeof address==='object'&&address?address.port:port;
 const clientHost=host==='0.0.0.0'||host==='::'?'127.0.0.1':host;
 return {server,addr:`${clientHost}:${actualPort}`,caFile:path.join(caDir,'certs','ca.pem'),proxyURL:()=>`http://${clientHost}:${actualPort}/`,
  async close(){server.closeAllConnections();proxy.close();await Promise.allSettled([...pending]);}};
}
