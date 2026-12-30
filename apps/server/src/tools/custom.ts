import {pythonInterpreter,runProgram} from '../config/execution.js';
import {assertCommandGate,GateBlockedError} from '../safety/command-gate.js';
import {BASH_COMMAND_SCHEMA,bashCommand,bashDescription,customBashExecutor,toolPathEnvironment} from './custom-bash.js';
import {customToolTimeout,storedCustomToolTimeout} from './custom-timeout.js';
import {isBashTimeout} from '../db/operation-interruption.js';
import {evidenceRequest} from "../evidence/http.js";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ToolRunContext } from "./context.js";
import type { ToolGuard } from "../pi/runner.js";
import { clampOutput } from "./define.js";
import { assertToolBinding, CUSTOM_TOOL_KINDS } from "../agent/tool-registry.js";

// Keep the database identity on the host definition, outside the model schema.
const registration = Symbol("custom tool registration");
type RegisteredCustomTool = ToolDefinition & { [registration]: string };

export function customToolRegistration(tool: ToolDefinition): string | undefined {
  return (tool as Partial<RegisteredCustomTool>)[registration];
}

export function renderToolTemplate(template: string, args: Record<string, unknown>, quote = (s: string) => s): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, key: string) => {
    if (!(key in args)) throw new Error(`缺少模板参数 ${key}`);
    const v = args[key];
    return quote(typeof v === "string" ? v : JSON.stringify(v));
  });
}

/** Share eligibility with planning; loading this catalog does not execute tools. */
export async function boundCustomTools(db: import('../db/index.js').Database, role: string) {
  const catalog = await db.platform().listTools();
  const reserved = new Set(catalog.filter(t => t.system || t.kind === 'builtin').map(t => t.key));
  return catalog.filter(t => t.enabled && t.agents.includes(role) && !t.system && CUSTOM_TOOL_KINDS.has(t.kind) && !reserved.has(t.key));
}

/** Custom tools enter the same pi tool pipeline and execution lifecycle as native tools. */
export async function customWorkerTools(ctx: ToolRunContext, cwd: string, guard?: ToolGuard,executionEnv?:Record<string,string>): Promise<ToolDefinition[]> {
  const catalog = await boundCustomTools(ctx.db, ctx.role);
  if (!catalog.length) return [];
  const env=executionEnv??Object.fromEntries(Object.entries(process.env).filter((e):e is [string,string]=>e[1]!==undefined));
  // Native session bash may use PowerShell/cmd; custom Bash always uses Bash.
  return catalog
    .map((tool) => ({ ...defineTool({
      name: tool.key, label: tool.key, description: tool.kind === 'bash' ? bashDescription(tool.description,tool.exec) : tool.description,
      parameters: (tool.kind === 'bash' ? BASH_COMMAND_SCHEMA : Object.keys(tool.schema).length ? tool.schema : { type: "object", properties: { args: { type: "string" } } }) as never,
      async execute(callID: string, args: Record<string, unknown>, signal, update, extensionContext) {
        let executionStarted=false;
        try {
        const spec = tool.exec;
        const timeout = tool.kind === 'bash' ? customToolTimeout(spec.timeout_ms) : storedCustomToolTimeout(spec.timeout_ms);
        const check = async (toolName: string, input: Record<string, unknown>) => {
          signal?.throwIfAborted();
          await assertCommandGate(ctx.db,ctx,{toolName:tool.key,toolCallId:callID,args:input,signal});
          const decision = await guard?.({ toolName, toolCallId: callID, args: input, signal });
          if (decision?.block) throw new Error(decision.reason ?? "当前执行已停止");
          await assertToolBinding(ctx.db, ctx.role, tool.key, tool.registrationId);
        };
        if (tool.kind === "http") {
          let url = renderToolTemplate(String(spec["url"] ?? ""), args);
          const headers = Object.fromEntries(Object.entries((spec["headers"] ?? {}) as Record<string, string>).map(([k,v]) => [k, renderToolTemplate(String(v), args)]));
          let method = String(spec["method"] ?? "GET").toUpperCase();
          let body = spec["body"] === undefined || spec["body"] === "" ? undefined : renderToolTemplate(typeof spec["body"] === "string" ? spec["body"] : JSON.stringify(spec["body"]), args);
          const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
          const result=await evidenceRequest(ctx,{url,method,headers,body},combined,async input=>{await check(tool.key,{...args,...input});executionStarted=true;},timeout);
          return {content:[{type:'text' as const,text:clampOutput(JSON.stringify(result))}],isError:result.status>=400,details:undefined};
        }
        if (tool.kind === "script") {
          const code = String(spec["code"] ?? "");
          if (!code.trim()) throw new Error("脚本 code 为空");
          const python=pythonInterpreter(await ctx.db.platform().getSetting('python_interpreter')??'');
          await check('bash',{custom_tool:tool.key,code,arguments:args});
          executionStarted=true;
          const result=await runProgram(python,['-c',code],{cwd,env,signal,timeoutMs:timeout,input:JSON.stringify(args)});
          return {content:[{type:'text' as const,text:clampOutput(result.output)}],isError:result.exitCode!==0,details:undefined};
        }
        const command = bashCommand(args);
        await check("bash", { command, custom_tool: tool.key });
        let bashEnv: Record<string,string>;
        try { bashEnv = await toolPathEnvironment(spec,env); }
        catch (error) {
          signal?.throwIfAborted();
          return {isError:true,content:[{type:'text' as const,text:(error as Error).message+'；命令未执行。'}],details:{outcome:'invalid_tool_path'}};
        }
        const shell = customBashExecutor(cwd,bashEnv);
        try {
          executionStarted=true;
          return await shell.execute(callID, { command, timeout: timeout / 1000 }, signal, update, extensionContext);
        } catch (error) {
          // Custom names are not the native "bash" name recognized by the journal.
          // A settled PI timeout still needs a failed receipt, not a blocked worker.
          if (ctx.signal?.aborted || signal?.aborted || !isBashTimeout(error)) throw error;
          return { isError: true, content: [{ type: 'text' as const, text: error.message + '\n\n命令超时；以上为已捕获的部分输出。此前步骤可能已经执行，重试前先核对已有结果。' }],
            details: { outcome: 'timeout', partial: true, side_effects: 'unknown' } };
        }
        } catch(error) {
          if(!(error instanceof GateBlockedError))throw error;
          return {isError:true,content:[{type:'text' as const,text:executionStarted?error.message.replace('本次调用未执行；','本次受检操作未执行；')+' 此工具此前部分操作可能已执行，请先核对流量和结果。':error.message}],details:{outcome:'gate_blocked',side_effects:executionStarted?'unknown':'none'}};
        }
      },
    }), [registration]: tool.registrationId }) as RegisteredCustomTool);
}
