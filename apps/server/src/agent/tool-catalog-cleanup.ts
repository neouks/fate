import type {Database} from '../db/index.js';
import {toolIdentity} from './tool-registry.js';

export const TOOL_CLEANUP_ARCHIVE='tool_catalog_cleanup_v2';
/** Remove only built-in entries without a current entrypoint. Retain every
 * historical row in settings; user-authored tools and live bindings are untouched. */
export async function cleanupToolCatalog(db:Database){
 return db.transaction(async tx=>{
  await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
  const rows=(await tx.query("SELECT * FROM tools WHERE kind='builtin' FOR UPDATE")).rows;
  const removed=rows.filter(row=>['retired','unsupported'].includes(toolIdentity(String(row.key)).implementation_status));
  for(const row of removed){
   await tx.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING',[`${TOOL_CLEANUP_ARCHIVE}:${row.key}`,JSON.stringify(row)]);
  }
  const names=removed.map(row=>String(row.key));
  if(names.length)await tx.query("DELETE FROM tools WHERE kind='builtin' AND key=ANY($1::text[])",[names]);
  const settings=(await tx.query("SELECT key,value FROM settings WHERE key LIKE 'agent_tool_loading_v1:%' FOR UPDATE")).rows;
  for(const row of settings){
   const saved=JSON.parse(String(row.value));
   const next=Object.fromEntries(Object.entries(saved).filter(([name])=>!names.includes(name)));
   if(Object.keys(next).length===Object.keys(saved).length)continue;
   await tx.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING',[`${TOOL_CLEANUP_ARCHIVE}:${row.key}`,row.value]);
   await tx.query('UPDATE settings SET value=$2 WHERE key=$1',[row.key,JSON.stringify(next)]);
  }
  return {removed:names};
 });
}
