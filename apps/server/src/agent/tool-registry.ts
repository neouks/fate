import {NATIVE_TOOLS,nativeToolRejection} from './native-tools.js';
export {NATIVE_TOOLS} from './native-tools.js';
/** Catalog identity and exposure policy. Execution implementations remain native pi/domain tools. */
export const TOOL_POLICY_VERSION = 'merged-tools-v2';
export const ACTIVE_ROLES = ['goals','planner','mainagent','worker','auto','pentest','reporter','pi'] as const;
export const TOOL_ALIASES: Record<string,string> = {
  node_detail:'context_get',search_worker_traces:'context_search',get_worker_trace:'context_get',
  expand_index:'context_search',expand_digest:'context_get',list_facts:'context_search',
  read_tool_output:'context_get',read_attachment:'context_get',traffic_body:'context_get',
  list_assets:'asset_search',list_untested_assets:'asset_search',
  record_conversation_fact:'record_fact',report_conversation_finding:'report_finding',
  search_finding_traffic:'traffic_search',
  add_task_hint:'add_hint',
};
export const RETIRED_TOOLS = new Set(['tool_search','web_read','get_finding_retest_context','record_finding_retest_result','checkpoint_intent','complete_intent',...Object.keys(TOOL_ALIASES)]);
export const DOMAIN_TOOL_NAMES = [
  'ask_user',
  'traffic_search','bind_finding_traffic','web_search','fetch_content','get_search_content','dictionary_lookup','context_search','context_get','graph_overview','asset_search','asset_get','insert_assets',
  'record_fact','report_finding','list_findings','http_request','add_intent','dispatch_intents',
  'add_hint','prove_goal','complete_auto_task','kill_work','steer_work','add_task_scope','todo_write','set_goals','set_constraints','register_user_target',
  'list_tasks','get_task','list_llm_profiles','spawn_task','pause_task','resume_task',
  'get_finding','update_finding_report',
  'shell_open','shell_send','shell_read','shell_close','shell_list',
];
const supported = new Set([...NATIVE_TOOLS,...DOMAIN_TOOL_NAMES,...Object.keys(TOOL_ALIASES),
  'list_mcp_resources','list_mcp_resource_templates','read_mcp_resource']);
export function toolIdentity(name:string,kind='builtin') {
  const status=kind!=='builtin'?'active':RETIRED_TOOLS.has(name)?'retired':TOOL_ALIASES[name]?'compatibility':supported.has(name)?'active':'unsupported';
  return {implementation_status:status,canonical_name:TOOL_ALIASES[name]??name,
    source:['web_search','fetch_content','get_search_content'].includes(name)&&kind==='builtin'?'pi-web-access':kind!=='builtin'?'custom':NATIVE_TOOLS.includes(name)?'pi':name.includes('mcp_resource')?'mcp':'platform',
    aliases:Object.entries(TOOL_ALIASES).filter(([,target])=>target===name).map(([alias])=>alias)};
}

export const CUSTOM_TOOL_KINDS: ReadonlySet<string> = new Set(['bash', 'script', 'http']);

/** Check the binding and, for a stored custom definition, its original registration. */
export async function assertToolBinding(db:import('../db/index.js').Database,role:string,key:string,registrationId?:string) {
  // Internal readers may still refer to a historical sub-capability. Its user
  // binding is now the canonical tool; the alias itself is never registered.
  if(registrationId===undefined&&TOOL_ALIASES[key])return assertToolBinding(db,role,TOOL_ALIASES[key]!);
  const rejection=nativeToolRejection(role,key);if(rejection)throw new Error(rejection);
  if(RETIRED_TOOLS.has(key))throw new Error(`工具 ${key} 已移除`);
  const row=(await db.query('SELECT enabled,agents,registration_id FROM tools WHERE key=$1',[key])).rows[0];
  if(registrationId!==undefined&&row?.registration_id!==registrationId)
    throw new Error(`自定义工具 ${key} 已删除、重命名或重新创建，请重新加载会话工具`);
  if(row&&(row.enabled===false||!Array.isArray(row.agents)||!row.agents.includes(role)))
    throw new Error(`工具 ${key} 已禁用或未绑定此 Agent，请检查工具配置`);
}

/** The same implementation check and user grant apply to discovery and calls. */
export function toolAllowedInSession(name:string,declared:readonly string[],role?:string,taskBound=true){
  return !nativeToolRejection(role,name,taskBound)&&!RETIRED_TOOLS.has(name)&&
    (declared.includes(name)||name.startsWith('mcp__')&&declared.includes('mcp__*'));
}
