import type {Database} from '../db/index.js';
import {roleSupportsMcp} from './resource-policy.js';

type Grant = {mcp_tool_name:string;enabled:boolean};

/** One interpretation of stored MCP grants for the editor, assembly and live calls. */
export function mcpAccess(rows: Grant[]) {
  const service = rows.find(row => row.mcp_tool_name === '');
  const explicit = new Map(rows.filter(row => row.mcp_tool_name).map(row => [row.mcp_tool_name, row.enabled]));
  let mode: 'none' | 'all' | 'selected' = 'none';
  if (service?.enabled === true) mode = 'all';
  else if (service?.enabled !== false && rows.some(row => row.mcp_tool_name && row.enabled)) mode = 'selected';
  const scope: 'none' | 'all' | 'partial' = mode === 'none' ? 'none' :
    mode === 'all' && ![...explicit.values()].includes(false) ? 'all' : 'partial';
  return {mode, scope, bound: (name:string) => mode !== 'none' && (explicit.get(name) ?? mode === 'all')};
}

/** Read current grants before every request so revocations also stop existing sessions. */
export async function assertMcpAccess(db:Database, role:string, server:string, method:string, tool?:string) {
  // Transport housekeeping is not a resource/tool invocation.
  if (method.startsWith('notifications/') || method === 'ping') return;
  const rows = (await db.query<{mcp_tool_name:string|null;enabled:boolean|null}>(`
    SELECT v.mcp_tool_name,v.enabled FROM mcp_servers m JOIN agents a ON a.key=$1
    LEFT JOIN agent_visibility v ON v.agent_id=a.id AND v.resource_kind='mcp' AND v.resource_id=m.id
    WHERE m.name=$2 AND m.enabled AND a.enabled`, [role, server])).rows;
  const access = mcpAccess(rows.flatMap(row => row.mcp_tool_name !== null && row.enabled !== null ?
    [{mcp_tool_name:row.mcp_tool_name,enabled:row.enabled}] : []));
  const discovery = method === 'initialize' || method === 'server/discover' || method === 'tools/list';
  const allowed = discovery ? access.mode !== 'none' : method === 'tools/call' ?
    !!tool && access.bound(tool) : access.mode === 'all';
  if (!roleSupportsMcp(role) || !allowed) throw new Error('MCP 服务或工具已禁用或解除角色绑定');
}
