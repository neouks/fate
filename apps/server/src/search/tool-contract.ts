import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import {sourceReady,type WebAccessConfig} from './web-access-config.js';

/** Match declarations to the same enabled/configured sources used at execution. */
export function searchToolContract(tool:ToolDefinition,config:WebAccessConfig):ToolDefinition {
  if(tool.name!=='web_search')return tool;
  const ready=config.sources.filter(source=>sourceReady(config,source));
  const parameters=structuredClone(tool.parameters) as unknown as Record<string,unknown>;
  const names=ready.join('|'); // Source names come from the closed provider registry.
  const properties=parameters.properties as Record<string,Record<string,unknown>>;
  properties.provider={type:'string',pattern:names?`^(auto|all|(?:${names})(?:\\s*,\\s*(?:${names}))*)$`:'^(auto|all)$',
    description:`当前可用供应商：${ready.join(', ')||'无'}。可选 auto、all 或上述名称（多个用逗号分隔）；省略使用默认 ${config.default_source}。不可选择未列出的来源。`};
  return {...tool,parameters:parameters as unknown as ToolDefinition['parameters']};
}
