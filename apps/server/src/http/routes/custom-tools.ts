import {registerToolHistoryRoutes} from './tool-call-history.js';
import {beginCustomToolTest,customToolUsageStats} from '../../db/custom-tool-usage.js';
import {toolCallStats,emptyToolCallStats} from '../../db/tool-call-stats.js';
import {pythonInterpreter,runProgram} from '../../config/execution.js';
import {targetProxy} from '../../egress/upstream.js';
import {targetFetch} from '../../evidence/target-transport.js';
import {CUSTOM_TOOL_KINDS} from '../../agent/tool-registry.js';
import {BASH_COMMAND_SCHEMA,bashCommand,customBashExecutor,validateToolPath,toolPathEnvironment} from '../../tools/custom-bash.js';
import {customToolTimeout} from '../../tools/custom-timeout.js';
import {registerToolFileRoutes} from './tool-files.js';
// 批次 C5：自定义工具（tools 表 kind!=builtin 行）CRUD + 一次性测试执行。
// 对齐前端 web/src/lib/api.ts 的 createCustomTool/updateCustomTool/deleteCustomTool/testCustomTool。
// GET /api/tools 已由 routes/config.ts 返回全部行（含 custom），此处不重复注册。
// Bash 仅保存调用说明与宿主超时；模型提交完整 command。

import { mkdirSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";

interface CustomToolInput {
  key: string;
  description: string;
  schema: Record<string, unknown>;
  enabled: boolean;
  kind: string;
  exec: Record<string, unknown>;
}

/** 从请求体解析自定义工具字段（宽松：缺省按零值）。 */
async function parseToolBody(b: Record<string, unknown>): Promise<CustomToolInput | { error: string }> {
  if('agents' in b)return {error:'请在资源授权中管理 Agent 绑定'};
  const key = typeof b["key"] === "string" ? b["key"].trim() : "";
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(key)) return { error: "名称支持大小写字母、数字、下划线、点和连字符，不能以点或连字符开头，最多 128 字符" };
  const kind = String(b["kind"] ?? "bash");
  if (!CUSTOM_TOOL_KINDS.has(kind)) return { error: `kind 仅支持 ${[...CUSTOM_TOOL_KINDS].join("|")}` };
  const parsed: CustomToolInput = {
    key,
    description: typeof b["description"] === "string" ? b["description"] : "",
    schema: (typeof b["schema"] === "object" && b["schema"] !== null && !Array.isArray(b["schema"])
      ? (b["schema"] as Record<string, unknown>)
      : {}),
    enabled: b["enabled"] !== false,
    kind,
    exec: (typeof b["exec"] === "object" && b["exec"] !== null && !Array.isArray(b["exec"])
      ? (b["exec"] as Record<string, unknown>)
      : {}),
  };
  try { parsed.exec.timeout_ms = customToolTimeout(parsed.exec.timeout_ms); }
  catch (error) { return { error: (error as Error).message }; }
  if (kind === "bash") {
    if (!parsed.description.trim()) return { error: "请填写工具用法/说明" };
    if (typeof parsed.exec.when_to_use !== "string" || !parsed.exec.when_to_use.trim()) return { error: "请填写何时调用" };
    try {
      parsed.exec = { when_to_use: parsed.exec.when_to_use.trim(), timeout_ms: parsed.exec.timeout_ms, tool_path: await validateToolPath(parsed.exec.tool_path) };
    } catch (error) { return { error: (error as Error).message }; }
    parsed.schema = structuredClone(BASH_COMMAND_SCHEMA);
  }
  return parsed;
}

/** 受控测试目录：directory 提供且在 dataDir 内 → 用之；否则临时目录。 */
function testWorkdir(app: FastifyInstance, directory: string): string {
  if (directory.trim() === "") {
    return path.join(app.dataDir, "tmp", "tool-test");
  }
  const resolved = path.resolve(directory);
  const allowed = path.resolve(app.dataDir);
  if (resolved === allowed || resolved.startsWith(allowed + path.sep)) return resolved;
  return path.join(allowed, "tmp", "tool-test");
}

export function registerCustomToolRoutes(app: FastifyInstance): void {
  const db = () => app.db;
  registerToolFileRoutes(app);
  registerToolHistoryRoutes(app);

  app.get('/api/tools/usage-stats',async (_req,reply)=>{
    reply.header('Cache-Control','no-store');
    const rows=(await db().query('SELECT key,registration_id::text,system,kind FROM tools')).rows;
    const [builtin,custom]=await Promise.all([toolCallStats(db(),rows.filter(r=>r.system||r.kind==='builtin').map(r=>String(r.key))),customToolUsageStats(db())]);
    return {tools:rows.map(row=>({key:row.key,registration_id:row.registration_id,...emptyToolCallStats,
      ...(row.system||row.kind==='builtin'?builtin.get(String(row.key)):custom.get(String(row.registration_id)))}))};
  });

  // ─── CRUD ─────────────────────────────────────────────────────────────────

  app.post("/api/tools/custom", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const parsed = await parseToolBody(b);
    if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
    const created = await db().query(
      `INSERT INTO tools(key, system, description, schema, agents, enabled, kind, exec)
       VALUES ($1, false, $2, $3::jsonb, $4::jsonb, $5, $6, $7::jsonb)
       ON CONFLICT (key) DO NOTHING RETURNING key`,
      [
        parsed.key,
        parsed.description,
        JSON.stringify(parsed.schema ?? {}),
        JSON.stringify([]),
        parsed.enabled,
        parsed.kind,
        JSON.stringify(parsed.exec ?? {}),
      ],
    );
    if (created.rows.length === 0) return reply.code(409).send({ error: `工具 key ${parsed.key} 已存在` });
    return reply.code(201).send({ key: parsed.key });
  });

  app.put("/api/tools/custom/:key", async (req, reply) => {
    const key = (req.params as { key: string }).key;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cur = await db().query(`SELECT system,registration_id FROM tools WHERE key=$1`, [key]);
    if (cur.rows.length === 0) return reply.code(404).send({ error: `工具 ${key} 不存在` });
    if (cur.rows[0]!["system"] === true) return reply.code(400).send({ error: "内置工具不可用自定义工具接口修改" });
    const parsed = await parseToolBody({ ...b, key: b.key === undefined ? key : b.key });
    if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
    try {
      const updated = await db().transaction(async tx => {
        const result = await tx.query(
        `UPDATE tools SET description=$2, schema=$3::jsonb, enabled=$4, kind=$5, exec=$6::jsonb, key=$8 WHERE key=$1 AND registration_id=$7 AND NOT system RETURNING key`,
        [
          key,
          parsed.description,
          JSON.stringify(parsed.schema ?? {}),
          parsed.enabled,
          parsed.kind,
          JSON.stringify(parsed.exec ?? {}),
          cur.rows[0]!.registration_id,
          parsed.key,
        ],
      );
        // Grants and registration stay on the same row. Historical calls keep their original name.
        if (result.rows.length && parsed.key !== key) {
          const triggers = await tx.query("SELECT id,tool_names FROM agent_triggers WHERE tool_names<>'' FOR UPDATE");
          for (const row of triggers.rows) {
            const original=String(row.tool_names), json=original.trim().startsWith('[');
            let names: unknown;
            try { names=json?JSON.parse(original):original.split(',').map(name=>name.trim()); } catch { continue; }
            if (!Array.isArray(names) || !names.includes(key)) continue;
            const renamed=names.map(name=>name===key?parsed.key:name);
            await tx.query('UPDATE agent_triggers SET tool_names=$2 WHERE id=$1',[row.id,json?JSON.stringify(renamed):renamed.join(',')]);
          }
        }
        return result;
      });
      if (updated.rows.length === 0) return reply.code(404).send({ error: `工具 ${key} 不存在` });
      return { ok: true, key: parsed.key };
    } catch (error) {
      if ((error as {code?:string}).code === '23505') return reply.code(409).send({error:`工具名称 ${parsed.key} 已存在`});
      throw error;
    }
  });

  app.delete("/api/tools/custom/:key", async (req, reply) => {
    const key = (req.params as { key: string }).key;
    const res = await db().query(`DELETE FROM tools WHERE key=$1 AND system=false RETURNING key`, [key]);
    if (res.rows.length === 0) return reply.code(404).send({ error: `自定义工具 ${key} 不存在` });
    return { deleted: String(res.rows[0]!["key"]) };
  });

  // ─── 一次性测试执行 ───────────────────────────────────────────────────────

  const executeTest = async (b: Record<string, unknown>, signal: AbortSignal) => {
    const kind = String(b["kind"] ?? "");
    const exec = (typeof b["exec"] === "object" && b["exec"] !== null && !Array.isArray(b["exec"])
      ? (b["exec"] as Record<string, unknown>)
      : {});
    const action = String(b["action"] ?? "run");
    const started = Date.now();
    let timeout: number;
    try { timeout = customToolTimeout(exec.timeout_ms); }
    catch (error) { return { output: (error as Error).message, is_error: true }; }

    if (kind === "bash") {
      try {
        const params = b.params;
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('请提供 command 测试参数');
        const command = bashCommand(params as Record<string, unknown>);
        const cwd = testWorkdir(app, '');
        const proxy = await targetProxy(db());
        const env = Object.fromEntries(Object.entries({...process.env,HTTP_PROXY:proxy,HTTPS_PROXY:proxy,ALL_PROXY:proxy,http_proxy:proxy,https_proxy:proxy,all_proxy:proxy}).filter((entry):entry is [string,string]=>entry[1]!==undefined));
        const tool = customBashExecutor(cwd, await toolPathEnvironment(exec,env));
        if (action === 'check') return { output: 'Bash 解释器可用，命令未执行', is_error: false };
        mkdirSync(cwd, { recursive: true });
        const result = await tool.execute('custom-bash-test', { command, timeout: timeout / 1000 }, signal, undefined, undefined as never);
        return { output: result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), is_error: result.isError === true, duration_ms: Date.now() - started };
      } catch (error) {
        return { output: (error as Error).message, is_error: true, duration_ms: Date.now() - started };
      }
    }

    if (kind === "http") {
      const url = typeof exec["url"] === "string" ? exec["url"] : "";
      const method = String(exec["method"] ?? "GET").toUpperCase();
      if (url === "") return { output: "缺少 exec.url", is_error: true };
      if (action === "check") return { output: `HTTP 检查通过：${method} ${url}`, is_error: false };
      try {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
        const headers: Record<string, string> = {};
        if (typeof exec["headers"] === "object" && exec["headers"] !== null && !Array.isArray(exec["headers"])) {
          for (const [k, v] of Object.entries(exec["headers"] as Record<string, unknown>)) headers[k] = String(v);
        }
        const body = exec["body"] === undefined ? undefined : JSON.stringify(exec["body"]);
        if (body !== undefined) headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
        const res = await targetFetch(url, { method, headers, body, signal: requestSignal,redirect:'manual' },await targetProxy(db()));
        const text = (await res.text()).slice(0, 4096);
        return {
          output: `HTTP ${res.status} ${res.statusText}\n${text}`,
          is_error: !res.ok,
          duration_ms: Date.now() - started,
        };
      } catch (err) {
        return {
          output: `请求失败: ${err instanceof Error ? err.message : String(err)}`,
          is_error: true,
          duration_ms: Date.now() - started,
        };
      }
    }

    if (kind === "builtin") {
      return { output: "内置工具不走自定义工具测试接口", is_error: true };
    }
    if(kind==='script'){
      try{
        const python=pythonInterpreter(await db().platform().getSetting('python_interpreter')??'');
        const code=String(exec.code??'');if(!code.trim())throw new Error('脚本 code 为空');
        if(action==='check')return {output:'Python 3 解释器可用，脚本未执行',is_error:false};
        const cwd=testWorkdir(app,String(b.directory??''));mkdirSync(cwd,{recursive:true});
        const proxy=await targetProxy(db());const env={...process.env,HTTP_PROXY:proxy,HTTPS_PROXY:proxy,ALL_PROXY:proxy,http_proxy:proxy,https_proxy:proxy,all_proxy:proxy};
        const result=await runProgram(python,['-c',code],{cwd,env,signal,input:JSON.stringify(b.args??b.params??{}),timeoutMs:timeout});
        return {output:result.output,is_error:result.exitCode!==0,duration_ms:Date.now()-started};
      }catch(error){return {output:(error as Error).message,is_error:true,duration_ms:Date.now()-started};}
    }
    return {output:`不支持的工具类型：${kind}`,is_error:true};
  };
  app.post('/api/tools/custom/test',async(req,reply)=>{
    const body=(req.body??{}) as Record<string,unknown>;
    const identity=body.action==='check'?undefined:await beginCustomToolTest(db(),
      typeof body.key==='string'?body.key:undefined,typeof body.registration_id==='string'?body.registration_id:undefined);
    let failed=true;
    let output:string|undefined;
    if(identity)await db().query(`INSERT INTO custom_tool_test_details(identity_hash,call_identity,arguments)
      VALUES(md5($1::jsonb::text),$1::jsonb,$2) ON CONFLICT DO NOTHING`,[identity,JSON.stringify({kind:body.kind,params:body.params??body.args??{},exec:body.exec??{}})]);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const close = () => { if (!reply.raw.writableEnded) abort(); };
    req.raw.once('aborted', abort);
    reply.raw.once('close', close);
    if (reply.raw.destroyed) abort();
    try {
      const result=await executeTest(body,controller.signal);
      failed=result.is_error===true;
      output=JSON.stringify(result);
      return result;
    } catch(error) {
      output=JSON.stringify({is_error:true,error:error instanceof Error?error.message:String(error)});
      throw error;
    } finally {
      req.raw.off('aborted', abort);
      reply.raw.off('close', close);
      if(identity)await db().transaction(async tx=>{
        await tx.query('SELECT record_custom_tool_result($1::jsonb,$2)',[identity,failed]);
        await tx.query('UPDATE custom_tool_test_details SET result=$2,finished_at=now() WHERE identity_hash=md5($1::jsonb::text) AND call_identity=$1::jsonb',[identity,output??JSON.stringify({is_error:true,error:'测试执行异常结束'})]);
      });
    }
  });
}
