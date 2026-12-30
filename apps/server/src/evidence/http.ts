import {targetProxy} from '../egress/upstream.js';
import {brotliDecompressSync,gunzipSync,inflateSync} from 'node:zlib';
import type {ToolRunContext} from '../tools/context.js';
import {recordExchange,trafficRefs} from './store.js';
import {openRecordedResponse,targetErrorCode} from './target-transport.js';
import {captureBody,MAX_CAPTURE_BYTES,recordedHead,validPacketHead} from './packets.js';
import {ToolResultError} from '../tools/errors.js';
import {validateToolArguments} from '@earendil-works/pi-ai';
export interface EvidenceRequestInput {url:string;method?:string;headers?:Record<string,string>;body?:string;follow_redirects?:boolean;}
export const HTTP_REQUEST_SCHEMA={type:'object',additionalProperties:false,
 description:'HTTP/HTTPS 请求，固定 60 秒时限；不支持 timeout_ms 等额外参数。',
 properties:{url:{type:'string',format:'uri',pattern:'^[Hh][Tt][Tt][Pp][Ss]?://[^/?#\\s]+',description:'完整 HTTP/HTTPS URL'},method:{type:'string',pattern:"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$"},headers:{type:'object',additionalProperties:{type:'string'}},body:{type:'string'},follow_redirects:{type:'boolean',description:'默认 true；false 仅读首跳并返回 redirect_location'}},required:['url']};
function responsePreview(bytes:Buffer,encoding:string|undefined){
 const options={maxOutputLength:MAX_CAPTURE_BYTES};
 let decoded:Buffer;
 try{
  switch(encoding?.trim().toLowerCase()){
   case 'gzip':case 'x-gzip':decoded=gunzipSync(bytes,options);break;
   case 'deflate':decoded=inflateSync(bytes,options);break;
   case 'br':decoded=brotliDecompressSync(bytes,options);break;
   case undefined:case '':case 'identity':decoded=bytes;break;
   default:return {body:'',preview_available:false,preview_truncated:false};
  }
 }catch{return {body:'',preview_available:false,preview_truncated:false};}
 if(decoded.includes(0))return {body:'',preview_available:false,preview_truncated:false};
 const preview=decoded.toString('utf8',0,Math.min(decoded.length,16000));
 let body=preview;
 while(Buffer.byteLength(JSON.stringify(body))>16000)body=body.slice(0,Math.floor(body.length/2));
 return {body,preview_available:true,preview_truncated:decoded.length>16000||body.length<preview.length};
}

export async function evidenceRequest(ctx:ToolRunContext,input:EvidenceRequestInput,signal?:AbortSignal,check?:(input:Record<string,unknown>)=>Promise<void>,timeoutMs?:number){
 if(!Number.isSafeInteger(ctx.taskID)||ctx.taskID<=0)throw new Error('必须先绑定任务才能保存 HTTP 流量');
 input=validateToolArguments({name:'http_request',description:'',parameters:HTTP_REQUEST_SCHEMA},
  {type:'toolCall',id:'validation',name:'http_request',arguments:input as unknown as Parameters<typeof validateToolArguments>[1]['arguments']}) as EvidenceRequestInput;
 let url=input.url,method=input.method??'GET',body=input.body;
 const headers={...input.headers};
 const trafficIDs:string[]=[];
 let lastResponse:{status:number;traffic_id:string;origin:string}|undefined;
 for(let redirect=0;redirect<6;redirect++){
  signal?.throwIfAborted();
  const target=new URL(url);if(!['http:','https:'].includes(target.protocol))throw new Error('仅支持 HTTP/HTTPS');
  const host=target.hostname.replace(/^\[|\]$/g,''),port=Number(target.port)||(target.protocol==='https:'?443:80);
  if(ctx.networkTargets!==undefined&&!ctx.networkTargets.some(t=>t.host.replace(/^\[|\]$/g,'')===host.toLowerCase()&&(t.port===null||t.port===port)))throw new Error('请求或重定向超出本次定向复测范围');
  await ctx.hooks.assertOwnership?.(ctx.db);
  await check?.({url,method,headers,body});
  let exchange:Awaited<ReturnType<typeof openRecordedResponse>>|undefined;
  const capture=captureBody(),requestCapture=captureBody(),requestBody=body===undefined?undefined:Buffer.from(body);
  if(requestBody)requestCapture.append(requestBody);
  async function save(opened:Awaited<ReturnType<typeof openRecordedResponse>>,finished:boolean){
   const {response,request,requestHead}=opened;
   const bytes=capture.bytes(),status=response.statusCode??0;
   const respHead=recordedHead('HTTP/'+response.httpVersion+' '+status+' '+(response.statusMessage??''),response.rawHeaders);
   const responseState=response.rawTrailers.length||!validPacketHead(respHead,'response')?'unverified':capture.state(finished&&response.complete);
   const requestState=validPacketHead(requestHead,'request')?requestCapture.state(request.writableFinished):'unverified';
   const trafficID=await ctx.db.transaction(async tx=>{
    await ctx.hooks.assertOwnership?.(tx);
    return recordExchange(tx,{taskID:ctx.taskID,intentID:ctx.intentID,url,method:request.method,status,source:'http_request',requestState,responseState,
     contentType:response.headers['content-type']??'',request:requestCapture.bytes(),response:bytes,
     reqHead:requestHead,respHead});
   });
   return {trafficID,bytes,status,requestState,responseState};
  }
  try {
   exchange=await openRecordedResponse(target,{method,headers,body:requestBody,signal},await targetProxy(ctx.db),timeoutMs);
   for await(const chunk of exchange.response){
    capture.append(chunk);
    if(capture.state(true)==='truncated')break;
   }
  } catch(error) {
   if(signal?.aborted && !(signal.reason instanceof Error && signal.reason.name==='TimeoutError'))signal.throwIfAborted();
   const response=exchange?.response;
   const partial=exchange?await save(exchange,false):undefined;
   const code=targetErrorCode(error),phase=response?'response_body':'request';
   const prior=lastResponse?'此前已保存 '+trafficIDs.length+' 条流量；':'';
   const note=partial?'当前跳已保存已收到的部分报文；':'当前跳未保存响应报文；';
   throw new ToolResultError('目标 HTTP 第 '+(redirect+1)+' 跳（'+target.origin+'，端口 '+port+'）'+(response?'读取响应正文':'请求')+
    '失败 ('+code+')；'+prior+note+'这是传输错误，不能据此认定原始目标不存在或端口关闭',{
    error_code:code,failure_phase:phase,request_hop:redirect+1,failed_origin:target.origin,failed_port:port,
    redirect_traffic_ids:[...trafficIDs],...(lastResponse?{last_response:lastResponse}:{}),
    ...(partial?{traffic_id:partial.trafficID,...trafficRefs(partial.trafficID),response_status:partial.status,stored_body_truncated:true}:{}),
   },{cause:error});
  }
  const {response}=exchange;
  const {trafficID,bytes,status,requestState,responseState}=await save(exchange,true);
  trafficIDs.push(trafficID);
  lastResponse={status,traffic_id:trafficID,origin:target.origin};
  const location=response.headers.location;
  if(input.follow_redirects!==false&&[301,302,303,307,308].includes(status)&&location){
   const next=new URL(location,url);if(next.origin!==target.origin)for(const key of Object.keys(headers))if(['authorization','cookie','proxy-authorization'].includes(key.toLowerCase()))delete headers[key];
   if(status===303||([301,302].includes(status)&&method.toUpperCase()==='POST')){
    if(method.toUpperCase()!=='HEAD')method='GET';
    body=undefined;
    for(const key of Object.keys(headers))if(/^(content-length|content-type|transfer-encoding)$/i.test(key))delete headers[key];
   }
   url=next.href;continue;
  }
  const truncated=responseState==='truncated',preview=responsePreview(bytes,response.headers['content-encoding']);
  return {status,traffic_id:trafficID,...trafficRefs(trafficID),redirect_traffic_ids:trafficIDs.slice(0,-1),...(location?{redirect_location:location}:{}),...preview,total_bytes:bytes.length,truncated:truncated||preview.preview_truncated,stored_body_truncated:truncated,request_state:requestState,response_state:responseState};
 }
 throw new Error('HTTP 重定向次数超限');
}
