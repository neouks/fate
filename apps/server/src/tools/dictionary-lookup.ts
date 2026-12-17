import {domainTool} from './define.js';
import type {ToolRunContext} from './context.js';

interface Query {
  mode: 'list' | 'info' | 'entries';
  dictionary_id?: number;
  category?: string;
  search?: string;
  offset?: number;
  limit?: number;
}

const MAX_DICTIONARY_PAGE = 1000;

export function dictionaryLookupTool(ctx: ToolRunContext) {
  return domainTool<Query>({
    name: 'dictionary_lookup',
    readOnly: true,
    description: '只读查询测试字典。list 分页列目录，info 按 ID 查基本信息，均不返回条目内容；仅 entries 按 ID 分页读取条目。info 的 size_bytes 为 UTF-8 文本字节数（每条含一个 LF 换行），不是磁盘占用。仅在授权测试确需时读取内容；不要把字典条目写入漏洞报告或普通事实。',
    parameters: {
      type: 'object',
      properties: {
        mode: {type:'string',enum:['list','info','entries'],description:'list 目录；info 单本信息与总条数、字节大小；entries 内容'},
        dictionary_id: {type:'integer',minimum:1,description:'info、entries 必填'},
        category: {type:'string',description:'list 分类名称精确匹配'},
        search: {type:'string',description:'list 搜索名称；entries 搜索条目'},
        offset: {type:'integer',minimum:0,description:'list、entries 从 0 开始；续页使用 next_offset'},
        limit: {type:'integer',minimum:1,maximum:MAX_DICTIONARY_PAGE,description:'list 默认 20，entries 默认 50；上限 1000，info 不使用。较大的结果会保存为工具原文引用，可用 context_get 续读'},
      }, required:['mode'], additionalProperties:false,
    },
    async run(args,c) {
      if(!['list','info','entries'].includes(args.mode))throw new Error('mode 须为 list、info 或 entries');
      if(args.mode==='info'){
        const id=Number(args.dictionary_id);
        if(!Number.isSafeInteger(id)||id<1)throw new Error('info 模式需要有效的 dictionary_id');
        const dictionary=(await c.db.query(`SELECT d.id,d.name,c.name AS category,stats.entry_count,stats.size_bytes
          FROM dictionaries d LEFT JOIN dictionary_categories c ON c.id=d.category_id
          CROSS JOIN LATERAL (SELECT count(*)::int AS entry_count,
            COALESCE(sum(octet_length(value)+1),0)::bigint AS size_bytes
            FROM dictionary_entries e WHERE e.dictionary_id=d.id) stats WHERE d.id=$1`,[id])).rows[0];
        if(!dictionary)throw new Error('字典不存在');
        return {dictionary:{...dictionary,id:Number(dictionary.id),size_bytes:Number(dictionary.size_bytes)}};
      }
      const offset=args.offset??0;
      if (!Number.isSafeInteger(offset)||offset<0) throw new Error('offset 无效');
      const limit=args.limit??(args.mode==='list'?20:50);
      if (!Number.isSafeInteger(limit)||limit<1||limit>MAX_DICTIONARY_PAGE) throw new Error('limit 须为 1-1000 的整数');
      if (args.mode === 'list') {
        const rows=await c.db.query(`SELECT d.id,d.name,c.name AS category,
          (SELECT count(*)::int FROM dictionary_entries e WHERE e.dictionary_id=d.id) AS entry_count
          FROM dictionaries d LEFT JOIN dictionary_categories c ON c.id=d.category_id
          WHERE ($1::text IS NULL OR c.nkey=lower($1)) AND ($2::text IS NULL OR d.name ILIKE '%'||$2||'%') ORDER BY d.name,d.id LIMIT $4 OFFSET $3`,
          [args.category??null,args.search?.slice(0,120)??null,offset,limit+1]);
        return {items:rows.rows.slice(0,limit).map(row=>({...row,id:Number(row.id)})),next_offset:rows.rows.length>limit?offset+limit:null};
      }
      const id=Number(args.dictionary_id);
      if (!Number.isSafeInteger(id) || id<1) throw new Error('entries 模式需要有效的 dictionary_id');
      const dictionary=(await c.db.query(`SELECT d.id,d.name,c.name AS category FROM dictionaries d
        LEFT JOIN dictionary_categories c ON c.id=d.category_id WHERE d.id=$1`,[id])).rows[0];
      if (!dictionary) throw new Error('字典不存在');
      const rows=await c.db.query(`SELECT id,value FROM dictionary_entries WHERE dictionary_id=$1
        AND ($2::text IS NULL OR value ILIKE '%'||$2||'%') ORDER BY id LIMIT $3 OFFSET $4`,
        [id,args.search?.slice(0,120)??null,limit+1,offset]);
      return {dictionary:{...dictionary,id:Number(dictionary.id)},items:rows.rows.slice(0,limit).map(row=>({...row,id:Number(row.id)})),next_offset:rows.rows.length>limit?offset+limit:null};
    },
  },ctx);
}
