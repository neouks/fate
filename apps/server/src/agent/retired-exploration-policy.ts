import replacements from './retired-exploration-text.json' with {type:'json'};
import type {Database} from '../db/index.js';

export const RETIRED_EXPLORATION_MIGRATION='retire_exploration_policy_v1';

/** Known shipped instructions are removal inputs only, never prompt defaults.
 * Preserve unrelated user text and audit history, including custom additions.
 * Applies only to the add_intent tool description.
 */
export function retireExplorationInstructions(scope:string,text:string):string {
  let cleaned=text;
  for(const rule of replacements)if(rule.scope===scope)cleaned=cleaned.replaceAll(rule.before,rule.after);
  return cleaned===text?text:cleaned.replace(/\n{3,}/g,'\n\n').trim();
}

/** Refresh obsolete built-in add_intent wording. */
export async function migrateRetiredExplorationPolicy(db:Database) {
  return db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    if(await tx.platform().getSetting(RETIRED_EXPLORATION_MIGRATION)==='done')return;
    const tool=(await tx.query("SELECT description FROM tools WHERE key='add_intent' FOR UPDATE")).rows[0];
    if(tool){
      const before=String(tool.description??''),after=retireExplorationInstructions('add_intent',before);
      if(after!==before)await tx.query("UPDATE tools SET description=$1 WHERE key='add_intent'",[after]);
    }
    await tx.platform().setSetting(RETIRED_EXPLORATION_MIGRATION,'done');
  });
}
