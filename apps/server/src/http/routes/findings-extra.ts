import {assembleReport,isCompleteReport,projectReportReproduction,reportEvidenceIssues,type Reproduction} from '../../evidence/reproduction.js';
import {downloadEvidencePacket,evidenceSnapshot,findingEvidence} from '../../evidence/store.js';
import {readBlob} from '../../evidence/blobs.js';
import {reportZip} from '../../evidence/report-zip.js';
import {reportPacketImages,renderReportPacketImage} from '../../evidence/report-packet-image.js';
import {findingAssetViews} from "./finding-assets.js";
import {READABLE_FINDINGS} from "./finding-projection.js";
// 批次 C6：发现页增强——真资产树 / 导出（md/csv）/ 漏洞深挖。
// 对齐前端 web/src/lib/api.ts 的 findingAssetTree/exportFindings/deepenFinding 与
// web/src/lib/types.ts 的 FindingAssetTree/FindingAssetNode/FindingDeepenResponse 形状。
//
// ⚠ 路径归属：GET /api/exploration/findings/asset-tree 与 GET /api/exploration/findings/export
// 已由 routes/compat.ts 注册（空态/简版桩）。同路径重复注册会与 Fastify 冲突，故本文件
// 的 registerFindingsExtraRoutes() 只注册 POST /:id/deepen；asset-tree/export 的真实现
// 以处理器工厂（makeFindingsAssetTreeHandler / makeFindingsExportHandler）导出，由
// app.ts 维护者替换 compat.ts 中的两个桩（详见批次简报）。

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RelDerivedFrom } from "../../db/exploration.js";

// ─── 筛选条件（与 compat.ts findings 列表同参数族）──────────────────────────

interface FindingFilter {
  severity?: string[];
  status?: string[];
  vulnclass?: string;
  q?: string;
  taskID?: number;
}

function parseFilter(q: Record<string, string>): FindingFilter {
  const f: FindingFilter = {};
  if (q["severity"] && q["severity"] !== "all") f.severity = q["severity"].split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (q["status"] && q["status"] !== "all") f.status = q["status"].split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (q["vulnclass"] && q["vulnclass"] !== "all") f.vulnclass = q["vulnclass"];
  if (q["q"] && q["q"].trim() !== "") f.q = q["q"].trim();
  if (q["task_id"] && q["task_id"] !== "all" && Number(q["task_id"]) > 0) f.taskID = Number(q["task_id"]);
  return f;
}

/** findings 通用 WHERE（含 task_relations 继承视图，与列表一致）。 */
function findingWhere(f: FindingFilter): { where: string; params: unknown[] } {
  const params: unknown[] = [];
  let where = ` WHERE true`;
  if (f.taskID) {
    params.push(f.taskID);
    where += ` AND (f.task_id=$${params.length} OR f.task_id IN (SELECT source_task_id FROM task_relations WHERE task_id=$${params.length}))`;
  }
  if (f.severity && f.severity.length > 0) {
    params.push(f.severity);
    where += ` AND f.severity=ANY($${params.length}::text[])`;
  }
  if (f.status && f.status.length > 0) {
    params.push(f.status);
    where += ` AND f.status=ANY($${params.length}::text[])`;
  }
  if (f.vulnclass) {
    params.push(f.vulnclass);
    where += ` AND f.vulnclass=$${params.length}`;
  }
  if (f.q) {
    params.push(`%${f.q}%`);
    where += ` AND (f.summary ILIKE $${params.length} OR f.name ILIKE $${params.length} OR f.vulnclass ILIKE $${params.length})`;
  }
  return { where, params };
}

/** Task views and their exports use the same predicate against READABLE_FINDINGS. */
export async function taskFindingsWhere(
  db: FastifyInstance["db"],
  q: Record<string, string>,
  context: string,
  filtered = true,
) {
  const taskID = Number(context);
  const ownership = q.ownership ?? "all";
  if (!/^\d+$/.test(context) || !Number.isSafeInteger(taskID) || taskID < 1 ||
      !["all", "current", "inherited"].includes(ownership)) {
    throw Object.assign(new Error("发现范围无效"), { statusCode: 400 });
  }
  if (!(await db.query("SELECT 1 FROM tasks WHERE id=$1 AND deleted_at IS NULL", [taskID])).rowCount) {
    throw Object.assign(new Error("任务不存在"), { statusCode: 404 });
  }
  const filter = filtered ? parseFilter(q) : {};
  delete filter.taskID;
  if (filter.q) filter.q = filter.q.replace(/[\\%_]/g, "\\$&");
  const { where, params } = findingWhere(filter);
  params.push(taskID);
  const param = `$${params.length}`;
  const current = `f.task_id=${param}`;
  const inherited = `f.task_id IN (SELECT source_task_id FROM task_relations WHERE task_id=${param}) AND f.task_id<>${param}`;
  const scope = ownership === "current" ? current : ownership === "inherited" ? inherited : `${current} OR (${inherited})`;
  return { where: `${where} AND (${scope})`, params };
}

// ─── 资产树（makeFindingsAssetTreeHandler）───────────────────────────────────

const TREE_FINDING_CAP = 3000;
const UNASSIGNED = "__none__";
const ASSET_KINDS = new Set(["root_domain", "subdomain", "ip", "service", "app", "endpoint"]);

interface TreeNodeAcc {
  key: string;
  parent?: string;
  kind: string;
  label: string;
  assetID?: number;
  companyID?: number;
  findings: Set<number>;
}

/** 按公司/根域→资产的资产树。形状对齐 FindingAssetTree/FindingAssetNode。 */
export function makeFindingsAssetTreeHandler(app: FastifyInstance) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<unknown> => {
    const db = () => app.db;
    const q = req.query as Record<string, string>;
    const { where, params } = findingWhere(parseFilter(q));

    const total = await db().query<{ n: string }>(`SELECT count(*) AS n FROM ${READABLE_FINDINGS} f${where}`, params);
    const { nodes, droppedKinds } = await findingTree(db(), where, params);
    const findingTotal = Number(total.rows[0]?.n ?? 0);
    return {
      nodes,
      finding_total: findingTotal,
      truncated: findingTotal > TREE_FINDING_CAP,
      ...(droppedKinds.size > 0 ? { dropped_kinds: [...droppedKinds] } : {}),
    };
  };
}

// Use exactly the same subtree membership before pagination, counting and export.
export async function filterFindingAssets(db: FastifyInstance["db"], where: string, params: unknown[], key: string) {
  const { agg } = await findingTree(db, where, params);
  params.push([...(agg.get(key)?.total ?? [])]);
  return where + ` AND f.id=ANY($${params.length}::bigint[])`;
}

async function findingTree(db: FastifyInstance["db"], where: string, params: unknown[]) {
    const { rows: findings } = await db.query<{id: number; severity: string; created_at: Date | string; asset_ids: unknown}>(
      `SELECT f.id, f.severity, f.asset_ids, f.created_at FROM ${READABLE_FINDINGS} f${where}
       ORDER BY f.created_at DESC, f.id DESC LIMIT $${params.length + 1}`, [...params, TREE_FINDING_CAP],
    );
    const assets = await findingAssetViews(db, findings);
    const rootDomainAsset = new Map<string, { key: string; companyID?: number; companyName: string }>();
    for (const views of assets.values()) {
      for (const { asset, label, port } of views) {
        if (asset.type === "root_domain" && !port) rootDomainAsset.set(label, {
          key: `a:${asset.id}`, companyID: Number(asset.company_id) || undefined, companyName: asset.company_name || "",
        });
      }
    }

    const nodes = new Map<string, TreeNodeAcc>();
    const createdDates = new Map<number, string>();
    const severities = new Map<number, string>();
    const droppedKinds = new Set<string>();

    const node = (key: string, init: Omit<TreeNodeAcc, "findings">): TreeNodeAcc => {
      let n = nodes.get(key);
      if (!n) {
        n = { ...init, findings: new Set() };
        nodes.set(key, n);
      }
      return n;
    };

    const companyNode = (id: number, label: string): TreeNodeAcc =>
      node(`c:${id}`, { key: `c:${id}`, kind: "company", label: label === "" ? `企业 #${id}` : label, companyID: id });

    const rootDomainNode = (domain: string): TreeNodeAcc => {
      const info = rootDomainAsset.get(domain);
      if (info) return node(info.key, { key: info.key, kind: "root_domain", label: domain });
      return node(`r:${domain}`, { key: `r:${domain}`, kind: "root_domain", label: domain });
    };

    for (const f of findings) {
      createdDates.set(f.id, f.created_at instanceof Date ? f.created_at.toISOString() : String(f.created_at));
      severities.set(f.id, f.severity);
      const views = assets.get(String(f.id)) ?? [];
      if (!views.length) {
        node(UNASSIGNED, { key: UNASSIGNED, kind: "none", label: "未关联资产" }).findings.add(f.id);
      }
      for (const { asset: a, label, port } of views) {
        const id = Number(a.id);
        const type = port && a.type !== "endpoint" ? "service" : a.type;
        if (!ASSET_KINDS.has(type)) {
          droppedKinds.add(type);
          node(UNASSIGNED, { key: UNASSIGNED, kind: "none", label: "未关联资产" }).findings.add(f.id);
          continue;
        }
        const companyID = a["company_id"] ? Number(a["company_id"]) : undefined;

        // 祖先链：subdomain/service/endpoint 挂根域；其余（root_domain/app/ip）直挂公司。
        let parentKey: string | undefined;
        let rootLabel = "";
        if (type === "subdomain" || type === "service" || type === "endpoint") {
          rootLabel = String(a["root_domain"] ?? "") || String(a["domain"] ?? "");
        }
        if (rootLabel !== "" && rootLabel !== label) {
          const rn = rootDomainNode(rootLabel);
          parentKey = rn.key;
          const info = rootDomainAsset.get(rootLabel);
          const rnCompany = info?.companyID ?? companyID;
          if (rnCompany !== undefined) {
            rn.parent = companyNode(rnCompany, info?.companyName || String(a["company_name"] ?? "")).key;
          }
        } else if (companyID !== undefined) {
          parentKey = companyNode(companyID, String(a["company_name"] ?? "")).key;
        }
        const key = port || type === "subdomain" ? `h:${label}` : `a:${id}`;
        const an = node(key, {
          key,
          kind: type,
          label,
          assetID: id,
          ...(companyID !== undefined ? { companyID } : {}),
        });
        if (parentKey && an.parent === undefined) an.parent = parentKey;
        an.findings.add(f.id);
      }
    }

    // 子树聚合（后序 DFS）：total/档位计数按 finding id 去重。
    const children = new Map<string, string[]>();
    for (const n of nodes.values()) {
      if (n.parent) {
        const list = children.get(n.parent) ?? [];
        list.push(n.key);
        children.set(n.parent, list);
      }
    }
    const agg = new Map<string, { total: Set<number>; last: string }>();
    const visit = (key: string): { total: Set<number>; last: string } => {
      const memo = agg.get(key);
      if (memo) return memo;
      const n = nodes.get(key)!;
      const total = new Set(n.findings);
      let last = "";
      for (const id of n.findings) {
        const ts = createdDates.get(id) ?? "";
        if (ts > last) last = ts;
      }
      for (const child of children.get(key) ?? []) {
        const sub = visit(child);
        for (const id of sub.total) total.add(id);
        if (sub.last > last) last = sub.last;
      }
      const out = { total, last };
      agg.set(key, out);
      return out;
    };
    const order = ["company", "root_domain", "subdomain", "ip", "app", "service", "endpoint", "none"];
    const out = [...nodes.values()]
      .sort((x, y) => {
        const ko = order.indexOf(x.kind) - order.indexOf(y.kind);
        return ko !== 0 ? ko : x.label.localeCompare(y.label);
      })
      .map((n) => {
        const a = visit(n.key);
        let critical = 0;
        let high = 0;
        let medium = 0;
        let low = 0;
        for (const id of a.total) {
          const s = severities.get(id) ?? "";
          if (s === "critical") critical += 1;
          else if (s === "high") high += 1;
          else if (s === "medium") medium += 1;
          else if (s === "low") low += 1;
        }
        return {
          key: n.key,
          ...(n.parent ? { parent: n.parent } : {}),
          kind: n.kind,
          label: n.label,
          ...(n.assetID !== undefined ? { asset_id: n.assetID } : {}),
          ...(n.companyID !== undefined ? { company_id: n.companyID } : {}),
          self: n.findings.size,
          total: a.total.size,
          critical,
          high,
          medium,
          low,
          last_found_at: a.last,
        };
      });

    return { nodes: out, agg, droppedKinds };
}

// ─── 导出（makeFindingsExportHandler：format=md/csv/json + scope/筛选）───────

function csvCell(v: string): string {
  const s = v ?? "";
  if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

export function makeFindingsExportHandler(app: FastifyInstance) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const db = () => app.db;
    const q = req.query as Record<string, string>;
    const format = (q["format"] ?? "md").toLowerCase();
    const scope = q["scope"] ?? "filtered";
    const document = format === "pdf" || format === "docx";
    const fullReport = q.report_revision !== undefined;
    if ((fullReport || document) && (
      (format !== "md-zip" && !document) || scope !== "selected" ||
      !/^[1-9]\d*$/.test(q.ids ?? "") || !/^[1-9]\d*$/.test(q.report_revision ?? "")
    )) {
      return reply.code(400).send({ error: "完整报告需要指定一条发现及其报告版本" });
    }
    if (!["md", "md-single", "md-zip", "csv", "json", "pdf", "docx"].includes(format)) {
      return reply.code(400).send({ error: `不支持的 format: ${format}` });
    }
    if (!["filtered", "all", "selected"].includes(scope)) {
      return reply.code(400).send({ error: `不支持的 scope: ${scope}` });
    }

    let where = "";
    let params: unknown[] = [];
    if (q.context_task !== undefined) {
      ({ where, params } = await taskFindingsWhere(db(), q, q.context_task, scope !== "all"));
    } else if (scope === "filtered") {
      const w = findingWhere(parseFilter(q));
      where = w.where;
      params = w.params;
    } else {
      where = ` WHERE true`;
    }
    if (scope === "filtered" && q.asset_scope) where = await filterFindingAssets(db(), where, params, q.asset_scope);
    if (scope === "selected") {
      const ids = (q["ids"] ?? "")
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (ids.length === 0) return reply.code(400).send({ error: "scope=selected 需要 ids（finding_id 逗号列表）" });
      params.push(ids);
      where += ` AND f.id=ANY($${params.length}::bigint[])`;
    }

    const exportLimit = 5000;
    const rows = await db().query(
      `SELECT f.id, f.task_id, f.node_id, COALESCE(f.name,'') AS name, COALESCE(f.vulnclass,'') AS vulnclass,
              COALESCE(f.severity,'') AS severity, COALESCE(f.status,'') AS status,
              COALESCE(f.summary,'') AS summary, COALESCE(f.evidence,'') AS evidence, f.created_at
       FROM ${READABLE_FINDINGS} f${where} ORDER BY f.created_at DESC, f.id DESC LIMIT ${q.context_task !== undefined ? exportLimit + 1 : exportLimit}`,
      params,
    );
    if (rows.rows.length > exportLimit) {
      return reply.code(400).send({ error: `一次最多导出 ${exportLimit} 条发现，请缩小筛选范围或勾选要导出的记录。` });
    }
    const currentIDs=rows.rows.filter(r=>Number(r.id)>0).map(r=>Number(r.id));
    const details=new Map((await db().query('SELECT id,reproduction,report,report_sections,report_revision,evidence_version,report_evidence_version FROM findings WHERE id=ANY($1::bigint[]) AND finding_readable(id)',[currentIDs])).rows.map(r=>[String(r.id),r]));
    if (fullReport && !details.has(q.ids!)) return reply.code(404).send({error:"发现不存在或不可访问"});
    const imageRows=(await db().query<{
      finding_id:string; id:string; step_id:string|null; caption:string; mime:string; position:number; blob_hash:string;
    }>('SELECT finding_id,id,step_id,caption,mime,position,blob_hash FROM finding_step_images WHERE finding_id=ANY($1::bigint[]) ORDER BY finding_id,position,id',[currentIDs])).rows;
    const imagesByFinding=new Map<string,typeof imageRows>();for(const image of imageRows){const key=String(image.finding_id),list=imagesByFinding.get(key)??[];list.push(image);imagesByFinding.set(key,list);}
    for(const row of rows.rows)Object.assign(row,details.get(String(row.id)));
    const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v ?? ""));
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

    if (format === "csv") {
      const head = "id,name,vulnclass,severity,status,task_id,created_at,summary";
      const lines = [head];
      for (const r of rows.rows) {
        lines.push(
          [
            String(r["id"]),
            csvCell(String(r["name"])),
            csvCell(String(r["vulnclass"])),
            csvCell(String(r["severity"])),
            csvCell(String(r["status"])),
            r["task_id"] === null ? "" : String(r["task_id"]),
            iso(r["created_at"]),
            csvCell(String(r["summary"])),
          ].join(","),
        );
      }
      reply.header("Content-Type", "text/csv; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="findings-export-${stamp}.csv"`);
      return lines.join("\r\n");
    }

    for(const f of rows.rows)f.reproduction=await projectReportReproduction(db(),f.reproduction as Reproduction|null,Number(f.task_id));
    if (fullReport) {
      const f = rows.rows[0]!;
      const evidence = await findingEvidence(db(),Number(f.id));
      const proofIDs = evidence.bindings.filter(binding => binding.role === 'proof').map(binding => binding.snapshot.id);
      const issues = reportEvidenceIssues(f.reproduction as Reproduction|null,proofIDs);
      if (String(f.report_revision) !== q.report_revision || Number(f.evidence_version) !== evidence.version || !isCompleteReport(f,issues)) {
        return reply.code(409).send({error:"报告已变化或材料不完整，请刷新后重新导出"});
      }
    }
    if (format === "json") {
      reply.header("Content-Type", "application/json; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="findings-export-${stamp}.json"`);
      return JSON.stringify(
        rows.rows.map((r) => ({
          id: String(r["node_id"] ?? r["id"]),
          finding_id: String(r["id"]),
          name: String(r["name"]),
          vulnclass: String(r["vulnclass"]),
          severity: String(r["severity"]),
          status: String(r["status"]),
          task_id: r["task_id"] === null ? null : String(r["task_id"]),
          summary: String(r["summary"]),
          evidence: String(r["evidence"]),
          reproduction:r.reproduction??null,report_sections:r.report_sections??null,report_issues:reportEvidenceIssues(r.reproduction as Reproduction|null),images:(imagesByFinding.get(String(r.id))??[]).map(({blob_hash,...meta})=>meta),
          created_at: iso(r["created_at"]),
        })),
        null,
        2,
      );
    }

    if (document) {
      const { prepareReportImage, parseReportDocument } = await import('../../evidence/report-document.js');
      const f = rows.rows[0]!;
      const images = imagesByFinding.get(String(f.id)) ?? [];
      const packets = reportPacketImages(String(f.id),f.reproduction as Reproduction|null);
      const imagePath = (id: string) => `assets/${id}`;
      const embedded = new Map<string, Awaited<ReturnType<typeof prepareReportImage>>>();
      let imageBytes = 0;
      for (const {image,step} of packets) {
        const original=await renderReportPacketImage(db(),Number(f.task_id),step);
        imageBytes+=original.length;
        if (imageBytes > 120 * 1024 * 1024) {
          return reply.code(413).send({ error: "报告截图过大，请减少截图后重新导出" });
        }
        embedded.set(imagePath(image.id),await prepareReportImage(original));
      }
      for (const image of images) {
        try {
          const original = await readBlob(db(), String(image.blob_hash));
          const prepared = await prepareReportImage(original);
          imageBytes += Math.max(original.length, prepared.bytes.length);
          embedded.set(imagePath(String(image.id)), prepared);
        } catch {
          return reply.code(409).send({ error: "报告截图不可用，请检查附件后重新导出" });
        }
        if (imageBytes > 120 * 1024 * 1024) {
          return reply.code(413).send({ error: "报告截图过大，请减少截图后重新导出" });
        }
      }
      let markdown = assembleReport(f, [...packets.map(entry=>entry.image),...images], imagePath);
      if ((f.reproduction as Reproduction | null)?.steps.some(step => step.traffic_id && step.packet_state === 'complete')) {
        markdown += '\n> 完整原始报文可从同一报告的 Markdown ZIP 中获取。\n';
      }
      const blocks = parseReportDocument(markdown, embedded);
      const bytes = format === "pdf"
        ? await (await import('../../evidence/report-pdf.js')).renderReportPdf(blocks)
        : await (await import('../../evidence/report-word.js')).renderReportWord(blocks);
      const type = format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      return reply.type(type)
        .header("Cache-Control", "private, no-store")
        .header("Content-Disposition", `attachment; filename="finding-${q.ids}-report-${stamp}.${format}"`)
        .send(bytes);
    }

    const lines:string[]=rows.rows.length===1?[]:['# 发现导出',''],files:Array<{name:string;bytes:Buffer}>=[];
    let attachmentBytes=0;
    function addAttachment(name:string,bytes:Buffer){
      attachmentBytes+=bytes.length;
      if(attachmentBytes>120*1024*1024)throw Object.assign(new Error('证据附件过大，请缩小导出范围'),{statusCode:413});
      files.push({name,bytes});
    }
    for(const f of rows.rows){
      if(lines.length)lines.push('---','');
      const attached=imagesByFinding.get(String(f.id))??[];
      const packets=reportPacketImages(String(f.id),f.reproduction as Reproduction|null);
      const images=[...packets.map(entry=>entry.image),...attached];
      const available:typeof images=packets.map(entry=>entry.image);
      if(format==='md-zip'){
        for(const {image,step} of packets) {
          addAttachment(`assets/${image.id}.png`,await renderReportPacketImage(db(),Number(f.task_id),step));
        }
      }
      for(const image of attached){
        if(format==='md-zip'){
          try{addAttachment('assets/'+image.id+'.'+String(image.mime).split('/')[1],await readBlob(db(),String(image.blob_hash)));available.push(image);}
          catch(e){if((e as {statusCode?:number}).statusCode===413)throw e;
            if(fullReport)return reply.code(409).send({error:"报告截图不可用，请检查附件后重新导出"});
            lines.push(`> 截图 ${image.id} 不可用。`);}
        }else available.push(image);
      }
      const packetFiles=new Map<string,string>();
      if(format==='md-zip'){
        const repro=f.reproduction as Reproduction|null;
        for(const step of repro?.steps??[]){
          if(!step.traffic_id||step.packet_state!=='complete'||packetFiles.has(step.traffic_id+':request'))continue;
          const snapshot=await evidenceSnapshot(db(),step.traffic_id,Number(f.task_id));
          for(const side of ['request','response'] as const){
            const name='packets/'+encodeURIComponent(String(f.id))+'/'+encodeURIComponent(step.traffic_id)+'-'+side+'.http';
            addAttachment(name,await downloadEvidencePacket(db(),snapshot,side));
            packetFiles.set(step.traffic_id+':'+side,name);
          }
        }
      }
      const imageURL=format==='md-zip'?(id:string)=>'assets/'+id+'.'+String(images.find(i=>i.id===id)?.mime).split('/')[1]:undefined;
      lines.push(assembleReport(f,available,imageURL,(id,side)=>packetFiles.get(id+':'+side)),'');
    }
    const filename=fullReport?`finding-${q.ids}-report`:'findings-export';
    if(format==='md-zip')return reply.type('application/zip').header('Content-Disposition',`attachment; filename="${filename}-${stamp}.zip"`).send(reportZip([{name:'report.md',bytes:Buffer.from(lines.join('\n'))},...files]));
    lines.push('> 离线获取证据附件时，请导出 Markdown ZIP。');
    reply.header("Content-Type", "text/markdown; charset=utf-8");
    reply.header("Content-Disposition", `attachment; filename="findings-export-${stamp}.md"`);
    return lines.join("\n");
  };
}

// ─── 深挖（registerFindingsExtraRoutes：POST /:id/deepen）────────────────────

export function registerFindingsExtraRoutes(app: FastifyInstance): void {
  const db = () => app.db;

  async function findingByAnyId(idStr: string, recordOnly = false): Promise<Record<string, unknown> | null> {
    const id = Number(idStr);
    if (!Number.isInteger(id)) return null;
    let res = await db().query(`SELECT * FROM findings WHERE ${recordOnly ? "id" : "node_id"}=$1 AND finding_readable(id)`, [id]);
    if (!recordOnly && res.rows.length === 0) res = await db().query(`SELECT * FROM findings WHERE id=$1 AND finding_readable(id)`, [id]);
    return res.rows[0] ?? null;
  }

  // POST /api/exploration/findings/:id/deepen — 以该漏洞为 parent 派一条深挖意图并唤醒引擎。
  app.post("/api/exploration/findings/:id/deepen", async (req, reply) => {
    const p = req.params as { id: string };
    const b = (req.body ?? {}) as Record<string, unknown>;
    const description = typeof b["description"] === "string" ? b["description"].trim() : "";
    if (description === "") return reply.code(400).send({ error: "description 不能为空" });
    const row = await findingByAnyId(p["id"]!, (req.query as {id_kind?:string}).id_kind === "record");
    if (!row) return reply.code(404).send({ error: "漏洞不存在" });

    const taskID = Number(row["task_id"] ?? 0);
    const taskRes = await db().query<{ exploration_id: number; queued: boolean }>(
      `SELECT exploration_id, queued FROM tasks WHERE id=$1 AND deleted_at IS NULL`,
      [taskID],
    );
    const task = taskRes.rows[0];
    if (!task) return reply.code(404).send({ error: "漏洞所属任务不存在或已删除" });

    const nodeID = Number(row["node_id"] ?? 0);
    const title = String(row["name"] ?? "") !== "" ? String(row["name"]) : String(row["vulnclass"] ?? "") || `#${String(row["id"])}`;
    const anchors = (Array.isArray(row["asset_ids"]) ? (row["asset_ids"] as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);
    const payload: Record<string, unknown> = {
      summary: `[漏洞深挖] ${title}（finding #${String(row["id"])}）：${description}`,
    };
    if (nodeID > 0) payload["parent_id"] = nodeID;

    const s = db().exploration(Number(task.exploration_id));
    const { id: intentID, created } = await s.addIntentDeduplicated(payload, 8, anchors, "user");
    if (created && nodeID > 0) await s.link(nodeID, RelDerivedFrom, intentID);
    // 派发：任务在引擎中 → 踢一轮；不在 → 只落库（下次启动由 frontier 领取）。
    app.engine.notify(taskID);

    const node = await s.getNode(intentID).catch(() => null);
    return {
      task_id: String(taskID),
      intent_id: String(intentID),
      state: node?.state ?? "open",
      queued: task.queued === true,
    };
  });
}
