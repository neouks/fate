import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cacheHitRate, cacheSample, formatTokenCount, tokenBreakdown, tokenChartParts, tokenMetrics, tokenSummaryMetrics, tokenUsageDetails} from './token-usage';
import {modelTokenTotals} from './model-token-stats';
import type {TokenTotal, ModelTokenStat} from './types';

const usage: TokenTotal = {input_tokens: 18556675, uncached_input_tokens: 844931, cache_read_tokens: 17711744,
  cache_write_tokens: 0, output_tokens: 296379, input_semantics: 'inclusive_cache', input_complete: true, usage_complete: true};

test('cached input is separated without adding it to total twice', () => {
  const tokens = tokenBreakdown(usage);
  assert.equal(tokens.uncached, 844931);
  assert.equal(tokens.total, 18853054);
  assert.deepEqual(tokenMetrics(usage).map(m=>m.label), ['非缓存输入','缓存读取','缓存写入','输出','总量']);
  assert.match(tokenUsageDetails(usage), /非缓存输入 844,931.*缓存读取 17,711,744.*输出 296,379.*总量 18,853,054/);
});

test('cache writes have their own category, including old inclusive APIs without an explicit uncached field', () => {
  const value: TokenTotal = {...usage,input_tokens: 100,uncached_input_tokens: undefined,cache_read_tokens: 60,cache_write_tokens: 25,output_tokens: 5};
  assert.equal(tokenBreakdown(value).uncached,15);
  assert.equal(tokenBreakdown(value).total,105);
  assert.deepEqual(tokenSummaryMetrics(value).map(({label, value}) => [label, value]), [
    ['输入', 100], ['缓存读', 60], ['输出', 5],
  ]);
  assert.deepEqual(tokenChartParts(value), {input:100, cacheRead:60, output:5, incomplete:false});
  const totals = modelTokenTotals([{...value,model:'fixture',calls:1,source:'usage_ledger'} as ModelTokenStat]);
  assert.equal(totals.uncached,15);
});

test('task tokens and cache rate follow the compact display format', () => {
  const fixture = {...usage,input_tokens:949_000_000,cache_read_tokens:831_000_000,output_tokens:10_000_000};
  assert.deepEqual(tokenSummaryMetrics(fixture).map(({shortLabel,value}) => `${shortLabel} ${formatTokenCount(value!)}`),
    ['入 949M','缓 831M','出 10M']);
  assert.equal(cacheHitRate(cacheSample(fixture)).label,'88%');
  assert.equal(formatTokenCount(1_000_000),'1M');
});

test('unknown receipts do not hide the paired sample or skew the weighted rate', () => {
  const partial = {...usage,input_semantics:'unknown' as const,input_complete:false,input_tokens:1100,cache_read_tokens:990,
    cache_measured_input_tokens:1000,cache_measured_read_tokens:800};
  const verified = {...usage,input_tokens:100,cache_read_tokens:0};
  const unavailable = {...usage,input_semantics:'unknown' as const,input_complete:false,input_tokens:42,cache_read_tokens:1};
  const m = (counts:TokenTotal, model:string):ModelTokenStat => ({...counts,model,calls:1,source:'usage_ledger'});
  assert.equal(cacheHitRate(cacheSample(partial)).label,'80%');
  assert.equal(cacheHitRate(cacheSample(partial)).partial,true);
  assert.equal(cacheHitRate(cacheSample(verified)).label,'0%');
  assert.equal(cacheHitRate(cacheSample(unavailable)).label,'—');
  const weighted=cacheHitRate(modelTokenTotals([m(partial,'a'),m(verified,'b'),m(unavailable,'c')]).cache);
  assert.equal(weighted.label,'73%');
  assert.equal(weighted.partial,true);
});

test('unknown legacy input keeps recorded counts and marks the trend incomplete', () => {
  for (const value of [{...usage,input_semantics:'unknown' as const}, {...usage,input_complete:false}]) {
    assert.equal(tokenBreakdown(value).uncached,null);
    assert.equal(tokenBreakdown(value).cacheRead,usage.cache_read_tokens);
    assert.equal(tokenMetrics(value).at(-1)!.label,'总量（已记录）');
    assert.deepEqual(tokenChartParts(value), {input:usage.input_tokens, cacheRead:usage.cache_read_tokens, output:usage.output_tokens, incomplete:true});
    assert.match(tokenUsageDetails(value),/非缓存输入 未知/);
  }
});

test('zero, missing and incomplete usage remain distinguishable', () => {
  assert.ok(tokenMetrics(null).every(m=>m.value===null));
  assert.ok(tokenSummaryMetrics(null).every(m=>m.value===null));
  const zero = {...usage,input_tokens:0,uncached_input_tokens:0,cache_read_tokens:0,output_tokens:0};
  assert.ok(tokenMetrics(zero).every(m=>m.value===0));
  assert.ok(tokenSummaryMetrics(zero).every(m=>m.value===0));
  const partial = {...usage,usage_complete:false};
  assert.equal(tokenBreakdown(partial).uncached,usage.uncached_input_tokens);
  assert.equal(tokenMetrics(partial).at(-1)!.label,'总量（已记录）');
});
