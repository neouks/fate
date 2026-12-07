import { describeModelError, profileDispatcher, profileFetch } from './providerFromProfile.js';
import {literalBaseURL,literalFetch} from './literal-base-url.js';

type ModelMetadata = Record<string, unknown>;

function record(value: unknown): ModelMetadata | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ModelMetadata : null;
}

export function modelOutputLimit(value: unknown): { maxTokens: number; source: string } | null {
  const model = record(value);
  if (!model) return null;
  const provider = record(model.top_provider);
  for (const [source, candidate] of [
    ['max_output_tokens', model.max_output_tokens],
    ['max_completion_tokens', model.max_completion_tokens],
    ['max_tokens', model.max_tokens],
    ['output_token_limit', model.output_token_limit],
    ['top_provider.max_completion_tokens', provider?.max_completion_tokens],
  ] as const) {
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0 && candidate <= 1_000_000) {
      return { maxTokens: candidate, source };
    }
  }
  return null;
}

export async function detectModelOutputLimit(input: {
  model: string; baseURL: string; apiKey: string; format: string; proxy?: string;
}): Promise<{ ok: boolean; max_tokens: number | null; source?: string; error?: string }> {
  const { model, apiKey, format, proxy } = input;
  if (!model.trim() || !input.baseURL.trim()) return { ok: false, max_tokens: null, error: '缺少 model 或 base_url' };
  if (!['openai', 'openai-responses', 'anthropic'].includes(format)) return { ok: false, max_tokens: null, error: '不支持的 LLM 协议' };
  const transport=literalBaseURL(input.baseURL);
  const root = transport.sdkURL;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (format === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const fallback=profileFetch(proxy);
  const fetcher = transport.changed?literalFetch(transport.marker,fallback,profileDispatcher(proxy)):fallback;
  const request = async (url: string): Promise<unknown> => {
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
    return response.json();
  };
  try {
    const bases = [root];
    let lastError: unknown;
    for (const base of bases) {
      try {
        const detail = record(await request(`${base}/models/${encodeURIComponent(model.trim())}`));
        if (detail && String(detail.id ?? detail.model ?? '') === model.trim()) {
          const limit = modelOutputLimit(detail);
          if (limit) return { ok: true, max_tokens: limit.maxTokens, source: `模型详情 · ${limit.source}` };
        }
      } catch (error) {
        lastError = error;
        if (![404, 405].includes(Number((error as { status?: number }).status))) throw error;
      }
      try {
        const body = record(await request(`${base}/models`));
        const list = body?.data ?? body?.models;
        if (Array.isArray(list)) {
          const match = list.find(item => {
            const entry = record(item);
            return entry && String(entry.id ?? entry.model ?? '') === model.trim();
          });
          const limit = modelOutputLimit(match);
          if (limit) return { ok: true, max_tokens: limit.maxTokens, source: `模型目录 · ${limit.source}` };
          if (match) return { ok: true, max_tokens: null };
        }
      } catch (error) {
        lastError = error;
        if (![404, 405].includes(Number((error as { status?: number }).status))) throw error;
      }
    }
    return lastError ? { ok: false, max_tokens: null, error: describeModelError(lastError, apiKey) }
      : { ok: true, max_tokens: null };
  } catch (error) {
    return { ok: false, max_tokens: null, error: describeModelError(error, apiKey) };
  }
}
