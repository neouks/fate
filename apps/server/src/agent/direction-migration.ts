import type {Database} from '../db/index.js';
import {TOOL_DESCRIPTIONS,effectiveToolDescription,DIRECTION_PREVIOUS_TOOL_DESCRIPTIONS} from './tool-descriptions.js';

/** Refresh recognized built-in tool descriptions without changing role prompts. */
export async function migrateDirectionToolDescriptions(db:Database){
  await db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    if(await tx.platform().getSetting('direction_writeback_v1')==='done')return;
    const previous:Record<string,string>={};
    const rows=(await tx.query("SELECT key,description FROM tools WHERE system AND kind='builtin' AND key=ANY($1::text[])",[Object.keys(DIRECTION_PREVIOUS_TOOL_DESCRIPTIONS)])).rows;
    for(const r of rows){
      const key=String(r.key);
      const result=effectiveToolDescription(key,TOOL_DESCRIPTIONS[key]!,r.description);
      if(result.source!=='builtin'||result.description===r.description)continue;
      previous[key]=String(r.description);
      await tx.query('UPDATE tools SET description=$2 WHERE key=$1',[r.key,result.description]);
    }
    await tx.platform().setSetting('direction_writeback_previous_descriptions',JSON.stringify(previous));
    await tx.platform().setSetting('direction_writeback_v1','done');
  });
}
