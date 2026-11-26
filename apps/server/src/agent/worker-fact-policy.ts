import {createHash} from 'node:crypto';
import type {Database} from '../db/index.js';
import previous from './fixtures/pre-series-incremental.json' with {type:'json'};
import {WORKER_STRATEGY_GUIDANCE} from './worker-strategy.js';

export const WORKER_FACT_GUIDANCE = '边发现边写回：执行中一旦形成有证据支撑的新结论，就用 record_fact 及时保存，不等意图结束，也不把结果只留在文字回复里。相关观察合并成一条事实，不按请求、接口、参数或中间步骤拆碎；一个意图只有一个综合结论时通常只需一条，但这不是等待收尾或限制中途写回的理由。summary 概括该结论，detail 汇总相关观察、方法、条件和限制，evidence 保留真实关键原文，observation_type 区分 observed/inferred/negative/unknown，confidence 表示置信程度。彼此独立、无法归并的结论分别保存，同一时点可用 facts 数组提交；后续只写新得到的增量，引用已有记录，不把已保存内容换措辞重记。新证据修正先前结论时注明原事实 ID、变化条件与证据，不覆盖历史。核对逐项回执，部分成功只重试失败项。新资产及时用 insert_assets 登记，已亲自验证且可复现的漏洞及时用 report_finding 保存。完成、受阻或预算收尾时只补尚未保存的已有结果，不启动新操作；无新增事实可以直接总结。';

export const WORKER_COMPLETION_GUIDANCE = '已有证据满足当前意图和用户明确的验收要求时，汇总写回并结束。再次访问目标前，先明确尚未解决且影响当前结论的证据缺口；剩余预算、可选字段为空、补截图或让报告更完整，本身不是重复验证的理由。用户明确要求复核、原证据失败或相互矛盾时，才针对该缺口继续验证。未要求的可选信息保留为空或注明未测，不扩展验收条件。';

// Exact shipped fragments only: preserve custom requirements and original evidence.
// Read-time cleanup also applies if an operator selects an old prompt after migration.
const RETIRED_FACT_INSTRUCTIONS = [
  [previous.worker_fact, WORKER_FACT_GUIDANCE],
  [previous.worker_strategy, WORKER_STRATEGY_GUIDANCE],
  ['**边发现边写回**（写进图才算数，脑子/文字里的不算；每得一个结果立刻写，别攒到最后被步数耗尽丢掉）。三种写回，别串图：', '**边发现边写回**：及时保存已形成的结论，相关观察合并，不按请求拆碎。三种写回，别串图：'],
  ['**按结论汇总写回**。三种写回，别串图：', '**边发现边写回**：及时保存已形成的结论，相关观察合并。三种写回，别串图：'],
  ['同一结论的相关观察合并保存；独立结论分别写回，不规定一意图通常只能写一条事实。', '同一结论的相关观察合并保存；独立的新结论及时写回。'],
  ['同一意图的相关观察汇总保存；彼此独立且无法归并的结论可批量写回。', '同一结论的相关观察合并保存；独立的新结论及时写回。'],
  ['按意图汇总相关观察后写回：', '边发现边写回，不必等到结束：'],
  ['完成或受阻后写回并退出，不因总目标未达成而继续。', '执行中及时写回，完成或受阻后补齐未保存结果并退出，不因总目标未达成而继续。'],
] as const;
export function normalizeWorkerInstructions(text: string): string {
  for (const [before, after] of RETIRED_FACT_INSTRUCTIONS) text = text.replaceAll(before, after);
  return text;
}

export async function migrateWorkerInstructionCleanup(db: Database) {
  await db.transaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    const key = 'worker_instruction_cleanup_v2';
    if (await tx.platform().getSetting(key) === 'done') return;
    const row = (await tx.query(`SELECT a.id,a.wrapup_prompt,a.task_timeout_wrapup_prompt,p.template_text FROM agents a
      LEFT JOIN agent_prompts p ON p.id=a.current_prompt_id WHERE a.key='worker' FOR UPDATE OF a`)).rows[0];
    if (row) {
      const before = String(row.template_text ?? ''), after = normalizeWorkerInstructions(before);
      if (after !== before) {
        const saved = (await tx.query(`INSERT INTO agent_prompts(agent_id,version,template_text,note,updated_by)
          SELECT $1,COALESCE(max(version),0)+1,$2,'清理旧逐结果写回指令；保留自定义内容和历史版本','migration'
          FROM agent_prompts WHERE agent_id=$1 RETURNING id`, [row.id, after])).rows[0]!;
        await tx.query('UPDATE agents SET current_prompt_id=$2 WHERE id=$1', [row.id, saved.id]);
      }
      for (const field of ['wrapup_prompt', 'task_timeout_wrapup_prompt'] as const) {
        const text = String(row[field] ?? ''), cleaned = normalizeWorkerInstructions(text);
        if (text !== cleaned) await tx.query(`UPDATE agents SET ${field}=$2 WHERE id=$1`, [row.id, cleaned]);
      }
    }
    await tx.platform().setSetting(key, 'done');
  });
}

const MIGRATION_KEY = 'worker_fact_summary_v1';
const PREVIOUS_PROMPT_HASH = '5181806b41bcf83e001f2b51efe61555d44c607b6cd921311dca22c8eccfa633';

/** Upgrade the shipped default once, preserving custom templates and prompt history. */
export async function migrateWorkerFactPrompt(db: Database, template: string) {
  await db.transaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(4200000018)');
    if (await tx.platform().getSetting(MIGRATION_KEY) === 'done') return;
    const row = (await tx.query(`SELECT a.id,p.template_text FROM agents a
      LEFT JOIN agent_prompts p ON p.id=a.current_prompt_id WHERE a.key='worker' FOR UPDATE OF a`)).rows[0];
    if (row && createHash('sha256').update(String(row.template_text)).digest('hex') === PREVIOUS_PROMPT_HASH) {
      const saved = (await tx.query(`INSERT INTO agent_prompts(agent_id,version,template_text,note,updated_by)
        SELECT $1,COALESCE(max(version),0)+1,$2,'Worker 及时保存已形成的结论，合并相关观察；保留历史版本','migration'
        FROM agent_prompts WHERE agent_id=$1 RETURNING id`, [row.id, template])).rows[0]!;
      await tx.query('UPDATE agents SET current_prompt_id=$2 WHERE id=$1', [row.id, saved.id]);
    }
    await tx.platform().setSetting(MIGRATION_KEY, 'done');
  });
}
