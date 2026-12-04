import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { graphProjectionRevision } from "./graph-projection.js";
import { profileSources, readProfileComponents } from "./profile-sources.js";
import { assetContextCTE } from "./asset-query.js";
import type { Database } from "./index.js";

interface Observation {
  type: string;
  asset_id: string;
  domain: string | null;
  service: string | null;
  bound_domains: string[];
  technologies: string[];
  title: string | null;
  url: string | null;
  method: string | null;
  status_code: number | null;
  content_length: number | null;
  favicon_mmh3: string | null;
  ip: string | null;
  seen: string;
  waf: unknown;
  source_ip_block: unknown;
}

// Protection observations are optional structured evidence in assets.extra.
// Only a dated boolean observation can establish a state. Never infer it from HTTP status.
function protection(raw: unknown, requiresSourceIP: boolean) {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.detected !== "boolean" || typeof value.observed_at !== "string" ||
      !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(value.observed_at) ||
      !Number.isFinite(Date.parse(value.observed_at))) return null;
  const source = typeof value.source_ip === "string" && isIP(value.source_ip) ? value.source_ip : null;
  if (requiresSourceIP && !source) return null;
  return { detected: value.detected, observed_at: value.observed_at, source_ip: source };
}

async function socketProfiles(db: Database, taskId: number, page: number, limit: number, bound: string[]) {
  // Keep domain-only services visible until an IP address is actually recorded.
  const result = await db.query(`
    WITH ${assetContextCTE}, scoped AS (
      SELECT a.id,a.type,a.port,a.service_name,a.open_ports,host(try_inet(NULLIF(a.ip,''))) AS ip,
        COALESCE(lower(NULLIF(trim(both '[]' from a.domain),'')),host(try_inet(NULLIF(a.ip,'')))) AS host
      FROM assets a JOIN visible v ON v.id=a.id WHERE a.type IN ('ip','service','endpoint')
    ), sockets AS MATERIALIZED (
      SELECT a.id,a.host,a.ip,port_info.port,port_info.service
      FROM scoped a CROSS JOIN LATERAL (
        SELECT a.port, a.service_name AS service WHERE a.type IN ('service','endpoint')
        UNION ALL
        SELECT CASE WHEN p->>'port' ~ '^[0-9]{1,5}$' THEN (p->>'port')::int END, p->>'service'
        FROM unnest(a.open_ports) p WHERE a.type='ip'
      ) port_info
      WHERE a.host IS NOT NULL AND port_info.port BETWEEN 1 AND 65535
    ), keys AS (
      SELECT DISTINCT host,port FROM sockets
    ), page_keys AS (
      SELECT host,port FROM keys
      ORDER BY host,port LIMIT $2 OFFSET $3
    ), members AS MATERIALIZED (
      SELECT s.*,a.type,a.domain,a.bound_domains,a.technologies,a.page_title,a.url,a.method,a.status_code,
        a.content_length,a.favicon_mmh3,a.last_seen,
        a.extra->'waf' waf,a.extra->'source_ip_block' source_ip_block
      FROM page_keys k JOIN sockets s USING(host,port) JOIN assets a ON a.id=s.id
    )
    SELECT k.host,k.port,(SELECT s.ip FROM sockets s WHERE (s.host,s.port)=(k.host,k.port) AND s.ip IS NOT NULL LIMIT 1) ip,tally.total,
      ARRAY(SELECT b.id::text FROM unnest($4::bigint[]) b(id) WHERE NOT EXISTS (
        SELECT 1 FROM sockets s WHERE s.id=b.id)) standalone,
      (SELECT jsonb_agg(jsonb_build_object('asset_id',o.id::text,'type',o.type,'domain',o.domain,'service',o.service,
        'bound_domains',o.bound_domains,'technologies',o.technologies,'title',o.page_title,
        'url',o.url,'method',o.method,'status_code',o.status_code,'content_length',o.content_length,
        'favicon_mmh3',o.favicon_mmh3,'ip',o.ip,'seen',o.last_seen,'waf',o.waf,'source_ip_block',o.source_ip_block)
        ORDER BY o.last_seen DESC,o.id DESC) FROM members o WHERE (o.host,o.port)=(k.host,k.port)) observations
    FROM (SELECT count(*)::int total FROM keys) tally LEFT JOIN page_keys k ON true ORDER BY k.host,k.port`, [taskId, limit, (page - 1) * limit, bound]);
  return {
    page,
    standalone: (result.rows[0]?.standalone ?? []) as string[],
    total: Number(result.rows[0]?.total ?? 0),
    items: result.rows.filter(row => row.host != null).map(row => ({
      host: row.host, ip: row.ip, port: row.port,
      observations: ((row.observations ?? []) as Observation[]).map(o => ({
        ...o, waf: protection(o.waf, false), source_ip_block: protection(o.source_ip_block, true),
      })),
    })),
  };
}

async function assetRevision(db: Database, taskId: number) {
  const row = (await db.query(`WITH ${assetContextCTE}
    SELECT md5(COALESCE(string_agg(a.id::text||':'||a.updated_at::text,',' ORDER BY a.id),'')) stamp
    FROM visible v JOIN assets a ON a.id=v.id`, [taskId])).rows[0];
  return String(row?.stamp ?? '');
}

async function factProtections(db: Database, taskId: number, exp: number, ids: string[]) {
  if (!ids.length) return [];
  const rows = (await db.query(`WITH ${assetContextCTE}
    SELECT n.id::text fact_id,e.asset_id::text asset_id,n.created_at observed_at,n.payload->'protection' protection
    FROM exploration_nodes n JOIN exploration_anchors e ON e.node_id=n.id JOIN visible v ON v.id=e.asset_id
    WHERE n.exploration_id=$2 AND n.kind='fact' AND n.state='confirmed'
      AND n.payload->>'observation_type' IN ('observed','negative')
      AND e.asset_id=ANY($3::bigint[]) AND exploration_node_readable($2,n.id)
      AND n.payload->'protection' IS NOT NULL AND btrim(coalesce(n.payload->>'evidence',''))<>''
    ORDER BY n.created_at DESC,n.id DESC`, [taskId, exp, ids])).rows;
  const latest = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const value = row.protection as Record<string, unknown>;
    if (!value || !['waf', 'source_ip_block'].includes(String(value.kind)) || typeof value.detected !== 'boolean') continue;
    const sourceIP = typeof value.source_ip === 'string' && isIP(value.source_ip) ? value.source_ip : null;
    if (value.kind === 'source_ip_block' && !sourceIP) continue;
    const key = JSON.stringify([row.asset_id, value.kind, sourceIP]);
    if (!latest.has(key)) latest.set(key, {
      asset_id: row.asset_id, kind: value.kind, detected: value.detected,
      source_ip: sourceIP, observed_at: row.observed_at, fact_id: row.fact_id,
    });
  }
  return [...latest.values()];
}

async function profileFindings(db: Database, taskId: number, exp: number, ids: string[]) {
  if (!ids.length) return [];
  const rows = await db.query(`WITH ${assetContextCTE}
    SELECT e.asset_id::text asset_id,n.id::text node_id,
      COALESCE(NULLIF(f.name,''),NULLIF(f.vulnclass,''),NULLIF(f.summary,''),'未命名发现') title,
      f.severity,f.status,f.created_at observed_at
    FROM findings f JOIN exploration_nodes n ON n.id=f.node_id
    JOIN exploration_anchors e ON e.node_id=n.id JOIN visible v ON v.id=e.asset_id
    WHERE n.exploration_id=$2 AND n.kind='finding' AND n.state='confirmed'
      AND f.status NOT IN ('false_positive','duplicate','ignored')
      AND e.asset_id=ANY($3::bigint[]) AND exploration_node_readable($2,n.id)
    ORDER BY f.created_at DESC,n.id DESC`, [taskId, exp, ids]);
  return rows.rows;
}

async function relevantAssetIDs(db: Database, taskId: number, exp: number) {
  const rows = await db.query(`WITH ${assetContextCTE}
    SELECT DISTINCT e.asset_id::text id FROM exploration_nodes n
    JOIN exploration_anchors e ON e.node_id=n.id JOIN visible v ON v.id=e.asset_id
    WHERE n.exploration_id=$2 AND n.state='confirmed' AND exploration_node_readable($2,n.id)
      AND ((n.kind='fact' AND n.payload->'protection' IS NOT NULL)
        OR (n.kind='finding' AND EXISTS (SELECT 1 FROM findings f WHERE f.node_id=n.id
          AND f.status NOT IN ('false_positive','duplicate','ignored'))))`, [taskId, exp]);
  return rows.rows.map(row => String(row.id));
}

async function standaloneAssets(db: Database, taskId: number, ids: string[]) {
  if (!ids.length) return [];
  const rows = await db.query(`WITH ${assetContextCTE}
    SELECT a.id::text asset_id,a.type,a.domain,a.ip,a.technologies,a.page_title title,
      a.status_code,a.content_length,a.favicon_mmh3,a.last_seen seen,
      a.extra->'waf' waf,a.extra->'source_ip_block' source_ip_block
    FROM assets a JOIN visible v ON v.id=a.id WHERE a.id=ANY($2::bigint[])
    ORDER BY a.id`, [taskId, ids]);
  return rows.rows.map(row => ({
    ...row, waf: protection(row.waf, false), source_ip_block: protection(row.source_ip_block, true),
  }));
}

export async function taskProfiles(db: Database, taskId: number, exp: number, page: number, limit: number, previous?: string) {
  return db.transaction(async tx => {
    if (!db.transactionClient) await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const graph = await graphProjectionRevision(tx, taskId, exp);
    const sources = await profileSources(tx, exp);
    const assets = await assetRevision(tx, taskId);
    const revision = createHash('sha256').update(JSON.stringify([taskId, page, limit, graph, assets, sources])).digest('hex');
    if (previous === revision) return { revision, unchanged: true };
    const components = await readProfileComponents(tx, taskId, exp, sources, !db.transactionClient);
    const bound = [...new Set([
      ...components.flatMap(c => c.asset_id ? [c.asset_id] : []),
      ...await relevantAssetIDs(tx, taskId, exp),
    ])];
    const { standalone, ...sockets } = await socketProfiles(tx, taskId, page, limit, bound);
    const pageAssets = new Set(sockets.items.flatMap(p => p.observations.map(o => o.asset_id)));
    const visibleAssets = [...new Set([
      ...bound.filter(id => standalone.includes(id)),
      ...sockets.items.flatMap(p => p.observations.map(o => o.asset_id)),
    ])];
    const protections = await factProtections(tx, taskId, exp, visibleAssets);
    const findings = await profileFindings(tx, taskId, exp, visibleAssets);
    const standaloneDetails = await standaloneAssets(tx, taskId, standalone);
    return {
      ...sockets,
      revision,
      protections,
      findings,
      standalone_assets: standaloneDetails,
      components: components.filter(c => !c.asset_id || standalone.includes(c.asset_id) || pageAssets.has(c.asset_id)),
      standalone_asset_ids: standalone,
    };
  });
}
