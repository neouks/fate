import assert from 'node:assert/strict';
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
