import type {Database} from '../db/index.js';
import {CONSTRAINT_TOOL_DESCRIPTION} from './constraint-policy.js';
import {LEGACY_TOOL_DESCRIPTIONS} from './prompt-legacy.js';

export const CONSTRAINT_MIGRATION_KEY='source_grounded_constraints_v1';

/** Refresh recognized built-in constraint tool descriptions. */
export async function migrateConstraintToolDescriptions(db:Database) {
  await db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    if(await tx.platform().getSetting(CONSTRAINT_MIGRATION_KEY)==='done')return;
    await tx.query(`UPDATE tools SET description=$1 WHERE key='set_constraints' AND description=ANY($2::text[])`,
      [CONSTRAINT_TOOL_DESCRIPTION,[LEGACY_TOOL_DESCRIPTIONS.set_constraints,'保存用户明确的允许或禁止约束，写明具体目标。','保存用户明确的允许或禁止约束，写明具体目标；约束不替代资产授权。']]);
    await tx.platform().setSetting(CONSTRAINT_MIGRATION_KEY,'done');
  });
}
