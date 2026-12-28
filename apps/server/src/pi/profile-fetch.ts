import {profileTLS,tlsKey,tlsOptions,type ProfileTLS} from './profile-tls.js';
import {Agent, EnvHttpProxyAgent, ProxyAgent, Socks5ProxyAgent, fetch as undiciFetch, type Dispatcher} from 'undici';
import {literalFetch, type literalBaseURL} from './literal-base-url.js';
import {normalizeProfileProxy} from './profile-policy.js';

const MAX_PROXY_AGENTS = 32;
const agents = new Map<string, Dispatcher>();

function environmentProxy(baseURL: string) {
  const env = process.env;
  const http = env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY;
  const selected = /^https:/i.test(baseURL) ? env.https_proxy || env.HTTPS_PROXY || http : http;
  if (!selected) throw new Error('服务进程没有为该模型地址设置环境代理，请填写代理地址或改用直连。');
  const address = normalizeProfileProxy(selected);
  if (!/^https?:/.test(address)) throw new Error('服务环境代理仅支持 HTTP 和 HTTPS，SOCKS5 请手动填写。');
  return address;
}

function dispatcherFor(address: string, fromEnvironment: boolean, tls: ProfileTLS, origin?:string): Dispatcher {
  const cacheKey = JSON.stringify([address,fromEnvironment,origin,tlsKey(tls)]);
  const cached = agents.get(cacheKey);
  if (cached) {
    agents.delete(cacheKey);
    agents.set(cacheKey, cached);
    return cached;
  }
  const options = tlsOptions(tls);
  const connect = options.requestTls;
  const agent = !address ? new Agent({connect}) : fromEnvironment
    ? new EnvHttpProxyAgent({httpProxy: address, httpsProxy: address, connect, ...options})
    : address.startsWith('socks5:') ? new Socks5ProxyAgent(address, options) : new ProxyAgent({uri:address, ...options});
  agents.set(cacheKey, agent);
  if (agents.size > MAX_PROXY_AGENTS) {
    const [key, oldest] = agents.entries().next().value!;
    agents.delete(key);
    // Graceful close lets requests already using the old pool finish.
    void oldest.close().catch(() => {});
  }
  return agent;
}

/** Catalogue, limits and PI requests share the same URL and proxy handling. */
export function profileFetch(
  transport: ReturnType<typeof literalBaseURL>,
  proxy?: string,
  fallback: typeof fetch = globalThis.fetch,
  settings?: ProfileTLS,
): typeof fetch {
  const selected = normalizeProfileProxy(proxy ?? '');
  const tls = profileTLS(settings,transport.sdkURL);
  const origin = Object.keys(tls).length ? new URL(transport.sdkURL).origin : undefined;
  if (!selected && !origin && !transport.changed) return fallback;
  const address = selected === 'env' ? environmentProxy(transport.sdkURL) : selected;

  // A model may outlive its cached dispatcher. Resolve it at dispatch time.
  return (async (input,init) => {
    if (origin) {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.origin !== origin) throw new Error('模型证书设置不能用于其他地址');
    }
    const dispatcher = address || origin ? dispatcherFor(address, selected === 'env', tls, origin) : undefined;
    const send = dispatcher ? ((url,options) => undiciFetch(url as Parameters<typeof undiciFetch>[0],
      {...options, dispatcher} as Parameters<typeof undiciFetch>[1])) as typeof fetch : fallback;
    // Explicit trust is confined to this origin. Never follow redirects to another origin.
    return tls.serverName || transport.changed
      ? literalFetch(transport.marker,send,dispatcher, tls.serverName)(input,init)
      : send(input,origin ? {...init,redirect:'error'} : init);
  }) as typeof fetch;
}
