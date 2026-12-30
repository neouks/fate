import type { Database } from './index.js';
import { BASH_COMMAND_SCHEMA } from '../tools/custom-bash.js';
import { CUSTOM_TOOL_DEFAULT_TIMEOUT_MS, customToolTimeout } from '../tools/custom-timeout.js';

export function migrateCommandDefinition(row: { kind: string; description: string; exec: Record<string, unknown> }) {
  const spec = row.exec ?? {};
  const usage = [spec.command, spec.executable, spec.usage_help].filter(value => typeof value === 'string' && value.trim());
  if (Array.isArray(spec.args) && spec.args.length) usage.push(`原固定参数：${JSON.stringify(spec.args)}`);
  let timeout = CUSTOM_TOOL_DEFAULT_TIMEOUT_MS;
  if (spec.timeout_ms !== undefined) {
    try { timeout = customToolTimeout(Number(spec.timeout_ms)); } catch { /* Invalid legacy values use the default. */ }
  }
  return {
    kind: 'bash',
    description: [row.description, ...usage.map(value => `原用法参考：${value}`)].filter(Boolean).join('\n') || '执行 Bash 命令行。',
    schema: BASH_COMMAND_SCHEMA,
    exec: {
      when_to_use: typeof spec.when_to_use === 'string' && spec.when_to_use.trim() ? spec.when_to_use : '需要使用上述工具完成当前任务时。',
      timeout_ms: timeout,
    },
  };
}

/** Preserve complete old definitions, grants and registration identity; never delete user tools. */
export async function migrateCustomBashTools(db: Database) {
  await db.transaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(4200000037)');
    const rows = (await tx.query("SELECT * FROM tools WHERE NOT system AND kind IN ('command','shell') FOR UPDATE")).rows;
    for (const row of rows) {
      const next = migrateCommandDefinition(row as Parameters<typeof migrateCommandDefinition>[0]);
      await tx.query(`INSERT INTO settings(key,value) VALUES ($1,$2) ON CONFLICT(key) DO NOTHING`,
        [`custom_bash_v1_previous:${row.registration_id}`, JSON.stringify(row)]);
      await tx.query(`UPDATE tools SET kind='bash',description=$2,schema=$3::jsonb,exec=$4::jsonb WHERE key=$1`,
        [row.key, next.description, JSON.stringify(next.schema), JSON.stringify(next.exec)]);
    }
    // Older editors saved the 30-second default as an explicit number.
    const migration = await tx.query(`INSERT INTO settings(key,value) VALUES ('custom_tool_timeout_default_v2','true')
      ON CONFLICT(key) DO NOTHING`);
    if (migration.rowCount) {
      await tx.query(`UPDATE tools SET exec=jsonb_set(exec,'{timeout_ms}',to_jsonb($1::integer))
        WHERE NOT system AND kind IN ('bash','script','http') AND exec->>'timeout_ms'='30000'`,
        [CUSTOM_TOOL_DEFAULT_TIMEOUT_MS]);
    }
  });
}
