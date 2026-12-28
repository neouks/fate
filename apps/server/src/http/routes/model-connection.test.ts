import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import test from 'node:test';
import Fastify from 'fastify';
import {describeModelError} from '../../pi/providerFromProfile.js';
import {registerConfigRoutes} from './config.js';

test('listing models exposes the DNS cause that fetch wraps, and matches PI diagnostics', async t => {
  const app = Fastify();
  registerConfigRoutes(app);
  t.after(() => app.close());
  const cause = Object.assign(new Error('getaddrinfo ENOTFOUND model.invalid'), {
    code: 'ENOTFOUND', hostname: 'model.invalid',
  });
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed', {cause}); });
  const response = await app.inject({method: 'POST', url: '/api/llm/models',
    payload: {base_url: 'https://model.invalid/v1', api_key: 'fixture-secret'}});
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /域名.*model\.invalid.*ENOTFOUND/);
  assert.doesNotMatch(body.error, /fixture-secret/);
  assert.equal(body.error, describeModelError(new Error('Connection error: ' + cause.message), ''));
});

test('model catalogue uses the opted-in service proxy and honours NO_PROXY and manual addresses', async t => {
  const app = Fastify();
  registerConfigRoutes(app);
  t.after(() => app.close());
  const keys = ['http_proxy','HTTP_PROXY','all_proxy','ALL_PROXY','no_proxy','NO_PROXY'];
  const saved = keys.map(k => [k, process.env[k]] as const);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of keys) delete process.env[key];

  const listen = async (name: string) => {
    const server = createServer((req, res) => {
      res.setHeader('Connection', 'close');
      const path = new URL(req.url!, 'http://127.0.0.1').pathname;
      res.end(JSON.stringify({data: [{id: name + ':' + path}]}));
    });
    // Terminate CONNECT locally. No outbound socket or external DNS is needed.
    server.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      server.emit('connection', socket);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    return 'http://127.0.0.1:' + addr.port;
  };
  const target = await listen('direct');
  const proxy = await listen('proxy');
  const list = async (mode: string) => (await app.inject({method: 'POST', url: '/api/llm/models',
    payload: {base_url: target + '/v1', proxy: mode}})).json();
  assert.match((await list('env')).error, /环境代理/);
  process.env.HTTP_PROXY = proxy;
  assert.deepEqual((await list('env')).models, ['proxy:/v1/models']);
  assert.deepEqual((await list('')).models, ['direct:/v1/models']);
  process.env.NO_PROXY = '127.0.0.1';
  assert.deepEqual((await list('env')).models, ['direct:/v1/models']);
  assert.deepEqual((await list(proxy)).models, ['proxy:/v1/models']);
});
