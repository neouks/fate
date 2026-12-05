import {domainTool} from './define.js';
import type {ToolRunContext} from './context.js';

interface Query {
  mode: 'list' | 'entries';
  dictionary_id?: number;
  kind?: 'username' | 'password';
  category?: string;
  tag?: string;
  search?: string;
  offset?: number;
  limit?: number;
}

export function dictionaryLookupTool(ctx: ToolRunContext) {
  return domainTool<Query>({
    name: 'dictionary_lookup',
    readOnly: true,
    description: '查询用户维护的用户名或密码字典。先用 mode=list 按类型、分类、标签查可用字典，再用 mode=entries 和 dictionary_id 分页读取条目。仅在授权测试确需时查询；不要把字典条目写入漏洞报告或普通事实。',
    parameters: {
      type: 'object',
      properties: {
        mode: {type:'string',enum:['list','entries'],description:'list 查询字典目录；entries 查询条目'},
        dictionary_id: {type:'integer',description:'entries 模式必填的字典 ID'},
        kind: {type:'string',enum:['username','password']},
        category: {type:'string'}, tag: {type:'string'}, search: {type:'string'},
        offset: {type:'integer',minimum:0,description:'条目偏移量'},
        limit: {type:'integer',minimum:1,maximum:50,description:'每页最多 50 条'},
      }, required:['mode'], additionalProperties:false,
    },
    async run(args,c) {
      const offset=args.offset??0;
      if (!Number.isSafeInteger(offset)||offset<0) throw new Error('offset 无效');
      if (args.mode === 'list') {
        const rows=await c.db.query(`SELECT d.id,d.name,d.kind,d.category,d.tags,d.description,
          (SELECT count(*)::int FROM dictionary_entries e WHERE e.dictionary_id=d.id) AS entry_count
          FROM dictionaries d WHERE ($1::text IS NULL OR d.kind=$1)
          AND ($2::text IS NULL OR d.category=$2) AND ($3::text IS NULL OR $3=ANY(d.tags))
          AND ($4::text IS NULL OR d.name ILIKE '%'||$4||'%') ORDER BY d.name LIMIT 101 OFFSET $5`,
          [args.kind??null,args.category??null,args.tag??null,args.search?.slice(0,120)??null,offset]);
        return {items:rows.rows.slice(0,100).map(row=>({...row,id:Number(row.id)})),next_offset:rows.rows.length>100?offset+100:null};
      }
      const id=Number(args.dictionary_id);
      if (!Number.isSafeInteger(id) || id<1) throw new Error('entries 模式需要有效的 dictionary_id');
      const limit=args.limit??50;
      if (!Number.isSafeInteger(limit)||limit<1||limit>50) throw new Error('limit 无效');
      const dictionary=(await c.db.query('SELECT id,name,kind,category,tags FROM dictionaries WHERE id=$1',[id])).rows[0];
      if (!dictionary) throw new Error('字典不存在');
      const rows=await c.db.query(`SELECT id,value FROM dictionary_entries WHERE dictionary_id=$1
        AND ($2::text IS NULL OR value ILIKE '%'||$2||'%') ORDER BY id LIMIT $3 OFFSET $4`,
        [id,args.search?.slice(0,120)??null,limit+1,offset]);
      return {dictionary:{...dictionary,id:Number(dictionary.id)},items:rows.rows.slice(0,limit).map(row=>({...row,id:Number(row.id)})),next_offset:rows.rows.length>limit?offset+limit:null};
    },
  },ctx);
}
