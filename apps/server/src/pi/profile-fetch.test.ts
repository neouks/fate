import assert from 'node:assert/strict';
import test from 'node:test';
import {ProxyAgent} from 'undici';
import {literalBaseURL} from './literal-base-url.js';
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
