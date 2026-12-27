import {ProxyAgent, Socks5ProxyAgent, fetch as undiciFetch, type Dispatcher} from 'undici';
import {literalFetch, type literalBaseURL} from './literal-base-url.js';
import {normalizeProfileProxy} from './profile-policy.js';

const MAX_PROXY_AGENTS = 32;
const agents = new Map<string, Dispatcher>();

function dispatcherFor(address: string): Dispatcher {
  const cached = agents.get(address);
  if (cached) {
    agents.delete(address);
    agents.set(address, cached);
    return cached;
  }
  const agent = address.startsWith('socks5:') ? new Socks5ProxyAgent(address) : new ProxyAgent(address);
  agents.set(address, agent);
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
): typeof fetch {
  const address = normalizeProfileProxy(proxy ?? '');
  if (!address) return transport.changed ? literalFetch(transport.marker, fallback) : fallback;

  // A model may outlive its cached dispatcher. Resolve it at dispatch time.
  return ((input, init) => {
    const dispatcher = dispatcherFor(address);
    const send = ((url, options) => undiciFetch(url as Parameters<typeof undiciFetch>[0],
      {...options, dispatcher} as Parameters<typeof undiciFetch>[1])) as typeof fetch;
    return transport.changed
      ? literalFetch(transport.marker, send, dispatcher)(input, init)
      : send(input, init);
  }) as typeof fetch;
}
