import { isIP } from "node:net";
import type { Database } from "../../db/index.js";

type AssetRow = {
  id: string; source_id: string; type: string; domain: string | null; ip: string | null;
  url: string | null; port: number | null; root_domain: string | null;
  app_name: string | null; bundle_id: string | null; company_id: string | null; company_name: string | null;
};
type Address = { host: string; port?: number };
type AssetView = { asset: AssetRow; label: string; host?: string; port?: number };
type FindingRow = { id?: unknown; asset_ids?: unknown };

function address(value: string, port?: number | null): Address | undefined {
  const raw = value.trim();
  if (!raw) return;
  try {
    const explicitScheme = /^https?:\/\//i.test(raw);
    if (!explicitScheme && raw.includes("://")) return;
    const authority = isIP(raw) === 6 ? `[${raw}]` : raw;
    const url = new URL(explicitScheme ? raw : `http://${authority}`);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!host) return;
    // The URL parser strips an explicit default port, including :80 on a bare host.
    const explicitPort = authority.replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0]?.match(/:(\d+)$/)?.[1];
    const number = Number(explicitPort) || port || (explicitScheme ? (url.protocol === "https:" ? 443 : 80) : undefined);
    return { host, port: number };
  } catch { return; }
}

function assetIDs(row: FindingRow): number[] {
  return Array.isArray(row.asset_ids) ? row.asset_ids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0) : [];
}

// Only project assets bound to this finding. A proof can disambiguate a binding
// or supply its port, but cannot introduce an unrelated host into the result.
export function projectFindingAssets(assets: AssetRow[], references: string[]): AssetView[] {
  const targets = references.flatMap(raw => {
    const url = raw.trim().match(/^(?:[A-Z]+\s+)?(https?:\/\/[^\s]+)/i)?.[1];
    const target = url && address(url);
    return target ? [target] : [];
  });
  const candidates: AssetView[] = [];
  const matches: AssetView[] = [];
  for (const asset of assets) {
    const endpoint = asset.type === "app" ? undefined :
      address(asset.url ?? "", asset.port) ?? address(asset.domain || asset.ip || "", asset.port);
    if (!endpoint) {
      const app = [asset.app_name, asset.bundle_id].filter(Boolean).join(" · ");
      candidates.push({ asset, label: app || `资产 #${asset.id}` });
      continue;
    }
    const { host, port } = endpoint;
    const view = (n?: number) => ({ asset, host, port: n, label: n ? `${host}:${n}` : host });
    candidates.push(view(port));
    for (const target of targets) {
      if (target.host === host && (!port || target.port === port)) matches.push(view(target.port));
    }
  }

  const relevant = matches.length ? matches : candidates;
  const unique = new Map<string, AssetView>();
  const rank = (a: AssetRow) => a.type === "service" ? 3 : a.type === "endpoint" ? 2 : 1;
  for (const item of relevant) {
    const { asset, host, port, label } = item;
    if (host && !port && relevant.some(other =>
      (other.port && other.host === host) ||
      (asset.type === "root_domain" && other.host?.endsWith("." + host)) ||
      (asset.type === "ip" && other.host !== host && other.asset.ip === asset.ip)
    )) continue;
    const key = label;
    const previous = unique.get(key);
    if (!previous || rank(asset) > rank(previous.asset)) unique.set(key, item);
  }
  return [...unique.values()];
}

// Both queries operate on the already authorized page. Avoid fetching asset
// credentials, request bodies, report text or other task-wide asset data.
export async function findingAssetViews(db: Database, findings: FindingRow[]) {
  const ids = [...new Set(findings.flatMap(assetIDs))];
  const views = new Map<string, AssetView[]>();
  if (!ids.length) return views;
  const assets = await db.query<AssetRow>(`SELECT k.id AS source_id,a.id,a.type,a.domain,a.root_domain,
      a.ip,a.url,a.port,a.app_name,a.bundle_id,a.company_id,c.name AS company_name
    FROM unnest($1::bigint[]) k(id) LEFT JOIN asset_id_aliases x ON x.old_id=k.id
    JOIN assets a ON a.id=COALESCE(x.asset_id,k.id) LEFT JOIN companies c ON c.id=a.company_id`, [ids]);
  const byID = new Map(assets.rows.map(a => [Number(a.source_id), a]));
  const records = findings.map(f => Number(f.id)).filter(id => id > 0);
  const refs = new Map<string, string[]>();
  if (records.length) {
    const { rows } = await db.query<{ id: string; url: string }>(`
      SELECT id,reproduction->>'entry_point' AS url FROM findings WHERE id=ANY($1::bigint[]) AND reproduction IS NOT NULL
      UNION ALL
      SELECT f.id,s.url FROM findings f JOIN finding_traffic_bindings b ON b.finding_id=f.id
      JOIN traffic_evidence_snapshots s ON s.id=b.snapshot_id AND s.task_id=f.task_id
      WHERE f.id=ANY($1::bigint[]) AND b.role IN ('proof','verification') ORDER BY 1,2`, [records]);
    for (const { id, url } of rows) {
      if (!url) continue;
      const urls = refs.get(String(id)) ?? [];
      urls.push(url);
      refs.set(String(id), urls);
    }
  }
  for (const row of findings) {
    const bound = assetIDs(row).map(id => byID.get(id)).filter(a => a !== undefined);
    views.set(String(row.id), projectFindingAssets(bound, refs.get(String(row.id)) ?? []));
  }
  return views;
}

export function assetLabels(views: Map<string, AssetView[]>, id: unknown) {
  return (views.get(String(id)) ?? []).map(({ asset, label }) => ({ id: String(asset.id), type: asset.type, label }));
}
