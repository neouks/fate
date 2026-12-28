import {Readable} from 'node:stream';
import {randomUUID} from 'node:crypto';
import {getGlobalDispatcher, type Dispatcher} from 'undici';

/** SDK URL construction normalizes dot segments. Replace only those segments until dispatch. */
export function literalBaseURL(baseURL:string) {
  const marker=`__fate_literal_dot_${randomUUID().replaceAll('-','')}__`;
  const sdkURL=baseURL.replace(/(^|\/)\.{1,2}(?=\/|[?#]|$)/g,match=>match.replaceAll('.',marker));
  return {sdkURL,marker,changed:sdkURL!==baseURL};
}

// Readable.toWeb can enqueue a buffered Node chunk after Web cancellation.
// Pull one chunk at a time and let cancellation own the upstream teardown.
function modelResponseStream(body: Readable) {
  const chunks = body[Symbol.asyncIterator]();
  let canceled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (canceled) return;
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() {
      canceled = true;
      // Cancellation may happen before the iterator starts listening for errors.
      body.once('error', () => {});
      body.destroy();
    },
  }, {highWaterMark: 0});
}

export function literalFetch(marker:string,fallback:typeof fetch=globalThis.fetch,dispatcher?:Dispatcher,serverName?:string):typeof fetch {
  return (async (input,init) => {
    const url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
    if(!serverName&&!url.includes(marker))return fallback(input,init);
    const parsed=new URL(url);
    const path=parsed.pathname.replaceAll(marker,'.')+parsed.search;
    const request=input instanceof Request?input:undefined;
    const headers=new Headers(init?.headers??request?.headers);
    headers.set('accept-encoding','identity');
    if(serverName)headers.set('host',serverName+(parsed.port?':'+parsed.port:''));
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
    return new Response(noBody?null:modelResponseStream(response.body),
      {status:response.statusCode,headers:resultHeaders});
  }) as typeof fetch;
}
