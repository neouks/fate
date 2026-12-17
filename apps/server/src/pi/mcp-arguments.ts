import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import {normalizeToolArguments} from '../tools/arguments.js';

/** Preparation still precedes PI validation, authorization and journal writes. */
export function prepareMcpArguments<T extends ToolDefinition>(tool:T):T {
  if(!tool.name.startsWith('mcp__'))return tool;
  return {...tool,prepareArguments(input:unknown){
    const normalized=normalizeToolArguments(input,tool.parameters as unknown as Record<string,unknown>,{requiredDefaults:true});
    return tool.prepareArguments?tool.prepareArguments(normalized):normalized;
  }};
}
