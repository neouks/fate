import type {Database} from '../db/index.js';
import {PLANNER_CONVERGENCE_POLICY} from './planner-convergence.js';
import {PRE_CONVERGENCE_TOOL_DESCRIPTIONS,REVIEWED_CONVERGENCE_PROVE_GOAL,TOOL_DESCRIPTIONS} from './tool-descriptions.js';

export const CONVERGENCE_MIGRATION_KEY='planner_evidence_convergence_v1';
export async function migrateConvergenceToolDescriptions(db:Database){
  return db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    const existing=await tx.platform().getSetting(CONVERGENCE_MIGRATION_KEY);if(existing)return JSON.parse(existing);
    const result:{policy:string;prompts:Record<string,unknown>[];tools:Record<string,unknown>[];skipped:string[]}={policy:PLANNER_CONVERGENCE_POLICY,prompts:[],tools:[],skipped:[]};
    for(const key of ['add_intent','prove_goal']){
      const tool=(await tx.query('SELECT description FROM tools WHERE key=$1 FOR UPDATE',[key])).rows[0];
      if(!tool||tool.description===TOOL_DESCRIPTIONS[key])continue;
      if(tool.description!==PRE_CONVERGENCE_TOOL_DESCRIPTIONS[key]&&!(key==='prove_goal'&&tool.description===REVIEWED_CONVERGENCE_PROVE_GOAL)){result.skipped.push(key+':unrecognized_description');continue;}
      await tx.query('UPDATE tools SET description=$2 WHERE key=$1',[key,TOOL_DESCRIPTIONS[key]]);
      result.tools.push({key,previous_description:tool.description,new_description:TOOL_DESCRIPTIONS[key]});
    }
    await tx.platform().setSetting(CONVERGENCE_MIGRATION_KEY,JSON.stringify(result));return result;
  });
}