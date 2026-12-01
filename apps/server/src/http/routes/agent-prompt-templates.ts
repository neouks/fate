import type { FastifyInstance } from 'fastify';
import { assertActiveRole } from '../../agent/retired-roles.js';

const path = '/api/agents/:key/prompt-templates';
const columns = 'id, name, template, created_at, updated_at';
type Row = { id: string; name: string; template: string; created_at: Date; updated_at: Date };
type Params = { key: string; id: string };
const dto = (row: Row) => ({ ...row, id: Number(row.id) });
function fail(statusCode: number, message: string): never { throw Object.assign(new Error(message), { statusCode }); }
const options = { bodyLimit: 1024 * 1024 };

function input(value: unknown, partial: boolean) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '请提交模板字段');
  const body = value as Record<string, unknown>;
  if (!Object.keys(body).length || Object.keys(body).some(key => !['name', 'template'].includes(key))) fail(400, '模板只接受 name 和 template 字段');
  const result: { name?: string; template?: string } = {};
  for (const field of ['name', 'template'] as const) {
    if (partial && !Object.hasOwn(body, field)) continue;
    const raw = body[field], label = field === 'name' ? '模板名称' : '提示词';
    if (typeof raw !== 'string' || raw.includes('\0') || !raw.trim()) fail(400, `${label}必须是非空文本`);
    // Prompt whitespace and placeholders are preserved exactly.
    const text = field === 'name' ? raw.trim().replace(/\s+/gu, ' ') : raw;
    const limit = field === 'name' ? 120 : 128_000;
    if (Array.from(text).length > limit) fail(400, `${label}最多 ${limit} 个字符`);
    result[field] = text;
  }
  return result;
}
function templateID(value: string) {
  const id = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(id)) fail(400, '无效的模板编号');
  return id;
}
function writeError(error: unknown): never {
  if ((error as { code?: string }).code === '23505') fail(409, '此 Agent 的模板名称已存在');
  throw error;
}

export function registerAgentPromptTemplateRoutes(app: FastifyInstance) {
  // Lock the owner for writes so concurrent Agent deletion cannot orphan a preset.
  async function owner(db: typeof app.db, key: string, lock = false) {
    assertActiveRole(key);
    const row = (await db.query(`SELECT id FROM agents WHERE key=$1${lock ? ' FOR KEY SHARE' : ''}`, [key])).rows[0];
    if (!row) fail(404, 'Agent 不存在或已删除');
    return row.id;
  }
  app.get<{ Params: Params }>(path, async req => {
    const id = await owner(app.db, req.params.key);
    const { rows } = await app.db.query<Row>(`SELECT ${columns} FROM agent_prompt_templates WHERE agent_id=$1 ORDER BY updated_at DESC, id DESC`, [id]);
    return { templates: rows.map(dto) };
  });
  app.post<{ Params: Params }>(path, options, async (req, reply) => {
    const data = input(req.body, false);
    const row = await app.db.transaction(async db => {
      const id = await owner(db, req.params.key, true);
      return (await db.query<Row>(`INSERT INTO agent_prompt_templates(agent_id,name,nkey,template) VALUES($1,$2,$3,$4) RETURNING ${columns}`, [id, data.name, data.name!.toLowerCase(), data.template])).rows[0]!;
    }).catch(writeError);
    return reply.code(201).send(dto(row));
  });
  app.patch<{ Params: Params }>(`${path}/:id`, options, async req => {
    const id = templateID(req.params.id), data = input(req.body, true);
    return app.db.transaction(async db => {
      const agent = await owner(db, req.params.key, true);
      const { rows } = await db.query<Row>(`UPDATE agent_prompt_templates SET name=COALESCE($3,name),nkey=COALESCE($4,nkey),template=COALESCE($5,template) WHERE id=$1 AND agent_id=$2 RETURNING ${columns}`, [id, agent, data.name ?? null, data.name?.toLowerCase() ?? null, data.template ?? null]);
      if (!rows[0]) fail(404, '提示词模板不存在');
      return dto(rows[0]);
    }).catch(writeError);
  });
  app.delete<{ Params: Params }>(`${path}/:id`, async req => {
    const id = templateID(req.params.id);
    return app.db.transaction(async db => {
      const agent = await owner(db, req.params.key, true);
      const { rowCount } = await db.query('DELETE FROM agent_prompt_templates WHERE id=$1 AND agent_id=$2', [id, agent]);
      if (!rowCount) fail(404, '提示词模板不存在');
      return { deleted: id };
    });
  });
}
