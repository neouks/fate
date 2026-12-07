import assert from 'node:assert/strict';
import test from 'node:test';
import { detectModelOutputLimit, modelOutputLimit } from './model-output-limit.js';
import { profilePolicy } from './profile-policy.js';

test('reads only explicit output limits from model metadata', () => {
  assert.deepEqual(modelOutputLimit({ max_output_tokens: 32768, context_window: 200000 }),
    { maxTokens: 32768, source: 'max_output_tokens' });
  assert.deepEqual(modelOutputLimit({ top_provider: { max_completion_tokens: 16384 }, context_length: 128000 }),
    { maxTokens: 16384, source: 'top_provider.max_completion_tokens' });
  assert.equal(modelOutputLimit({ context_window: 200000, context_length: 128000 }), null);
  assert.equal(modelOutputLimit({ max_tokens: -1 }), null);
});

test('detects matching model from catalogue when detail is unavailable', async t => {
  const previous = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async input => {
    urls.push(String(input));
    if (String(input).includes('/models/my%2Fmodel')) return new Response('', { status: 404 });
    return Response.json({ data: [
      { id: 'another', max_output_tokens: 99999 },
      { id: 'my/model', max_output_tokens: 12000 },
    ] });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = previous; });
  const result = await detectModelOutputLimit({ model: 'my/model', baseURL: 'https://example.test/v1',
    apiKey: 'secret', format: 'openai' });
  assert.deepEqual(result, { ok: true, max_tokens: 12000, source: '模型目录 · max_output_tokens' });
  assert.deepEqual(urls, ['https://example.test/v1/models/my%2Fmodel', 'https://example.test/v1/models']);
});

test('does not report a context window as the output limit', async t => {
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ id: 'my-model', context_window: 200000 })) as typeof fetch;
  t.after(() => { globalThis.fetch = previous; });
  const result = await detectModelOutputLimit({ model: 'my-model', baseURL: 'https://example.test/v1',
    apiKey: '', format: 'openai' });
  assert.deepEqual(result, { ok: true, max_tokens: null });
});

test('model capability caps the budget without becoming the default budget', () => {
  const profile = { model: 'example', format: 'openai', contextWindowK: 128,
    detectedMaxTokens: 12000, maxTokens: 0 };
  assert.equal(profilePolicy(profile).outputLimit, 8192);
  assert.equal(profilePolicy(profile).outputCeiling,12000);
  assert.equal(profilePolicy({ ...profile, maxTokens: 4096 }).outputLimit, 4096);
  assert.equal(profilePolicy({ ...profile, detectedMaxTokens: 0 }).outputLimit, 8192);
  assert.equal(profilePolicy({ ...profile, detectedMaxTokens: 393216 }).outputLimit,8192);
  assert.equal(profilePolicy({ ...profile, detectedMaxTokens: 1024 }).outputLimit,1024);
  assert.equal(profilePolicy({ ...profile, maxTokens:16384 }).outputLimit,12000);
  assert.equal(profilePolicy({ ...profile, maxTokens:4096 }).outputCeiling,4096);
});
