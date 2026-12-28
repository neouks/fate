import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import test from 'node:test';
import {ProxyAgent} from 'undici';
import {literalBaseURL} from './literal-base-url.js';
import {detectModelOutputLimit} from './model-output-limit.js';
import {profileFetch} from './profile-fetch.js';

test('direct model requests preserve the caller fetch and validate configured proxies', () => {
  const transport = literalBaseURL('https://model.invalid/v1');
  const fallback = async () => new Response('fixture');
  assert.equal(profileFetch(transport, '', fallback), fallback);
  assert.throws(() => profileFetch(transport, 'invalid proxy'));
});

test('model fetchers reuse recent pools and reacquire evicted ones without changing literal paths', async t => {
  const transport = literalBaseURL('https://model.invalid/a/../v1');
  const seen: ProxyAgent[] = [];
  t.mock.method(ProxyAgent.prototype, 'request', async function(this: ProxyAgent, options: {path: string}) {
    assert.equal(options.path, '/a/../v1/models');
    seen.push(this);
    return {statusCode: 204, headers: {}, body: {resume() {}}};
  });
  const fetchers = Array.from({length: 33}, (_, i) => profileFetch(transport, 'http://proxy.invalid:' + (8000 + i)));
  const request = (index: number) => fetchers[index]!(transport.sdkURL + '/models');
  for (let i = 0; i < 32; i++) await request(i);
  await request(0);
  assert.equal(seen.at(-1), seen[0]);
  assert.ok(seen.every(agent => !agent.closed));
  await request(32);
  assert.equal(seen[0]!.closed, false);
  assert.equal(seen[1]!.closed, true);
  await request(1);
  assert.notEqual(seen.at(-1), seen[1]);
  assert.equal(seen[2]!.closed, true);
});

test('model limit lookup cancels an unsupported detail response and reads the catalogue', {timeout:10000}, async t => {
  const route = '/relay/../v1/models';
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? '');
    if (req.url === route + '/fixture') {
      res.writeHead(404, {'content-type':'application/json'});
      res.flushHeaders();
      res.write('{"error":"Model details are unavailable","padding":"');
      res.end(' '.repeat(96 * 1024) + '"}');
      return;
    }
    res.end(JSON.stringify({data:[{id:'fixture',max_output_tokens:3072,context_length:32768}]}));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => {server.closeAllConnections(); server.close();});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const result = await detectModelOutputLimit({
    baseURL:`http://127.0.0.1:${address.port}/relay/../v1`,model:'fixture',format:'openai',apiKey:'',
  }, true);
  assert.deepEqual(seen,[route + '/fixture',route]);
  assert.equal(result.ok,true);
  assert.equal(result.max_tokens,3072);
  assert.equal(result.context_window,32768);
});
