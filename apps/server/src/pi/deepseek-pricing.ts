/** Published DeepSeek Flash RMB rates per million tokens. */
export const FLASH_RATES = {hit: 0.04, miss: 2, output: 8} as const;
export const FLASH_PRICE_REFERENCE = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing';

export function isOfficialDeepSeekFlash(model: string, baseURL: string): boolean {
  try {
    return new URL(baseURL).origin === 'https://api.deepseek.com'
      && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model.trim().toLowerCase());
  } catch {
    return false;
  }
}

export function flashPeakCost(hit: number, miss: number, output: number): number {
  return (hit * FLASH_RATES.hit + miss * FLASH_RATES.miss + output * FLASH_RATES.output) / 1_000_000;
}

/** Use published peak prices as a common upper estimate. Idle periods cost half;
 * holidays and the provider's timestamp/settlement are not inferred here. */
export function flashCostEstimate(hit: number, miss: number, output: number, reasoning?: number) {
  return {
    currency: 'CNY', model: 'deepseek-flash', source: FLASH_PRICE_REFERENCE,
    cache_hit_peak: flashPeakCost(hit, 0, 0), cache_miss_peak: flashPeakCost(0, miss, 0),
    output_peak: flashPeakCost(0, 0, output),
    reasoning_within_output_peak: reasoning === undefined ? null : flashPeakCost(0, 0, reasoning),
    peak: flashPeakCost(hit, miss, output), idle: flashPeakCost(hit, miss, output) / 2,
  };
}
