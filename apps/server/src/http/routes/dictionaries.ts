import type { FastifyInstance } from 'fastify';
import {createHash} from 'node:crypto';
import type {Database} from '../../db/index.js';

const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
const MAX_IMPORT_LINES = 50_000;
const DOCUMENT_PAGE_LINES = 1000;

async function lockDictionary(db:Database,id:number,write=true) {
  const result=await db.query(`SELECT id FROM dictionaries WHERE id=$1 FOR ${write?'UPDATE':'SHARE'}`,[id]);
  if(!result.rowCount)throw Object.assign(new Error('字典不存在'),{statusCode:404});
}
const documentText=(lines:string[])=>lines.length?lines.join('\n')+'\n':'';
async function dictionaryDocument(db:Database,id:number,offset=0) {
  const stats=(await db.query<{count:number;bytes:string}>(`SELECT count(*)::int AS count,
    COALESCE(sum(octet_length(value)+1),0) AS bytes FROM dictionary_entries WHERE dictionary_id=$1`,[id])).rows[0]!;
  const editable=stats.count<=MAX_IMPORT_LINES&&Number(stats.bytes)<=MAX_IMPORT_BYTES;
  const start=editable?0:offset;
  const rows=(await db.query<{value:string}>(`SELECT value FROM dictionary_entries WHERE dictionary_id=$1
    ORDER BY id LIMIT $2 OFFSET $3`,[id,editable?MAX_IMPORT_LINES:DOCUMENT_PAGE_LINES,start])).rows;
  const content=documentText(rows.map(row=>row.value));
  return {content,version:createHash('sha256').update(content).digest('hex'),entry_count:stats.count,
    editable,offset:start,next_offset:start+rows.length,has_more:start+rows.length<stats.count};
}

function positiveID(raw: unknown): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error('无效的 ID'), {statusCode: 400});
  return id;
}
function boundedText(raw: unknown, label: string, max: number, required = false): string {
  if (typeof raw !== 'string') throw Object.assign(new Error(`${label}必须是文本`), {statusCode: 400});
  const value = raw.trim();
  if ((required && !value) || value.length > max) throw Object.assign(new Error(`${label}长度须为 ${required ? '1' : '0'}-${max} 字符`), {statusCode: 400});
  return value;
}
function collectionInput(raw: unknown) {
  const body = (raw ?? {}) as Record<string, unknown>;
  const tags = body.tags;
  if (!Array.isArray(tags) || tags.length > 20 || tags.some(tag => typeof tag !== 'string')) throw Object.assign(new Error('标签须为最多 20 个文本项'), {statusCode: 400});
  return {
    name: boundedText(body.name, '名称', 120, true),
    categoryID: body.category_id === null || body.category_id === undefined ? null : positiveID(body.category_id),
    description: boundedText(body.description ?? '', '说明', 500),
    tags: [...new Set(tags.map(tag => boundedText(tag, '标签', 40, true)))],
  };
}
function entryValue(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\r\n\0]/.test(raw)) {
    throw Object.assign(new Error('条目须为 1-2048 字符的单行文本'), {statusCode: 400});
  }
  return raw;
}
function importLines(content: unknown): {lines:string[];total:number} {
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_IMPORT_BYTES) {
    throw Object.assign(new Error('TXT 内容不得超过 4 MB'), {statusCode: 400});
  }
  const lines = content.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/).filter(line => line.length > 0);
  if (lines.length > MAX_IMPORT_LINES) throw Object.assign(new Error('单次最多导入 50000 条'), {statusCode: 400});
  return {lines:[...new Set(lines.map(entryValue))],total:lines.length};
}

export function registerDictionaryRoutes(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith('/api/dictionaries')) reply.header('Cache-Control', 'no-store');
    return payload;
  });
  const overview = `SELECT d.id,d.name,d.category_id,c.name AS category,d.tags,d.description,d.created_at,d.updated_at,
    (SELECT count(*)::int FROM dictionary_entries e WHERE e.dictionary_id=d.id) AS entry_count
    FROM dictionaries d LEFT JOIN dictionary_categories c ON c.id=d.category_id`;

  app.get('/api/dictionary-categories', async () => {
    const rows=await app.db.query(`SELECT c.id,c.name,c.created_at,c.updated_at,
      (SELECT count(*)::int FROM dictionaries d WHERE d.category_id=c.id) AS dictionary_count
      FROM dictionary_categories c ORDER BY c.name`);
    return {items:rows.rows.map(row=>({...row,id:Number(row.id)}))};
  });

  app.post('/api/dictionary-categories', async (req, reply) => {
    const name=boundedText((req.body as {name?:unknown})?.name,'分类名称',80,true);
    try {
      const result=await app.db.query('INSERT INTO dictionary_categories(name,nkey) VALUES($1,$2) RETURNING id,name',
        [name,name.toLowerCase()]);
      return reply.code(201).send({...result.rows[0],id:Number(result.rows[0]!.id)});
    } catch(error) {
      if((error as {code?:string}).code==='23505')return reply.code(409).send({error:'分类名称已存在'});
      throw error;
    }
  });

  app.patch('/api/dictionary-categories/:id', async (req, reply) => {
    const id=positiveID((req.params as {id:string}).id);
    const name=boundedText((req.body as {name?:unknown})?.name,'分类名称',80,true);
    try {
      const result=await app.db.query(`UPDATE dictionary_categories SET name=$2,nkey=$3,updated_at=now()
        WHERE id=$1 RETURNING id,name`,[id,name,name.toLowerCase()]);
      if(!result.rowCount)return reply.code(404).send({error:'分类不存在'});
      return {...result.rows[0],id};
    } catch(error) {
      if((error as {code?:string}).code==='23505')return reply.code(409).send({error:'分类名称已存在'});
      throw error;
    }
  });

  app.delete('/api/dictionary-categories/:id', async (req, reply) => {
    const id=positiveID((req.params as {id:string}).id);
    const result=await app.db.query('DELETE FROM dictionary_categories WHERE id=$1',[id]);
    if(!result.rowCount)return reply.code(404).send({error:'分类不存在'});
    return {deleted:true};
  });

  app.get('/api/dictionaries', async req => {
    const q = req.query as Record<string, unknown>;
    const search = typeof q.search === 'string' ? q.search.slice(0, 120) : '';
    const rows = await app.db.query(`${overview} WHERE ($1='' OR d.name ILIKE '%'||$1||'%'
      OR c.name ILIKE '%'||$1||'%' OR EXISTS
        (SELECT 1 FROM unnest(d.tags) tag WHERE tag ILIKE '%'||$1||'%')) ORDER BY d.updated_at DESC,d.id DESC`, [search]);
    return {items: rows.rows.map(row=>({...row,id:Number(row.id),category_id:row.category_id===null?null:Number(row.category_id)}))};
  });

  app.post('/api/dictionaries', async (req, reply) => {
    const data = collectionInput(req.body);
    try {
      const result = await app.db.query(`INSERT INTO dictionaries(name,category_id,tags,description)
        VALUES($1,$2,$3,$4) RETURNING id`, [data.name,data.categoryID,data.tags,data.description]);
      return reply.code(201).send({id: Number(result.rows[0]!.id)});
    } catch (error) {
      if ((error as {code?: string}).code === '23505') return reply.code(409).send({error:'字典名称已存在'});
      if ((error as {code?: string}).code === '23503') return reply.code(400).send({error:'分类不存在'});
      throw error;
    }
  });

  app.patch('/api/dictionaries/:id', async (req, reply) => {
    const id = positiveID((req.params as {id: string}).id);
    const data = collectionInput(req.body);
    try {
      const result = await app.db.query(`UPDATE dictionaries SET name=$2,category_id=$3,tags=$4,
        description=$5,updated_at=now() WHERE id=$1 RETURNING id`,
      [id,data.name,data.categoryID,data.tags,data.description]);
      if (!result.rowCount) return reply.code(404).send({error:'字典不存在'});
      return {id};
    } catch (error) {
      if ((error as {code?: string}).code === '23505') return reply.code(409).send({error:'字典名称已存在'});
      if ((error as {code?: string}).code === '23503') return reply.code(400).send({error:'分类不存在'});
      throw error;
    }
  });

  app.delete('/api/dictionaries/:id', async (req, reply) => {
    const id = positiveID((req.params as {id: string}).id);
    const result = await app.db.query('DELETE FROM dictionaries WHERE id=$1', [id]);
    if (!result.rowCount) return reply.code(404).send({error:'字典不存在'});
    return {deleted: true};
  });

  app.get('/api/dictionaries/:id/content',async req=>{
    const id=positiveID((req.params as {id:string}).id);
    const offset=Number((req.query as {offset?:string}).offset??0);
    if(!Number.isSafeInteger(offset)||offset<0)throw Object.assign(new Error('offset 无效'),{statusCode:400});
    return app.db.transaction(async db=>{await lockDictionary(db,id,false);return dictionaryDocument(db,id,offset);});
  });

  app.put('/api/dictionaries/:id/content',async req=>{
    const id=positiveID((req.params as {id:string}).id);
    const body=req.body as {content?:unknown;version?:unknown};
    if(typeof body?.version!=='string'||!/^[a-f0-9]{64}$/.test(body.version))
      throw Object.assign(new Error('缺少字典版本，请重新读取后保存'),{statusCode:428});
    const {lines,total}=importLines(body.content);
    const content=documentText(lines);
    if(Buffer.byteLength(content,'utf8')>MAX_IMPORT_BYTES)throw Object.assign(new Error('字典内容不得超过 4 MB'),{statusCode:400});
    return app.db.transaction(async db=>{
      await lockDictionary(db,id);
      const current=await dictionaryDocument(db,id);
      if(!current.editable)throw Object.assign(new Error('大字典仅支持分页查看、导入和导出，不能用片段覆盖全文'),{statusCode:413});
      if(current.version!==body.version)throw Object.assign(new Error('字典已被其他操作修改；请先备份当前编辑内容，再重新读取'),{statusCode:409});
      if(content!==current.content){
        await db.query('DELETE FROM dictionary_entries WHERE dictionary_id=$1',[id]);
        for(let start=0;start<lines.length;start+=1000)
          await db.query(`INSERT INTO dictionary_entries(dictionary_id,value)
            SELECT $1::bigint,value FROM unnest($2::text[]) WITH ORDINALITY AS entry(value,position) ORDER BY position`,[id,lines.slice(start,start+1000)]);
        await db.query('UPDATE dictionaries SET updated_at=now() WHERE id=$1',[id]);
      }
      return {...await dictionaryDocument(db,id),duplicates:total-lines.length};
    });
  });

  app.get('/api/dictionaries/:id/entries', async (req, reply) => {
    const id = positiveID((req.params as {id: string}).id);
    const q = req.query as Record<string, unknown>;
    const offset = q.offset === undefined ? 0 : Number(q.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) return reply.code(400).send({error:'offset 无效'});
    const search = typeof q.search === 'string' ? q.search.slice(0, 120) : '';
    const found = await app.db.query('SELECT id FROM dictionaries WHERE id=$1', [id]);
    if (!found.rowCount) return reply.code(404).send({error:'字典不存在'});
    const result = await app.db.query(`SELECT id,value,created_at
      FROM dictionary_entries WHERE dictionary_id=$1 AND ($2='' OR value ILIKE '%'||$2||'%')
      ORDER BY id LIMIT 100 OFFSET $3`, [id,search,offset]);
    const count = await app.db.query<{total:number}>(`SELECT count(*)::int AS total FROM dictionary_entries
      WHERE dictionary_id=$1 AND ($2='' OR value ILIKE '%'||$2||'%')`,[id,search]);
    return {items: result.rows.map(row=>({...row,id:Number(row.id)})),total: Number(count.rows[0]?.total ?? 0),offset};
  });

  app.post('/api/dictionaries/:id/entries', async (req, reply) => {
    const id = positiveID((req.params as {id: string}).id);
    const value = entryValue((req.body as {value?: unknown})?.value);
    return app.db.transaction(async db=>{
      await lockDictionary(db,id);
      const result=await db.query(`INSERT INTO dictionary_entries(dictionary_id,value)
        VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id`,[id,value]);
      if(!result.rowCount)return reply.code(409).send({error:'条目已存在'});
      await db.query('UPDATE dictionaries SET updated_at=now() WHERE id=$1',[id]);
      return reply.code(201).send({id:Number(result.rows[0]!.id)});
    });
  });

  app.patch('/api/dictionaries/:id/entries/:entryID', async (req, reply) => {
    const id = positiveID((req.params as {id: string}).id);
    const entryID = positiveID((req.params as {entryID: string}).entryID);
    const value = entryValue((req.body as {value?: unknown})?.value);
    try {
      return await app.db.transaction(async db=>{
        await lockDictionary(db,id);
        const result=await db.query('UPDATE dictionary_entries SET value=$3 WHERE dictionary_id=$1 AND id=$2',[id,entryID,value]);
        if(!result.rowCount)return reply.code(404).send({error:'条目不存在'});
        await db.query('UPDATE dictionaries SET updated_at=now() WHERE id=$1',[id]);
        return {id:entryID};
      });
    } catch (error) {
      if ((error as {code?: string}).code === '23505') return reply.code(409).send({error:'条目已存在'});
      throw error;
    }
  });

  app.delete('/api/dictionaries/:id/entries/:entryID', async (req, reply) => {
    const id = positiveID((req.params as {id: string}).id);
    const entryID = positiveID((req.params as {entryID: string}).entryID);
    return app.db.transaction(async db=>{
      await lockDictionary(db,id);
      const result=await db.query('DELETE FROM dictionary_entries WHERE dictionary_id=$1 AND id=$2',[id,entryID]);
      if(!result.rowCount)return reply.code(404).send({error:'条目不存在'});
      await db.query('UPDATE dictionaries SET updated_at=now() WHERE id=$1',[id]);
      return {deleted:true};
    });
  });

  app.post('/api/dictionaries/:id/import', async (req, reply) => {
    const id = positiveID((req.params as {id: string}).id);
    const {lines,total} = importLines((req.body as {content?: unknown})?.content);
    const inserted = await app.db.transaction(async db => {
      const found = await db.query('SELECT id FROM dictionaries WHERE id=$1 FOR UPDATE', [id]);
      if (!found.rowCount) throw Object.assign(new Error('字典不存在'), {statusCode: 404});
      let count = 0;
      for (let start=0; start<lines.length; start+=1000) {
        const result = await db.query(`INSERT INTO dictionary_entries(dictionary_id,value)
          SELECT $1::bigint,unnest($2::text[]) ON CONFLICT DO NOTHING`, [id,lines.slice(start,start+1000)]);
        count += result.rowCount ?? 0;
      }
      if (count) await db.query('UPDATE dictionaries SET updated_at=now() WHERE id=$1', [id]);
      return count;
    });
    return reply.send({total,inserted,duplicates: total-inserted});
  });

  app.get('/api/dictionaries/:id/export', async (req, reply) => {
    const id = positiveID((req.params as {id: string}).id);
    const found = await app.db.query<{name:string}>('SELECT name FROM dictionaries WHERE id=$1', [id]);
    if (!found.rows[0]) return reply.code(404).send({error:'字典不存在'});
    const rows = await app.db.query<{value:string}>('SELECT value FROM dictionary_entries WHERE dictionary_id=$1 ORDER BY id', [id]);
    reply.header('Cache-Control','no-store').header('Content-Type','text/plain; charset=utf-8');
    reply.header('Content-Disposition',`attachment; filename="dictionary-${id}.txt"`);
    return reply.send(rows.rows.length ? rows.rows.map(row=>row.value).join('\n')+'\n' : '');
  });
}
