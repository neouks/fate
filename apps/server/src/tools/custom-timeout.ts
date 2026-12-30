export const CUSTOM_TOOL_DEFAULT_TIMEOUT_MS = 30 * 60_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 30 * 60_000;

export function customToolTimeout(value: unknown = CUSTOM_TOOL_DEFAULT_TIMEOUT_MS): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw new Error(`超时时间必须为 ${MIN_TIMEOUT_MS}～${MAX_TIMEOUT_MS} 毫秒的整数`);
  }
  return value;
}

/** Older HTTP and script definitions may contain numeric strings or out-of-range values. */
export function storedCustomToolTimeout(value: unknown): number {
  const timeout = Number(value);
  if (!Number.isFinite(timeout) || timeout === 0) return CUSTOM_TOOL_DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.trunc(timeout)));
}
