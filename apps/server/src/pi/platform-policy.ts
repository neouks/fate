import {nativeToolRejection} from '../agent/native-tools.js';
import {assertActiveRole} from '../agent/retired-roles.js';
import type { Database } from '../db/index.js';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const PLATFORM_POLICY_VERSION = 'domain-v1';
export const PLATFORM_ROLES = ['goals','planner','mainagent','worker','auto','pentest','reporter','pi'] as const;
export interface PlatformPolicy {
  version: typeof PLATFORM_POLICY_VERSION;
  compaction: 'native';
}

/** Settings are read once per new runner, never mutate an active SDK session. */
export async function platformPolicy(db: Database, role: string): Promise<PlatformPolicy> {
  assertActiveRole(role);
  const compression=await db.platform().getSetting('pi_context_policy');
  if (compression && !['domain','native'].includes(compression)) throw new Error('无效 pi_context_policy');
  return {version:PLATFORM_POLICY_VERSION,compaction:'native'};
}

export function validatePlatformRunner(role: string, options: {systemPrompt?:string;toolAllowlist?:string[];cwd:string}, taskID:number) {
  assertActiveRole(role);
  if (!PLATFORM_ROLES.includes(role as typeof PLATFORM_ROLES[number])) return;
  if (role!=='pi'&&!options.systemPrompt?.trim()) throw new Error(`${role} 必须显式提供角色提示词`);
  if (!Array.isArray(options.toolAllowlist)) throw new Error(`${role} 必须显式提供工具集合`);
  const serverRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
  if([serverRoot,path.resolve(serverRoot,'../..')].includes(path.resolve(options.cwd)))
    throw new Error(`${role} 必须使用任务或会话目录，不能使用平台源码根目录`);
  for(const name of options.toolAllowlist){const rejection=nativeToolRejection(role,name,taskID>0);if(rejection)throw new Error(rejection);}
}
