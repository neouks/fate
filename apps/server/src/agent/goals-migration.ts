import type {Database} from '../db/index.js';
export const GOALS_MIGRATION_KEY='goals_field_isolation_v1';
export async function migrateGoalToolDescription(db:Database){
 await db.transaction(async tx=>{
  await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
  if(await tx.platform().getSetting(GOALS_MIGRATION_KEY)==='done')return;
  await tx.query("UPDATE tools SET description=$1 WHERE key='set_goals' AND description=$2",['仅保存目标栏要求的最终结果，不从描述扩写、不把探索步骤当作目标。新任务 Goals 阶段须逐字提供 source_quote；Main 追加保持原有接口。成功返回即已保存。','保存任务的最终可验收目标，不把探索步骤当作目标；遵循用户明确要求。']);
  await tx.platform().setSetting(GOALS_MIGRATION_KEY,'done');
 });
}
