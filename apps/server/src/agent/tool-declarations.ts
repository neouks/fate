import {nativeToolRejection} from './native-tools.js';
import {compactToolDeclaration} from './compact-tool-declarations.js';
import {applyToolBindings} from './tool-bindings.js';
import {RETIRED_TOOLS} from './tool-registry.js';
import type {AgentRunnerOptions} from '../pi/runner.js';
import type {Database} from '../db/index.js';
import type {ToolDefinition} from '@earendil-works/pi-coding-agent';

export function compactToolSchema(tool:ToolDefinition):ToolDefinition {
 // Only exact, reviewed text substitutions. Rewriting by property name erased
 // updated contracts (basis version=0, optional allowed_tools, atomic batches).
 return compactToolDeclaration(tool);
}
/** Declare every authorized tool before the first request. */
export async function prepareToolDeclarations(db:Database,role:string,options:Pick<AgentRunnerOptions,'customTools'|'toolAllowlist'>){
 const bound=await applyToolBindings(db,role,(options.toolAllowlist??[]).map(name=>({name})));
 const names=[...new Set(bound.map(t=>t.name))].filter(name=>!nativeToolRejection(role,name)&&!RETIRED_TOOLS.has(name));
 return {toolAllowlist:names,customTools:(options.customTools??[]).filter(t=>names.includes(t.name)).map(t=>({...compactToolSchema(t),exposure:'direct' as const}))};
}
