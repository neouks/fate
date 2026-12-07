import {Readable} from 'node:stream';
import {randomUUID} from 'node:crypto';
import {getGlobalDispatcher, type Dispatcher} from 'undici';

/** SDK URL construction normalizes dot segments. Replace only those segments until dispatch. */
export function literalBaseURL(baseURL:string) {
  const marker=`__fate_literal_dot_${randomUUID().replaceAll('-','')}__`;
  const sdkURL=baseURL.replace(/(^|\/)\.{1,2}(?=\/|[?#]|$)/g,match=>match.replaceAll('.',marker));
  return {sdkURL,marker,changed:sdkURL!==baseURL};
}

export function literalFetch(marker:string,fallback:typeof fetch=globalThis.fetch,dispatcher?:Dispatcher):typeof fetch {
  return (async (input,init) => {
    const url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
    if(!url.includes(marker))return fallback(input,init);
    const parsed=new URL(url);
    const path=parsed.pathname.replaceAll(marker,'.')+parsed.search;
    const request=input instanceof Request?input:undefined;
    const headers=new Headers(init?.headers??request?.headers);
    const rawBody=init?.body??request?.body;
    const body=rawBody instanceof ReadableStream
      ? Readable.fromWeb(rawBody as import('node:stream/web').ReadableStream)
      : rawBody as string|Buffer|Uint8Array|null|undefined;
    const response=await (dispatcher??getGlobalDispatcher()).request({
      origin:parsed.origin,path,method:(init?.method??request?.method??'GET').toUpperCase() as Dispatcher.HttpMethod,
      headers:Object.fromEntries(headers),body,signal:init?.signal??request?.signal,
    });
    const resultHeaders=new Headers();
    for(const [key,value] of Object.entries(response.headers)) {
      if(Array.isArray(value))for(const item of value)resultHeaders.append(key,item);
      else if(value!==undefined)resultHeaders.set(key,String(value));
    }
    const noBody=[204,205,304].includes(response.statusCode);
    if(noBody)response.body.resume();
    return new Response(noBody?null:Readable.toWeb(response.body) as ReadableStream,
      {status:response.statusCode,headers:resultHeaders});
  }) as typeof fetch;
}
