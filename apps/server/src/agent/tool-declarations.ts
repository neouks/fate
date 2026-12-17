import {nativeToolRejection} from './native-tools.js';
import {compactToolDeclaration} from './compact-tool-declarations.js';
import {applyToolBindings} from './tool-bindings.js';
import {RETIRED_TOOLS} from './tool-registry.js';
import type {AgentRunnerOptions} from '../pi/runner.js';
import type {Database} from '../db/index.js';
import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import {resolvedConfig} from '../search/web-access-config.js';
import {searchToolContract} from '../search/tool-contract.js';

export function compactToolSchema(tool:ToolDefinition):ToolDefinition {
 // Only exact, reviewed text substitutions. Rewriting by property name erased
 // updated contracts (basis version=0, optional allowed_tools, atomic batches).
 return compactToolDeclaration(tool);
}
/** Declare every authorized tool before the first request. */
export async function prepareToolDeclarations(db:Database,role:string,options:Pick<AgentRunnerOptions,'customTools'|'toolAllowlist'>){
 const bound=await applyToolBindings(db,role,(options.toolAllowlist??[]).map(name=>({name})));
 const names=[...new Set(bound.map(t=>t.name))].filter(name=>!nativeToolRejection(role,name)&&!RETIRED_TOOLS.has(name));
 const tools=(options.customTools??[]).filter(t=>names.includes(t.name));
 const search=tools.some(t=>t.name==='web_search')?await resolvedConfig(db):undefined;
 return {toolAllowlist:names,customTools:tools.map(t=>({...compactToolSchema(search?searchToolContract(t,search):t),exposure:'direct' as const}))};
}
