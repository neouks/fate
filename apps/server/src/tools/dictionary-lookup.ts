import {exportDictionaries,dictionaryExportStatus} from '../dictionaries/export.js';
import {domainTool} from './define.js';
import type {ToolRunContext} from './context.js';

interface Query {
  mode: 'categories' | 'list' | 'info' | 'entries' | 'export' | 'status';
  dictionary_ids?:number[];job_id?:string;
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
    readOnly: false,
    transactional:false,
    description: '查询平台字典并在宿主指定工作目录生成快照；不修改平台原始字典、不执行网络测试。export 按 dictionary_ids 完整导出内容文件，返回条目数、文件路径及校验值，不只导出当前页；status 用 job_id 核对导出文件完整性。导出或读取内容不代表实际测试，不记录测试完成状态。categories 分页列分类和各分类的字典数量，同时返回未分类字典数量；list 列字典，可按分类筛选；info 按 ID 查基本信息。仅 entries 按 ID 分页读取条目，items 为原始字符串数组，不含条目 ID。所有分页均用 next_offset 续读，null 表示结束。info 的 size_bytes 为 UTF-8 文本字节数（每条含一个 LF 换行），不是磁盘占用。仅在授权测试确需时读取内容；不要把字典条目写入漏洞报告或普通事实。',
    parameters: {
      type: 'object',
      properties: {
        mode: {type:'string',enum:['categories','list','info','entries','export','status'],description:'categories 分类；list 字典目录；info 信息；entries 内容；export 完整文件；status 导出完整性'},
        dictionary_ids:{type:'array',items:{type:'integer',minimum:1},minItems:1,maxItems:1000,description:'export 要完整导出的字典 ID，可选用 dictionary_id 导出一本'},
        job_id:{type:'string',description:'status 必填，使用 export 返回的 job_id，仅核对当前工作目录内的导出文件'},
        dictionary_id: {type:'integer',minimum:1,description:'info、entries 必填'},
        category: {type:'string',description:'list 分类名称精确匹配（忽略大小写）；传空字符串只查未分类，省略则查全部字典'},
        search: {type:'string',description:'categories 搜索分类名称；list 搜索字典名称；entries 搜索条目'},
        offset: {type:'integer',minimum:0,description:'categories、list、entries 从 0 开始；续页使用 next_offset'},
        limit: {type:'integer',minimum:1,maximum:MAX_DICTIONARY_PAGE,description:'categories、list 默认 20，entries 默认 50；上限 1000，info 不使用。较大的结果会保存为工具原文引用，可用 context_get 续读'},
      }, required:['mode'], additionalProperties:false,
    },
    async run(args,c) {
      if(!['categories','list','info','entries','export','status'].includes(args.mode))throw new Error('无效 mode，请按工具定义选择');
      if(args.mode==='export'){
        if(args.dictionary_id!==undefined&&args.dictionary_ids!==undefined)throw new Error('export 只填写 dictionary_id 或 dictionary_ids 之一');
        if([args.offset,args.limit,args.category,args.search].some(value=>value!==undefined))throw new Error('export 完整导出所选字典，不接受分页或筛选参数');
        return exportDictionaries(c,args.dictionary_ids??(args.dictionary_id?[args.dictionary_id]:undefined));
      }
      if(args.mode==='status')return dictionaryExportStatus(c,args.job_id??'');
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
      const limit=args.limit??(args.mode==='entries'?50:20);
      if (!Number.isSafeInteger(limit)||limit<1||limit>MAX_DICTIONARY_PAGE) throw new Error('limit 须为 1-1000 的整数');
      if (args.mode === 'categories') {
        const rows=await c.db.query(`SELECT c.name,
          (SELECT count(*)::int FROM dictionaries d WHERE d.category_id=c.id) AS dictionary_count
          FROM dictionary_categories c WHERE ($1::text IS NULL OR c.name ILIKE '%'||$1||'%')
          ORDER BY c.name,c.id LIMIT $2 OFFSET $3`,[args.search?.slice(0,120)??null,limit+1,offset]);
        const uncategorized=await c.db.query('SELECT count(*)::int AS count FROM dictionaries WHERE category_id IS NULL');
        return {items:rows.rows.slice(0,limit),uncategorized_count:Number(uncategorized.rows[0]!.count),
          next_offset:rows.rows.length>limit?offset+limit:null};
      }
      if (args.mode === 'list') {
        const rows=await c.db.query(`SELECT d.id,d.name,c.name AS category,
          (SELECT count(*)::int FROM dictionary_entries e WHERE e.dictionary_id=d.id) AS entry_count
          FROM dictionaries d LEFT JOIN dictionary_categories c ON c.id=d.category_id
          WHERE ($1::text IS NULL OR ($1='' AND d.category_id IS NULL) OR c.nkey=lower($1)) AND ($2::text IS NULL OR d.name ILIKE '%'||$2||'%') ORDER BY d.name,d.id LIMIT $4 OFFSET $3`,
          [args.category?.trim()??null,args.search?.slice(0,120)??null,offset,limit+1]);
        return {items:rows.rows.slice(0,limit).map(row=>({...row,id:Number(row.id)})),next_offset:rows.rows.length>limit?offset+limit:null};
      }
      const id=Number(args.dictionary_id);
      if (!Number.isSafeInteger(id) || id<1) throw new Error('entries 模式需要有效的 dictionary_id');
      const dictionary=(await c.db.query(`SELECT d.id,d.name,c.name AS category FROM dictionaries d
        LEFT JOIN dictionary_categories c ON c.id=d.category_id WHERE d.id=$1`,[id])).rows[0];
      if (!dictionary) throw new Error('字典不存在');
      const rows=await c.db.query(`SELECT value FROM dictionary_entries WHERE dictionary_id=$1
        AND ($2::text IS NULL OR value ILIKE '%'||$2||'%') ORDER BY id LIMIT $3 OFFSET $4`,
        [id,args.search?.slice(0,120)??null,limit+1,offset]);
      return {dictionary:{...dictionary,id:Number(dictionary.id)},items:rows.rows.slice(0,limit).map(row=>row.value),next_offset:rows.rows.length>limit?offset+limit:null};
    },
  },ctx);
}
