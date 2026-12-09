import type {Database} from '../db/index.js';
import previous from './fixtures/pre-series-incremental.json' with {type:'json'};
import {TOOL_DESCRIPTIONS} from './tool-descriptions.js';
import {describeToolContract} from './tool-description-policy.js';

export const SERIES_INCREMENTAL_MIGRATION='series_incremental_writeback_planning_v1';

/** Refresh the recognized built-in fact tool description. */
export async function migrateFactToolDescription(db:Database) {
  return db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    if(await tx.platform().getSetting(SERIES_INCREMENTAL_MIGRATION)==='done')return;
    // Exact raw and schema-expanded defaults only; custom tool descriptions stay selected.
    await tx.query(`UPDATE tools SET description=$1 WHERE system AND kind='builtin' AND key='record_fact'
      AND description=ANY($2::text[])`,[describeToolContract('record_fact',TOOL_DESCRIPTIONS.record_fact!),
      [previous.fact_description,describeToolContract('record_fact',previous.fact_description)]]);
    await tx.platform().setSetting(SERIES_INCREMENTAL_MIGRATION,'done');
  });
}
