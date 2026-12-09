import {readdirSync} from 'node:fs';
import type {Database} from '../db/index.js';
import {loadBoundSkills,skillNameOK} from './skill-files.js';

/** Use the runtime PI loader to determine whether an installed Skill can be granted. */
export async function agentSkillAccess(db:Database, agentID:unknown, enabled:boolean, root?:string) {
  const bindings = (await db.query<{skill_name:string;enabled:boolean}>(
    'SELECT skill_name,enabled FROM agent_skill_visibility WHERE agent_id=$1', [agentID],
  )).rows;
  const granted = new Set(bindings.filter(binding => binding.enabled).map(binding => binding.skill_name));
  let installed:string[] = [];
  if (root) {
    try {
      installed = readdirSync(root,{withFileTypes:true})
        .filter(entry => entry.isDirectory() && skillNameOK(entry.name)).map(entry => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // Retain missing granted entries so the user can still revoke them.
  return [...new Set([...installed,...granted])].sort().map(name => {
    const bound = granted.has(name);
    const loaded = root ? loadBoundSkills(root,[name]) : {skills:[],diagnostics:[]};
    const skill = loaded.skills[0];
    const modelVisible = !!skill && !skill.disableModelInvocation;
    let reason:string|undefined;
    if (!skill) reason = loaded.diagnostics[0]?.message ?? 'Skill 文件不可用';
    else if (!enabled) reason = 'Agent 已停用';
    else if (!modelVisible) reason = '此 Skill 不加入模型技能目录，可按用户要求读取';
    return {
      name, description:skill?.description ?? '', bound, loadable:!!skill,
      model_visible:modelVisible, available:bound && enabled && modelVisible, reason,
    };
  });
}
