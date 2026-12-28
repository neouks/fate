import {profileTLS,tlsKey,tlsOptions,type ProfileTLS} from './profile-tls.js';
import {Agent, ProxyAgent, Socks5ProxyAgent, fetch as undiciFetch, type Dispatcher} from 'undici';
import {literalFetch, type literalBaseURL} from './literal-base-url.js';
import {normalizeProfileProxy} from './profile-policy.js';

const MAX_PROXY_AGENTS = 32;
const agents = new Map<string, Dispatcher>();

function dispatcherFor(address: string, tls: ProfileTLS, origin?:string): Dispatcher {
  const cacheKey = JSON.stringify([address,origin,tlsKey(tls)]);
  const cached = agents.get(cacheKey);
  if (cached) {
    agents.delete(cacheKey);
    agents.set(cacheKey, cached);
    return cached;
  }
  const options = tlsOptions(tls);
  const connect = options.requestTls;
  const agent = !address ? new Agent({connect}) : address.startsWith('socks5:') ? new Socks5ProxyAgent(address, options) : new ProxyAgent({uri:address, ...options});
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
  const address = normalizeProfileProxy(proxy ?? '');
  const tls = profileTLS(settings,transport.sdkURL);
  const origin = Object.keys(tls).length ? new URL(transport.sdkURL).origin : undefined;
  if (!address && !origin && !transport.changed) return fallback;

  // A model may outlive its cached dispatcher. Resolve it at dispatch time.
  return (async (input,init) => {
    if (origin) {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.origin !== origin) throw new Error('模型证书设置不能用于其他地址');
    }
    const dispatcher = address || origin ? dispatcherFor(address, tls, origin) : undefined;
    const send = dispatcher ? ((url,options) => undiciFetch(url as Parameters<typeof undiciFetch>[0],
      {...options, dispatcher} as Parameters<typeof undiciFetch>[1])) as typeof fetch : fallback;
    // Explicit trust is confined to this origin. Never follow redirects to another origin.
    return tls.serverName || transport.changed
      ? literalFetch(transport.marker,send,dispatcher, tls.serverName)(input,init)
      : send(input,origin ? {...init,redirect:'error'} : init);
  }) as typeof fetch;
}
