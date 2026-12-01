import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWebAccessConfig, updateWebAccessConfig, resolvedConfig, webSearchSettings, searchSelection, webAccessError, WEB_ACCESS_SETTING, type WebAccessConfig } from '../../search/web-access-config.js';
import { WebAccessHost, webAccessRuntime } from '../../search/web-access-host.js';

export function registerWebSearchRoutes(app: FastifyInstance) {
  app.get('/api/settings/web-search', () => webSearchSettings(app.db));
  app.put('/api/settings/web-search', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if ('agent_roles' in body) return reply.code(400).send({ error: '请在工具授权中管理 Agent 的网络搜索权限' });
    if (typeof body.web_search_enabled !== 'boolean') return reply.code(400).send({ error: '请提供有效的搜索开关' });
    let effective: WebAccessConfig | undefined;
    try {
      await app.db.transaction(async db => {
        await db.query('SELECT pg_advisory_xact_lock(4200000034)');
        effective = await readWebAccessConfig(db);
        const config = updateWebAccessConfig(effective, body);
        effective = await resolvedConfig(db, config);
        if (body.web_search_enabled) searchSelection(effective, config.default_source);
        await db.platform().setSetting(WEB_ACCESS_SETTING, JSON.stringify(config));
        await db.platform().setSetting('web_search_enabled', String(body.web_search_enabled));
        await db.platform().setSetting('pi_web_access_migration_notice', '');
      });
      return webSearchSettings(app.db);
    } catch (error) { return reply.code(400).send({ error: effective ? webAccessError(error, effective) : '搜索配置读取失败，请检查配置数据' }); }
  });
  app.post('/api/settings/web-search/test', async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim() || body.query.length > 1000) return { ok: false, error: '请提供 1–1000 字符的搜索词' };
    let host: WebAccessHost | undefined, directory: string | undefined, config: WebAccessConfig | undefined;
    const started = performance.now();
    try {
      config = await readWebAccessConfig(app.db);
      config = await resolvedConfig(app.db, updateWebAccessConfig(config, body));
      const source = searchSelection(config, body.source);
      directory = await mkdtemp(join(tmpdir(), 'series-web-test-')); host = webAccessRuntime.create(directory);
      const result = await host.call(config, 'web_search', { query: body.query.trim(), provider: source, numResults: 3, workflow: 'none', includeContent: false }, [], AbortSignal.timeout(60_000));
      const payload = (result as typeof result & { structuredContent?: { queries?: Array<{ provider?: string; error?: string; results?: Array<{title: string; url: string; snippet: string}> }> } }).structuredContent;
      const queries = payload?.queries ?? [];
      const results = queries.flatMap(query => (query.results ?? []).map(row => ({ ...row, engine: query.provider ?? source, source: query.provider ?? source, summary: row.snippet })));
      const errors = queries.flatMap(query => query.error ? [`${query.provider ?? source}: ${query.error}`] : []);
      return { ok: !result.isError, results, count: results.length, latency_ms: Math.round(performance.now() - started),
        sources: [...new Set(queries.map(query => query.provider).filter(Boolean))], domain_filter: config.domain_filter ?? [],
        ...(errors.length ? { warnings: errors } : {}),
        ...(result.isError ? { error: errors.join('\n') || result.content.filter(part => part.type === 'text').map(part => part.text).join('\n').slice(0, 2000) } : {}) };
    } catch (error) { return { ok: false, latency_ms: Math.round(performance.now() - started), error: config ? webAccessError(error, config) : '搜索配置读取失败，请检查配置数据' }; }
    finally { await host?.dispose(); if (directory) await rm(directory, { recursive: true, force: true }); }
  });
}
