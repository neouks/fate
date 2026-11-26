import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UsageObservation } from './usage-meter.js';

const observe = (usage: object, meter = new UsageObservation()) => {
  meter.observe({ choices: [], usage }, 'openai-completions');
  return meter;
};

test('DeepSeek cache hit and miss counts recover inclusive prompt usage and preserve reasoning as a subset', () => {
  const usage = observe({ prompt_cache_hit_tokens: 4096, prompt_cache_miss_tokens: 192, completion_tokens: 120,
    completion_tokens_details: { reasoning_tokens: 90 } }).result(undefined);
  assert.equal(usage._quality, 'complete');
  assert.equal(usage.inputTotal, 4288);
  assert.equal(usage.input, 192);
  assert.equal(usage.cacheRead, 4096);
  assert.equal(usage.output, 120);
  assert.equal(usage.reasoningOutput, 90);
  assert.equal(usage.totalTokens, 4408);
});

test('missing and contradictory cache counts are not interpreted as known misses', () => {
  const missing = observe({ prompt_tokens: 100, completion_tokens: 20 }).result(undefined);
  assert.equal(missing._cache_read_known, false);
  assert.equal(missing.reasoningOutput, undefined);
  for (const counters of [
    { prompt_tokens: 100, prompt_cache_hit_tokens: 85, prompt_cache_miss_tokens: 20 },
    { prompt_tokens: 100, prompt_cache_hit_tokens: 85, prompt_tokens_details: { cached_tokens: 65 } },
  ]) {
    const meter = observe({ prompt_tokens: 100, prompt_cache_hit_tokens: 60, completion_tokens: 15 });
    const result = observe({ ...counters, completion_tokens: 20 }, meter).result(undefined);
    assert.equal(result._quality, 'partial');
    assert.equal(result._cache_read_known, false);
    assert.equal(result.inputTotal, 100);
    assert.equal(result.input, 0);
    assert.equal(result.cacheRead, 0);
  }
});

test('measured zero reasoning is distinct from absent or invalid reasoning', () => {
  for (const [reported, expected] of [[0, 0], [undefined, undefined], [121, undefined]] as const) {
    const meter = observe({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 75 }, completion_tokens: 120,
      completion_tokens_details: { reasoning_tokens: reported } });
    assert.equal(meter.result(undefined).reasoningOutput, expected);
  }
});
