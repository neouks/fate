import type {Database} from './index.js';

// Platform defaults captured from the current installation. Credentials, model
// profiles, host-specific paths and migration/runtime state are not templates.
export const INITIAL_SETTINGS:Record<string,string> = {
  traffic_capture:'true', agent_traffic_binding:'true',
  constraints_inject_planner:'true', constraints_inject_worker:'true',
  global_proxy:'', python_interpreter:'', shell_mode:'auto', llm_record:'true',
  workers:'3', global_worker_limit:'20', worker_total_token_limit:'10000000',worker_cache_read_budget_percent:'0',
  context_compaction_disabled:'true', planner_context_budget_tokens:'0', worker_context_budget_tokens:'0', pi_context_policy:'native',
  task_concurrency_enabled:'false', task_concurrency_limit:'5',
  llm_pool_enabled:'false', llm_pool_bind_fallback:'false',
  runtime_resource_policy:JSON.stringify({memory_mb:0,session_reserve_mb:64,initializing:2}),
};
export const INITIAL_MCP = [
  {name:'playwright',command:'npx',args:['-y','@playwright/mcp','--headless','--isolated']},
  {name:'chrome-devtools',command:'npx',args:['-y','chrome-devtools-mcp','--slim','--headless','--isolated']},
];
export const INITIAL_MCP_AGENTS = ['auto','goals','mainagent','pentest','planner','worker'];
export const INITIAL_SKILLS = ['api-recon','playwright-cli'];
export const INITIAL_SKILL_AGENTS = ['auto','mainagent','pentest','planner','worker'];
export const INITIAL_DEFAULTS_KEY = 'platform_initial_defaults_v1';

/** Run before builtin agents are created. Persist the decision so interrupted
 * first initialization can resume, without treating an upgrade as a new install. */
export async function prepareInitialDefaults(db:Database) {
  await db.query(`INSERT INTO settings(key,value)
    SELECT $1,CASE WHEN EXISTS(SELECT 1 FROM agents) THEN 'existing' ELSE 'pending' END
    ON CONFLICT(key) DO NOTHING`,[INITIAL_DEFAULTS_KEY]);
}

/** Apply exactly once. Deleted resources and revoked grants stay deleted on restart. */
export async function applyInitialDefaults(db:Database) {
  await db.transaction(async tx => {
    const marker=(await tx.query('SELECT value FROM settings WHERE key=$1 FOR UPDATE',[INITIAL_DEFAULTS_KEY])).rows[0];
    if(marker?.value!=='pending')return;
    for(const [key,value] of Object.entries(INITIAL_SETTINGS))
      await tx.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING',[key,value]);
    for(const server of INITIAL_MCP){
      await tx.query(`INSERT INTO mcp_servers(name,transport,command,args,env,enabled,insecure)
        VALUES($1,'stdio',$2,$3::jsonb,'{}',true,false) ON CONFLICT(name) DO NOTHING`,
        [server.name,server.command,JSON.stringify(server.args)]);
      await tx.query(`INSERT INTO agent_visibility(agent_id,resource_kind,resource_id,mcp_tool_name,enabled)
        SELECT a.id,'mcp',m.id,'',true FROM agents a CROSS JOIN mcp_servers m
        WHERE a.key=ANY($1::text[]) AND m.name=$2
        AND NOT EXISTS(SELECT 1 FROM agent_visibility v WHERE v.agent_id=a.id AND v.resource_kind='mcp' AND v.resource_id=m.id)
        ON CONFLICT DO NOTHING`,[INITIAL_MCP_AGENTS,server.name]);
    }
    for(const name of INITIAL_SKILLS)
      await tx.query(`INSERT INTO agent_skill_visibility(agent_id,skill_name,enabled)
        SELECT id,$1,true FROM agents WHERE key=ANY($2::text[])
        ON CONFLICT(agent_id,skill_name) DO NOTHING`,[name,INITIAL_SKILL_AGENTS]);
    await tx.query("UPDATE settings SET value='done' WHERE key=$1",[INITIAL_DEFAULTS_KEY]);
  });
}
