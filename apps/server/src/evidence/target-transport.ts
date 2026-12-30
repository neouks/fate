import {fetch} from 'undici';
import {request as httpRequest,type ClientRequest,type IncomingMessage} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {targetDispatcher,upstreamAgent} from '../egress/upstream.js';

// SERIES traffic.go uses SslInsecure for test targets. Keep this scoped to
// target transport: model providers, MCP and process-wide TLS remain unchanged.
export const TARGET_TLS_OPTIONS = Object.freeze({rejectUnauthorized:false});


export function targetErrorCode(error: unknown): string {
  if (error instanceof TargetTransportError) return error.code;
  if (error instanceof Error && error.name === 'TimeoutError') return 'ETIMEDOUT';
  const cause = error instanceof Error ? error.cause : undefined;
  for (const candidate of [cause, error]) {
    if (candidate && typeof candidate === 'object' && 'code' in candidate &&
        typeof candidate.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(candidate.code)) return candidate.code;
  }
  return 'NETWORK_ERROR';
}

export class TargetTransportError extends Error {
  constructor(readonly code: string, cause: unknown) {
    super(`目标 HTTP 请求失败 (${code})；这是传输错误，不能据此认定目标不存在或端口关闭`, {cause});
  }
}

export async function targetFetch(url:string, init:{method:string;headers:Record<string,string>;body?:string;signal:AbortSignal;redirect:'manual'},proxy='') {
  // The caller's deadline covers both headers and body, including requests longer than Undici's defaults.
  const dispatcher=targetDispatcher(proxy).compose(dispatch=>(options,handler)=>dispatch({...options,headersTimeout:0,bodyTimeout:0},handler));
  try { return await fetch(url,{...init,dispatcher}); }
  catch(error){
    init.signal.throwIfAborted();
    // Codes are diagnostic; do not echo URLs, query tokens or request headers.
    throw new TargetTransportError(targetErrorCode(error),error);
  }
}

/** Keep the serialized request head and the upstream status line and header pairs. */
export function openRecordedResponse(url:URL,init:{method:string;headers:Record<string,string>;body?:Buffer;signal?:AbortSignal},proxy:string,timeoutMs=60_000){
  if(url.username||url.password)throw new Error('HTTP URL 不能包含凭据');
  const method=init.method.toUpperCase();
  if(['CONNECT','TRACE','TRACK'].includes(method))throw new Error('不支持此 HTTP 方法');
  if(init.body&&['GET','HEAD'].includes(method))throw new Error('GET/HEAD 不支持请求体');
  const secure=url.protocol==='https:';
  const agent=proxy?upstreamAgent(proxy,secure):undefined;
  const transport=secure?httpsRequest:httpRequest;
  const timeout=AbortSignal.timeout(timeoutMs);
  const signal=init.signal?AbortSignal.any([init.signal,timeout]):timeout;
  const headers={...init.headers};
  if(init.body&&!Object.keys(headers).some(name=>/^(content-length|transfer-encoding)$/i.test(name)))headers['Content-Length']=String(init.body.length);
  return new Promise<{response:IncomingMessage;request:ClientRequest;requestHead:string}>((resolve,reject)=>{
    let received=false;
    let incoming:IncomingMessage|undefined;
    let req:ClientRequest;
    const cleanup=()=>{
      signal.removeEventListener('abort',abort);
      agent?.destroy();
    };
    const abort=()=>{
      // Close both halves even if a proxy has not assigned a socket yet, or
      // the response has started but its body never reaches EOF.
      cleanup();
      incoming?.destroy();
      req.destroy();
      reject(signal.reason);
    };
    try {
      signal.throwIfAborted();
      req=transport(url,{method:init.method,headers,agent,signal,...TARGET_TLS_OPTIONS},response=>{
        received=true;
        incoming=response;
        response.once('close',cleanup);
        if(signal.aborted){abort();return;}
        // Node writes this head, including implicit fields. The store marks an
        // unavailable serialized head unverified.
        const serialized=(req as ClientRequest&{_header?:string})._header??'';
        const requestHead=serialized.split('\r\n').filter(line=>!/^proxy-(authorization|authenticate|connection):/i.test(line)).join('\r\n').replace(/(?:\r\n)+$/,'');
        resolve({response,request:req,requestHead});
      });
      req.once('error',error=>{
        cleanup();
        reject(init.signal?.aborted?init.signal.reason:new TargetTransportError(timeout.aborted?'ETIMEDOUT':targetErrorCode(error),error));
      });
      req.once('close',()=>{
        if(received)return;
        cleanup();
        reject(signal.aborted?signal.reason:new TargetTransportError('ECONNRESET',new Error('响应前连接关闭')));
      });
      signal.addEventListener('abort',abort,{once:true});
      if(signal.aborted){abort();return;}
      req.end(init.body);
    }catch(error){cleanup();reject(error);}
  });
}
