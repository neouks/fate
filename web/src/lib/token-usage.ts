import type {TokenTotal} from './types';

export const TOKEN_USAGE_NOTE = '总量 = 非缓存输入 + 缓存读取 + 缓存写入 + 输出；缓存不重复计入。';
const count = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/** Keep the compact count consistent across summaries, tables and charts. */
export function formatTokenCount(value: number): string {
  if (value < 1_000) return String(value);
  const scale = value >= 1_000_000 ? 1_000_000 : 1_000;
  const units = value / scale;
  const rounded = Number(units.toFixed(units >= 10 ? 0 : 1));
  if (scale === 1_000 && rounded >= 1_000) return '1M';
  return `${rounded}${scale === 1_000_000 ? 'M' : 'k'}`;
}

/** API input_tokens already includes cache. Never infer exclusive input from
 * legacy/unknown semantics, and never add cache to that total a second time. */
export function tokenBreakdown(usage?: TokenTotal | null) {
  const input = count(usage?.input_tokens), output = count(usage?.output_tokens);
  const cacheRead = count(usage?.cache_read_tokens), cacheWrite = count(usage?.cache_write_tokens);
  const knownInput = usage?.input_semantics === 'inclusive_cache' && usage.input_complete !== false;
  const derived = input !== null && cacheRead !== null && cacheWrite !== null ? count(input - cacheRead - cacheWrite) : null;
  return {input, output, cacheRead, cacheWrite,
    uncached: knownInput ? count(usage?.uncached_input_tokens) ?? derived : null,
    total: input !== null && output !== null ? input + output : null,
    incomplete: !!usage && (usage.usage_complete === false || !knownInput), knownInput};
}

export function tokenMetrics(usage?: TokenTotal | null) {
  const tokens = tokenBreakdown(usage);
  return [
    {label: '非缓存输入', value: tokens.uncached},
    {label: '缓存读取', value: tokens.cacheRead},
    {label: '缓存写入', value: tokens.cacheWrite},
    {label: '输出', value: tokens.output},
    {label: tokens.incomplete ? '总量（已记录）' : '总量', value: tokens.total},
  ];
}

export const TOKEN_SUMMARY_LABELS = {
  input: '输入',
  cacheRead: '缓存读',
  output: '输出',
} as const;

export function tokenSummaryMetrics(usage?: Pick<TokenTotal, 'input_tokens' | 'cache_read_tokens' | 'output_tokens'> | null) {
  return ([
    {key: 'input', label: TOKEN_SUMMARY_LABELS.input, shortLabel: '入', value: count(usage?.input_tokens)},
    {key: 'cacheRead', label: TOKEN_SUMMARY_LABELS.cacheRead, shortLabel: '缓', value: count(usage?.cache_read_tokens)},
    {key: 'output', label: TOKEN_SUMMARY_LABELS.output, shortLabel: '出', value: count(usage?.output_tokens)},
  ] as const);
}

/** Avoid dividing independently accumulated cache reads by an unrelated input total. */
export function cacheSample(usage?: Pick<TokenTotal, 'input_tokens' | 'cache_read_tokens' |
  'cache_measured_input_tokens' | 'cache_measured_read_tokens' | 'input_semantics' | 'input_complete'> | null) {
  const input = count(usage?.input_tokens);
  const cacheRead = count(usage?.cache_read_tokens);
  const knownInput = usage?.input_semantics === 'inclusive_cache' && usage.input_complete !== false;
  const measuredInput = count(usage?.cache_measured_input_tokens);
  const measuredRead = count(usage?.cache_measured_read_tokens);
  if (measuredInput !== null && measuredRead !== null && measuredRead <= measuredInput) {
    return { input: measuredInput, read: measuredRead, partial: !knownInput || measuredInput !== input || measuredRead !== cacheRead };
  }
  if (knownInput && input !== null && cacheRead !== null && cacheRead <= input) {
    return { input, read: cacheRead, partial: false };
  }
  return { input: 0, read: 0, partial: !!usage };
}

export function cacheHitRate(sample: ReturnType<typeof cacheSample>, decimals = 0) {
  const percent = sample.input > 0 ? sample.read / sample.input * 100 : null;
  return {
    percent,
    label: percent === null ? '—' : `${decimals === 0 ? Math.round(percent) : percent.toFixed(decimals)}%`,
    partial: percent !== null && sample.partial,
    title: percent === null ? '没有可核实的输入与缓存读取用量' :
      `${percent.toFixed(2)}%（${sample.read.toLocaleString('zh-CN')} ÷ ${sample.input.toLocaleString('zh-CN')}）${sample.partial ? '，仅统计用量已计量的请求' : ''}`,
  };
}

export function tokenUsageDetails(usage?: TokenTotal | null) {
  return tokenMetrics(usage).map(({label,value}) => `${label} ${value === null ? '未知' : value.toLocaleString('zh-CN')}`).join(' · ')
    + (usage && !tokenBreakdown(usage).knownInput ? '；历史输入口径未核定，非缓存输入未知。' : `；${TOKEN_USAGE_NOTE}`);
}

/** Independent bars, since cache reads are already included in total input. */
export function tokenChartParts(usage: TokenTotal) {
  const {input, cacheRead, output, incomplete} = tokenBreakdown(usage);
  return {input: input ?? 0, cacheRead: cacheRead ?? 0, output: output ?? 0, incomplete};
}
