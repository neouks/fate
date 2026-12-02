import http from 'node:http';
import type {FastifyInstance} from 'fastify';
import {extractToken,requireJWT} from '../auth.js';
import {PiWebService} from '../../pi/web-service.js';

const mount='/pi-web';
const matches=(pathname:string)=>pathname===mount||pathname.startsWith(mount+'/');
const allowedRequestHeaders=['accept','accept-language','content-type','content-length','last-event-id','range','if-range','if-none-match','if-modified-since','rsc','next-router-state-tree','next-router-prefetch','next-url'];
const excludedResponseHeaders=new Set(['connection','keep-alive','transfer-encoding','upgrade','set-cookie','service-worker-allowed']);

export function registerPiWeb(app:FastifyInstance,jwtKey:string,frontendURL?:string){
  const service=new PiWebService();
  const frontendOrigin=frontendURL?new URL(frontendURL).origin:undefined;
  const auth=requireJWT(jwtKey);
  const streams=new Set<http.ClientRequest>();
  app.addHook('preClose',async()=>{for(const stream of streams)stream.destroy();await service.close();});
  // A raw-stream proxy preserves uploads, SSE, downloads and Next RSC without
  // passing them through FATE's JSON parser or its task execution pipeline.
  app.addHook('onRequest',(req,reply,done)=>{
    if(!matches(req.url.split('?')[0]!))return done();
    void (async()=>{
      const origin=req.headers.origin;
      if(req.headers['sec-fetch-site']==='cross-site'||origin&&(()=>{try{return new URL(origin).host!==req.headers.host&&origin!==frontendOrigin;}catch{return true;}})()){
        await reply.code(403).send({error:'pi-web 只允许同源访问'});return;
      }
      await auth(req,reply);if(reply.sent)return;
      const connection=await service.ensure();if(reply.raw.destroyed)return;
      const headers: http.OutgoingHttpHeaders={};
      for(const key of allowedRequestHeaders)if(req.headers[key]!==undefined)headers[key]=req.headers[key];
      const target=new URL(connection.origin);
      headers.host=target.host;headers.origin=connection.origin;headers.cookie=connection.cookie;
      headers['sec-fetch-site']='same-origin';
      let responseStarted=false;
      const upstream=http.request(target,{path:req.url,method:req.method,headers},response=>{
        responseStarted=true;
        if(reply.raw.destroyed){response.destroy();return;}
        const output=Object.fromEntries(Object.entries(response.headers).filter(([key])=>!excludedResponseHeaders.has(key)));
        // All PI files/data require fresh FATE auth even when the browser has
        // cached public assets. A service worker is confined to this sub-app.
        output['cache-control']='private, no-store';
        if(req.url.split('?')[0]===mount+'/sw.js')output['service-worker-allowed']=mount+'/';
        if(typeof output.location==='string'){
          const next=new URL(output.location,connection.origin);
          if(next.origin===connection.origin&&matches(next.pathname))output.location=next.pathname+next.search+next.hash;
        }
        reply.code(response.statusCode??502).headers(output).send(response);
      });
      streams.add(upstream);
      // Stop live streams when the platform login expires, not only on reconnect.
      const token=extractToken(req),claims=JSON.parse(Buffer.from(token.split('.')[1]!,'base64url').toString()) as {exp:number};
      const expiry=setTimeout(()=>upstream.destroy(),Math.min(2**31-1,Math.max(0,claims.exp*1000-Date.now()))).unref();
      const cancel=()=>upstream.destroy();
      req.raw.once('aborted',cancel);reply.raw.once('close',cancel);
      upstream.once('close',()=>{streams.delete(upstream);clearTimeout(expiry);req.raw.off('aborted',cancel);reply.raw.off('close',cancel);});
      upstream.once('error',()=>{if(!responseStarted&&!reply.sent&&!reply.raw.destroyed)reply.code(502).send({error:'pi-web 连接已中断，请刷新重试'});});
      // Headers must arrive promptly; established event streams have no timeout.
      const timer=setTimeout(()=>{if(!responseStarted)upstream.destroy();},60000).unref();
      upstream.once('response',()=>clearTimeout(timer));upstream.once('close',()=>clearTimeout(timer));
      req.raw.pipe(upstream);
    })().catch(error=>{if(!reply.sent&&!reply.raw.destroyed)reply.code(503).send({error:error instanceof Error?error.message:'pi-web 暂不可用'});});
  });
}
