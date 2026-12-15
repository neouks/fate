import {assetFilterProperties,resolveAssetFilter,type AssetFilter} from '../db/asset-context.js';
import { domainTool } from "./define.js";
import { batchWriteError, ToolResultError } from "./errors.js";
import type { ToolRunContext } from "./context.js";
import { writeAssets } from "../db/asset-write.js";
import { ASSET_TYPES, queryAssets, type AssetRow } from "../db/asset-query.js";
import { ASSET_DSL_HELP } from "../db/asset-dsl.js";
import {unicodeLength,unicodeSlice} from '../unicode.js';
import {assertToolBinding} from '../agent/tool-registry.js';
const string = { type: "string" },
	strings = { type: "array", items: string },
	objects = { type: "array", items: { type: "object" } };
const nonBlank = {type:"string",pattern:"\\S"};
const ipAddress = {type:'string',anyOf:[{format:'ipv4'},{format:'ipv6'}],description:'IPv4/IPv6 地址；域名使用 domain'};
const requiredAssetFields = (...fields: string[]) => ({
  required: fields,
  properties: Object.fromEntries(fields.map(field => [field, nonBlank])),
});
export const assetInputSchema = {
	type: "object",
	required: ["type"],
  oneOf: [
    {properties:{type:{enum:["root_domain","subdomain"]},domain:nonBlank},required:["domain"]},
    {properties:{type:{const:"ip"},ip:nonBlank},required:["ip"]},
    {properties:{type:{const:"app"}},anyOf:[requiredAssetFields("app_name"),requiredAssetFields("name")]},
    {properties:{type:{const:"endpoint"},url:nonBlank,method:nonBlank},required:["url","method"]},
    {properties:{type:{const:"service"}},anyOf:[
      requiredAssetFields("url"),{
        required:["port","service_name"],properties:{service_name:nonBlank},
        anyOf:[requiredAssetFields("domain"),requiredAssetFields("ip")],
      },
    ]},
  ],
	properties: {
		type: { type: "string", enum: ASSET_TYPES },
		domain: string,
		icp: string,
		record_type: string,
		record_value: {
			anyOf: [strings, string],
			description: "DNS 值数组；旧字符串兼容为单项数组",
		},
		ip: ipAddress,
		bound_domains: strings,
		open_ports: {
			type: "array",
			items: {
				type: "object",
				required: ["port"],
				properties: {
					port: { type: "integer", minimum: 1, maximum: 65535 },
					service: string,
				},
			},
		},
		app_name: string,
		name: { ...string, description: "app_name 的历史别名" },
		bundle_id: string,
		category: string,
		description: string,
		app_icp: string,
		company_id: { type: "integer", minimum: 1 },
		url: nonBlank,
		service_ip: ipAddress,
		service_name: string,
		port: { type: "integer", minimum: 1, maximum: 65535 },
		technologies: strings,
		status_code: { type: "integer" },
		content_length: { type: "integer" },
		page_title: string,
		favicon_mmh3: string,
		auth: objects,
		method: string,
		params: {
			type: "array",
			items: {
				type: "object",
				required: ["location", "name"],
				properties: { location: string, name: string, value: {}, type: string },
			},
		},
		related: {
			type: "boolean",
			description: "默认 true；false 仅登记发现，不自动扩展测试范围",
		},
	},
};
export function insertAssetsTool(ctx: ToolRunContext) {
	return domainTool<{ assets?: unknown[]; items?: unknown[] }>(
		{
			name: "insert_assets",
			description:
				"发现资产时立即写入资产图。assets 按 type 填写原始观察：root_domain/subdomain 用 domain；ip 用 ip；HTTP service 用 url；其他 service 用 domain/ip、port、service_name；endpoint 必须 url、method；app 用 app_name。record_value 是数组，params/auth/technologies 追加合并。返回逐项 results/errors，成功记录立即可读。探索结论用 record_fact。",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {
					assets: { type: "array", minItems: 1, items: assetInputSchema },
					items: {
						type: "array",
						minItems: 1,
						items: assetInputSchema,
						description: "历史 assets 别名；不能同时提供",
					},
				},
				oneOf: [{ required: ["assets"] }, { required: ["items"] }],
			},
			transactional: false,
			async run(args, c) {
				if (args.assets && args.items)
					throw new Error("assets/items 只能提供一种");
				const items = args.assets ?? args.items;
				if (!Array.isArray(items) || !items.length)
					throw new Error("assets 必须是非空数组");
				if (c.role === "worker" && (!c.intentID || !c.workerName))
					throw new Error("缺少 Worker 写回身份");
				const receipt = await writeAssets(c.db, items, {
					expID: c.expID,
					taskID: c.taskID,
					intentID: c.intentID,
					agent: c.workerName ?? c.role,
					callID: c.toolCallID,
					session: String(c.conversationID ?? c.mainSegment ?? ""),
					signal: c.signal,
					assertOwnership: c.hooks.assertOwnership,
				});
				if (!receipt.inserted) throw batchWriteError("本批资产均未保存", receipt, receipt.errors);
				return receipt;
			},
		},
		ctx,
	);
}
const searchProperties = {
  ...assetFilterProperties,
	dsl: {
		type: "string",
		description: ASSET_DSL_HELP,
	},
	type: { type: "string", enum: ASSET_TYPES, description: "资产类型精确过滤；也可写入 dsl，如 type==endpoint。与 dsl 同时提供时取交集。" },
	untested: { type: "boolean", description: "true 查询覆盖范围内缺少明确测试记录的资产，可与 type、dsl 组合。与 DSL 的 tested==false 同口径，均要求覆盖度已启用且角色已绑定未测资产查询。" },
	limit: { type: "integer", minimum: 1, maximum: 50 },
	offset: { type: "integer", minimum: 0 },
};
export function assetSearchTool(ctx: ToolRunContext) {
	return domainTool<AssetFilter & {
		dsl?: string;
		type?: string;
		untested?: boolean;
		limit?: number;
		offset?: number;
	}>(
		{
			name: "asset_search",
			description:
				"检索本任务及直接来源任务的资产摘要。普通检索必须提供非空 dsl；untested=true 可直接查覆盖范围内未测资产。默认10、最多50，使用 next_offset 续页，详情用 asset_get。",
			parameters: { type: "object", properties: searchProperties },
			readOnly: true,
			async run(a, c) {
				if (!a.untested && !a.dsl?.trim() && a.asset_id===undefined)
					throw new Error(
						"需要 dsl；已知 ID 使用 asset_get，未测使用 untested=true",
					);
				if (c.taskID <= 0) {
					if (a.untested) throw new Error("覆盖状态筛选需要指定任务");
					return { assets: [], total: 0, count: 0, has_more: false };
				}
        const focus=await resolveAssetFilter(c,a,!!a.dsl||a.untested===true);
				const result = await queryAssets(c.db, {
					taskID: c.taskID,
					type: a.type,
					dsl: a.dsl,
          ids:focus,
					untested: a.untested,
					limit: a.limit ?? 10,
					offset: a.offset ?? 0,
					summary: true,
				}, () => assertToolBinding(c.db,c.role,'list_untested_assets'));
				return {
					...result,
					...(result.next_offset !== undefined ? {
						next: { asset_id:a.asset_id,scope:a.scope,dsl: a.dsl, type: a.type, untested: a.untested, limit: a.limit ?? 10, offset: result.next_offset },
					} : {}),
				};
			},
		},
		ctx,
	);
}
const assetDetailFields = ['identity', 'fingerprint', 'dns', 'params', 'auth', 'extra'] as const;
type AssetDetailField = typeof assetDetailFields[number];

function groups(a: AssetRow, fields: readonly AssetDetailField[]) {
	const pick = (keys: string[]) =>
		Object.fromEntries(keys.map((k) => [k, a[k] ?? null]));
	const all: AssetRow = {
		identity: pick([
			"domain",
			"root_domain",
			"ip",
			"url",
			"port",
			"method",
			"app_name",
			"bundle_id",
			"company_id",
		]),
		fingerprint: pick([
			"page_title",
			"status_code",
			"content_length",
			"technologies",
			"service_name",
			"service_type",
			"favicon_mmh3",
		]),
		dns: pick(["record_type", "record_value", "bound_domains", "open_ports"]),
		params: a.params ?? [],
		auth: a.auth ?? [],
		extra: a.extra ?? {},
	};
	return Object.fromEntries(fields.map((k) => [k, all[k]]));
}
export function assetGetTool(ctx: ToolRunContext) {
	return domainTool<{
    asset_id?:number;
		ids?: number[];
		fields?: AssetDetailField[];
		field?: string;
		index?: number;
		offset?: number;
		max_chars?: number;
	}>(
		{
			name: "asset_get",
			description:
				"按 ids 读取1..5个资产。fields 默认 identity/fingerprint；dns、params、auth、extra 按需显式选择。field 使用 JSON Pointer；按返回 next 续读。max_chars 为整批正文字符上限，默认8000，最多24000。",
			parameters: {
				type: "object",
				oneOf:[{required:["ids"],not:{required:["asset_id"]}},{required:["asset_id"],not:{required:["ids"]}}],
				properties: {
          asset_id:{...assetFilterProperties.asset_id,description:'可选，按单个资产 ID 精确读取详情，不展开下属资产；与 ids 互斥。'},
					ids: {
						type: "array",
						minItems: 1,
						maxItems: 5,
						items: { type: "integer", minimum: 1 },
					},
					fields: {
						type: "array",
						minItems: 1, maxItems: 6, uniqueItems: true,
						items: {
							type: "string",
							enum: assetDetailFields,
						},
					},
					field: {type:"string",pattern:"^(/|$)",description:"JSON Pointer；例如 /auth/0 需同时选择 fields:[auth]。空字符串读取已选分组索引。"},
					index: { type: "integer", minimum: 0, description:"对象或数组成员偏移，文本字段使用 offset" },
					offset: { type: "integer", minimum: 0, description:"文本字段的 Unicode 字符偏移，对象或数组使用 index" },
					max_chars: { type: "integer", minimum: 1, maximum: 24000, description:"整批正文字符上限，同时受序列化输出预算约束；按返回的 next 续读" },
				},
			},
			readOnly: true,
			async run(a, c) {
				const ids = [...new Set(a.asset_id!==undefined?[a.asset_id]:a.ids??[])],
					fields: AssetDetailField[] = a.fields ?? ["identity", "fingerprint"];
				if (
					ids.length < 1 ||
					ids.length > 5 ||
					ids.some((id) => !Number.isSafeInteger(id) || id <= 0)
				)
					throw new Error("ids 须为1..5个正整数");
				if (!fields.length || new Set(fields).size !== fields.length || fields.some(f => !assetDetailFields.includes(f))) {
					throw new ToolResultError('fields 必须包含不同的已声明分组', { error_code: 'ASSET_FIELDS_INVALID' });
				}
				if (a.field && !a.field.startsWith("/"))
					throw new Error("field 必须为 JSON Pointer");
				const budget = a.max_chars ?? 8000,
					// Reserve output room for coordinates and partial-failure receipts.
					share = Math.min(Math.floor(budget / ids.length),Math.floor(18000 / ids.length / 6));
				if (
					!Number.isSafeInteger(budget) || budget < 1 || budget > 24000 ||
					[a.index, a.offset].some(
						(v) => v !== undefined && (!Number.isSafeInteger(v) || v < 0),
					)
				)
					throw new Error("读取窗口无效");
				if (!share) throw new ToolResultError('max_chars 小于资产项数，无法分配读取窗口', {
					error_code: 'ASSET_READ_BUDGET_TOO_SMALL', minimum_max_chars: ids.length,
				});
				const rows =
					c.taskID > 0
						? (await queryAssets(c.db, { taskID: c.taskID, ids, limit: 5 }))
								.assets
						: [];
				const aliases = (
					await c.db.query(
						"SELECT old_id,asset_id FROM asset_id_aliases WHERE old_id=ANY($1::bigint[])",
						[ids],
					)
				).rows;
				const assets = ids.map((id) => {
						const canonical = Number(
							aliases.find((r) => Number(r.old_id) === id)?.asset_id ?? id,
						);
						const row = rows.find((r) => r.id === canonical);
						if (!row) return { asset_id: id, error: "资产不可用" };
						let value: any = groups(row, fields);
						for (const part of (a.field ?? "").split("/").slice(1)) {
							const k = part.replaceAll("~1", "/").replaceAll("~0", "~");
							value =
								value && typeof value === "object" && Object.hasOwn(value, k)
									? value[k]
									: undefined;
						}
						const out: AssetRow = {
							id: canonical,
							asset_id: canonical,
							version: row.content_version,
							...(canonical !== id ? { requested_id: id } : {}),
							type: row.type,
							source_task_id: row.source_task_id,
							inherited: row.inherited,
						};
						if (value === undefined) {
							out.error = "字段不存在或未选择所属 fields";
							out.details = {error:out.error};
							out.read_options = assetDetailFields.map(group=>({ids:[id],fields:[group],field:"/"+group,index:0,offset:0,max_chars:budget}));
							return out;
						}
						const next = {
							ids: [id],
							fields,
							field: a.field ?? "",
							index: a.index ?? 0,
							offset: a.offset ?? 0,
							max_chars: budget,
						};
						const text = typeof value === 'string';
						const collection = value !== null && typeof value === 'object';
						if ((!text && next.offset > 0) || (!collection && next.index > 0)) {
							out.error = '读取坐标与选定字段类型不匹配';
							out.error_code = 'ASSET_READ_COORDINATE_INVALID';
							out.read_options = [{ ...next, index: 0, offset: 0 }];
							return out;
						}
						if (typeof value === "string") {
							const total = unicodeLength(value),
								offset = a.offset ?? 0;
							out.details = {
								value: unicodeSlice(value,offset,offset+share),
								offset,
								offset_unit: 'unicode_codepoints',
								total_chars: total,
							};
							if (offset + share < total) {
								out.details.next_offset = offset + share;
								out.next = { ...next, offset: offset + share };
							}
						} else if (value !== null && typeof value === "object") {
							const entries = Array.isArray(value)
								? value.map((v, i) => [String(i), v] as const)
								: Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
							const index = a.index ?? 0,
								per = Math.max(1, Math.floor(share / 20));
							out.details = {
								index,
								total_entries: entries.length,
								entries: entries.slice(index, index + 20).map(([key, v]) => {
									const field =
										(a.field ?? "") +
										"/" +
										key.replaceAll("~", "~0").replaceAll("/", "~1");
									return unicodeLength(JSON.stringify(v)) <= per
										? { field, value: v }
										: {
												field,
												deferred: true,
												type: Array.isArray(v) ? "array" : typeof v,
												read: {...next,field,index:0,offset:0},
											};
								}),
							};
							if (index + 20 < entries.length) {
								out.details.next_index = index + 20;
								out.next = { ...next, index: index + 20 };
							}
						} else out.details = { value };
						return out;
					});
				const failed=assets.filter(item=>item.error).length;
				if(failed)throw new ToolResultError(`${failed}/${assets.length} 个资产读取失败；成功项已保留，只重试失败项。`,{assets});
				return {assets};
			},
		},
		ctx,
	);
}
export function listAssetsTool(ctx: ToolRunContext) {
	return domainTool<AssetFilter & {
		type?: string;
		dsl?: string;
		untested?: boolean;
		id?: number;
		ids?: number[];
		limit?: number;
		offset?: number;
	}>(
		{
			name: "list_assets",
			description:
				"历史资产检索兼容入口，新会话使用 asset_search / asset_get。",
			parameters: {
				type: "object",
				properties: {
					...searchProperties,
					id: { type: "integer", minimum: 1, description: "单个资产 ID，与 ids 互斥" },
					ids: { type: "array", items: { type: "integer", minimum: 1 }, description: "多个资产 ID，与 id 互斥" },
				},
			},
			readOnly: true,
			async run(a, c) {
				if(a.asset_id!==undefined&&(a.ids!==undefined||a.id!==undefined))throw new ToolResultError('asset_id、id、ids 只能提供一种', {error_code:'ASSET_SELECTORS_CONFLICT'});
				if (a.id !== undefined && a.ids !== undefined) {
					throw new ToolResultError('id 与 ids 只能提供一个', { error_code: 'ASSET_SELECTORS_CONFLICT' });
				}
				if ((a.id !== undefined && (!Number.isSafeInteger(a.id) || a.id <= 0)) ||
					a.ids?.some(id => !Number.isSafeInteger(id) || id <= 0)) {
					throw new ToolResultError('资产 ID 必须是正整数', { error_code: 'ASSET_ID_INVALID' });
				}
				if (c.taskID <= 0) return { assets: [], total: 0, count: 0 };
        const focus=await resolveAssetFilter(c,a,!!a.dsl||a.untested===true||a.id!==undefined||a.ids!==undefined);
				const r = await queryAssets(c.db, {
					taskID: c.taskID,
					type: a.type,
					dsl: a.dsl,
					untested: a.untested,
					ids: a.ids ?? (a.id !== undefined ? [a.id] : focus?.length||a.scope==='current_assets'||a.asset_id!==undefined?focus:undefined),
					limit: Math.min(50, a.limit ?? 20),
					offset: a.offset,
					summary: true,
				}, () => assertToolBinding(c.db,c.role,'list_untested_assets'));
				return {
					...r,
					assets: r.assets.map((x) => ({
						...x,
						host: x.domain || x.ip || x.url || x.app_name || x.bundle_id,
						title: x.page_title,
						status: x.status_code,
					})),
				};
			},
		},
		ctx,
	);
}
export function listUntestedAssetsTool(ctx: ToolRunContext) {
 return domainTool<{type?:string;dsl?:string;untested?:boolean;limit?:number;offset?:number}>({
  name:'list_untested_assets',readOnly:true,
  description:'未测资产查询兼容入口；dsl/type 与未测条件取交集，按 next_offset 续页。新会话使用 asset_search(untested=true)。',
  parameters:{type:'object',properties:{...searchProperties,untested:{type:'boolean',const:true,description:'本入口固定查询未测资产，省略或 true'}}},
  async run(a,c){
   if(a.untested===false)throw new Error('本入口只查询未测资产；普通检索使用 asset_search');
   return queryAssets(c.db,{taskID:c.taskID,type:a.type,dsl:a.dsl,untested:true,limit:a.limit??10,offset:a.offset??0,summary:true},
    ()=>assertToolBinding(c.db,c.role,'list_untested_assets'));
  },
 },ctx);
}

interface AddTaskScopeArgs {
	kind: "root_domain" | "subdomain" | "ip" | "cidr" | "keyword";
	value: string;
	reason?: string;
}

export function addTaskScopeTool(ctx: ToolRunContext) {
	return domainTool<AddTaskScopeArgs>(
		{
			name: "add_task_scope",
			description:
				"把资产纳入本任务测试范围（覆盖度分母）。planner 判定某类资产该测但不在范围内时使用；" +
				"登记后可直接继续探索。",
			promptSnippet: "扩展任务测试范围",
			parameters: {
				type: "object",
				properties: {
					kind: {
						type: "string",
						enum: ["root_domain", "subdomain", "ip", "cidr", "keyword"],
					},
					value: { type: "string", description: "域名/IP/CIDR/关键词" },
					reason: { type: "string", description: "为什么纳入范围（可追溯）" },
				},
				required: ["kind", "value"],
			},
			async run(args, c) {
				await c.db
					.taskScope()
					.addAgentScope(
						c.taskID,
						args.kind,
						args.value,
						args.reason ?? "",
						"agent",
					);
				return { added: true, kind: args.kind, value: args.value };
			},
		},
		ctx,
	);
}
