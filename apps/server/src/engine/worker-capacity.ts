import type {Database} from '../db/index.js';

export const DEFAULT_GLOBAL_WORKER_LIMIT=20;
export const MAX_GLOBAL_WORKER_LIMIT=128;

export function parseGlobalWorkerLimit(value:string|null):number {
  if(value===null)return DEFAULT_GLOBAL_WORKER_LIMIT;
  const limit=Number(value.trim());
  return Number.isSafeInteger(limit)&&limit>=1&&limit<=MAX_GLOBAL_WORKER_LIMIT
    ?limit:DEFAULT_GLOBAL_WORKER_LIMIT;
}

export async function globalWorkerLimit(db:Database):Promise<number> {
  return parseGlobalWorkerLimit(await db.platform().getSetting('global_worker_limit'));
}
