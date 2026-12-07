/** Stable wire schemas only. Conversation order, tool calls, schema arrays and permissions stay intact. */
export function hostTaskContext(cwd:string,mandate?:string):string {
  return '【宿主执行上下文，不授予额外权限】\n'+JSON.stringify({cwd,platform:process.platform})+(mandate??'');
}

/** The stable system prompt owns the instructions for these fields. */
export function compactHostTaskContext(cwd?: string, mandate?: string): string {
  if (!cwd && !mandate) return '';
  return JSON.stringify({ ...(cwd ? {cwd,platform:process.platform} : {}), ...(mandate ? {task:mandate.trim()} : {}) });
}

/** Shared material precedes child identity; cwd is deliberately outside system. */
export function sharedHostContext(cwd?:string,mandate?:string,assignment?:string) {
  return [
    {customType:'host_task_context',content:compactHostTaskContext(undefined,mandate)},
    {customType:'host_assignment',content:assignment??''},
    {customType:'host_execution_context',content:compactHostTaskContext(cwd)},
  ].filter(item=>item.content);
}

function canonical(value:unknown):unknown {
  if(Array.isArray(value))return value.map(canonical);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,item])=>[key,canonical(item)]));
  return value;
}
function toolName(tool:unknown):string|undefined {
  if(!tool||typeof tool!=='object')return;
  const item=tool as Record<string,unknown>;
  if(item.type==='function') {
    const fn=item.function as Record<string,unknown>|undefined;
    return typeof fn?.name==='string'?fn.name:typeof item.name==='string'?item.name:undefined;
  }
  // Anthropic custom tools. Leave built-in/provider-specific tools untouched.
  return item.input_schema&&typeof item.name==='string'?item.name:undefined;
}
/** Keep the surviving tool prefix. New declarations append in deterministic order. */
export const TOOL_ORDER_ENTRY = 'host_tool_order_v1';
const MAX_RETIRED_TOOL_NAMES = 128;

export function createToolOrder(load?: () => unknown, save?: (order: string[]) => void) {
  let order: string[] | undefined;
  return (payload: unknown): unknown => {
    if (!payload || typeof payload !== 'object') return payload;
    const body = payload as Record<string, unknown>;
    if (!Array.isArray(body.tools) || !body.tools.length) return payload;
    const tools = new Map<string, unknown>();
    for (const tool of body.tools) {
      const name = toolName(tool);
      // Mixed provider-specific declarations may have ordering constraints.
      if (!name || tools.has(name)) return payload;
      tools.set(name, canonical(tool));
    }
    if (!order) {
      const saved = load?.();
      order = Array.isArray(saved) ? [...new Set(saved.filter((name): name is string => typeof name === 'string'))] : [];
    }
    const inactive = order.filter(name => !tools.has(name));
    const forgotten = new Set(inactive.slice(0, Math.max(0, inactive.length - MAX_RETIRED_TOOL_NAMES)));
    const existing = new Set(order);
    const next = [...order.filter(name => !forgotten.has(name)), ...[...tools.keys()].filter(name => !existing.has(name)).sort()];
    if (next.length !== order.length || next.some((name, index) => name !== order![index])) save?.(next);
    order = next;
    // A remembered name carries ordering only. The current provider payload is
    // the sole source of visible definitions, including after revocation.
    return { ...body, tools: order.filter(name => tools.has(name)).map(name => tools.get(name)) };
  };
}
