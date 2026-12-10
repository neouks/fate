import type {FastifyInstance} from 'fastify';
import {DictionaryImport,dictionaryZip,IMPORT_LIMITS,importError} from '../../dictionaries/archive.js';
import {resourceUsageRows,resourceUsageAggregate} from '../../db/resource-usage.js';

// Escape unsafe filename characters without introducing slash/case collisions.
const exportName=(name:string)=>name.replace(/[%<>:"/\\|?*\x00-\x1f]|^\.+|[. ]+$/g,value=>Array.from(Buffer.from(value)).map(byte=>'%'+byte.toString(16).padStart(2,'0')).join(''));
export function registerDictionaryTransferRoutes(app:FastifyInstance){
  app.post('/api/dictionaries/import',async(req,reply)=>{
    const batch=new DictionaryImport();
    for await(const part of req.parts({preservePath:true,limits:{fileSize:IMPORT_LIMITS.upload,files:IMPORT_LIMITS.files,fields:0,parts:IMPORT_LIMITS.files}})){
      if(part.type!=='file')continue;
      await batch.addUpload(part.filename,await part.toBuffer());
    }
    if(!batch.files.length)throw importError('没有可导入的字典文本文件');
    const items=await app.db.transaction(async db=>{
      const result=[];
      // Same ordering across concurrent imports avoids lock-order deadlocks.
      for(const file of [...batch.files].sort((a,b)=>`${a.category??''}/${a.name}`.toLowerCase().localeCompare(`${b.category??''}/${b.name}`.toLowerCase()))){
        let categoryID:number|null=null;
        if(file.category){
          const category=await db.query(`INSERT INTO dictionary_categories(name,nkey) VALUES($1,lower($1))
            ON CONFLICT(nkey) DO UPDATE SET nkey=EXCLUDED.nkey RETURNING id`,[file.category]);
          categoryID=Number(category.rows[0]!.id);
        }
        const created=await db.query(`INSERT INTO dictionaries(name,category_id) VALUES($1,$2)
          ON CONFLICT(COALESCE(category_id,0),lower(name)) DO NOTHING RETURNING id`,[file.name,categoryID]);
        const found=created.rows[0]??(await db.query(`SELECT id FROM dictionaries WHERE category_id IS NOT DISTINCT FROM $1::bigint AND lower(name)=lower($2) FOR UPDATE`,[categoryID,file.name])).rows[0];
        if(!found)throw Object.assign(new Error('字典被并发移动或删除，请重试导入'),{statusCode:409});
        const id=Number(found.id);
        let inserted=0;
        for(let start=0;start<file.lines.length;start+=1000){
          const rows=await db.query(`INSERT INTO dictionary_entries(dictionary_id,value)
            SELECT $1::bigint,value FROM unnest($2::text[]) WITH ORDINALITY AS entry(value,position) ORDER BY position
            ON CONFLICT DO NOTHING`,[id,file.lines.slice(start,start+1000)]);
          inserted+=rows.rowCount??0;
        }
        if(inserted)await db.query('UPDATE dictionaries SET updated_at=now() WHERE id=$1',[id]);
        result.push({id,path:file.path,name:file.name,category:file.category,created:!!created.rowCount,total:file.total,inserted,duplicates:file.total-inserted});
      }
      return result;
    });
    return reply.code(201).send({items,skipped:batch.skipped,inserted:items.reduce((n,item)=>n+item.inserted,0),duplicates:items.reduce((n,item)=>n+item.duplicates,0)});
  });

  app.get('/api/dictionaries/export',async(req,reply)=>{
    const raw=(req.query as {category_id?:string}).category_id;
    const categoryID=raw===undefined?null:Number(raw);
    if(categoryID!==null&&(!Number.isSafeInteger(categoryID)||categoryID<0))throw importError('分类 ID 无效');
    const files=await app.db.transaction(async db=>{
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const dictionaries=(await db.query<{id:string;name:string;category:string|null;bytes:string}>(`SELECT d.id,d.name,c.name AS category,
        (SELECT COALESCE(sum(octet_length(value)+1),0) FROM dictionary_entries WHERE dictionary_id=d.id) AS bytes
        FROM dictionaries d LEFT JOIN dictionary_categories c ON c.id=d.category_id
        WHERE ($1::bigint IS NULL OR COALESCE(d.category_id,0)=$1) ORDER BY c.name,d.name,d.id LIMIT $2`,[categoryID,IMPORT_LIMITS.files+1])).rows;
      if(dictionaries.length>IMPORT_LIMITS.files||dictionaries.reduce((n,row)=>n+Number(row.bytes),0)>IMPORT_LIMITS.expanded||dictionaries.some(row=>Number(row.bytes)>IMPORT_LIMITS.file))throw importError('批量导出超过限制（512 个字典 / 64 MB / 单个 16 MB），请缩小分类范围或单独导出');
      const result=[];
      for(const dictionary of dictionaries){
        const rows=(await db.query<{value:string}>('SELECT value FROM dictionary_entries WHERE dictionary_id=$1 ORDER BY id',[dictionary.id])).rows;
        result.push({path:(dictionary.category?exportName(dictionary.category)+'/':'')+exportName(dictionary.name)+'.txt',data:Buffer.from(rows.length?rows.map(row=>row.value).join('\n')+'\n':'')});
      }
      return result;
    });
    return reply.header('Content-Type','application/zip').header('Content-Disposition','attachment; filename="dictionaries.zip"').send(dictionaryZip(files));
  });

  app.get('/api/dictionaries/:id/usage',async(req,reply)=>{
    const id=Number((req.params as {id:string}).id);
    const {page='1',outcome='',agent=''}=req.query as Record<string,string>;
    const pageNo=Number(page);
    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(pageNo)||pageNo<1||pageNo>1_000_000||!['','pending','failed','succeeded','unknown'].includes(outcome)||agent.length>120)throw importError('引用记录查询参数无效');
    if(!(await app.db.query('SELECT id FROM dictionaries WHERE id=$1',[id])).rowCount)return reply.code(404).send({error:'字典不存在'});
    const where=`kind='dictionary' AND dictionary_id=$1 AND ($2='' OR outcome=$2) AND ($3='' OR agent_key ILIKE '%'||$3||'%')`;
    const [stats,calls]=await Promise.all([
      app.db.query(`SELECT ${resourceUsageAggregate} FROM (${resourceUsageRows}) u WHERE ${where}`,[id,outcome,agent]),
      app.db.query(`SELECT call_id,ts,agent_key,task_id,conversation_id,intent_id,outcome FROM (${resourceUsageRows}) u WHERE ${where} ORDER BY ts DESC,call_id DESC LIMIT 20 OFFSET $4`,[id,outcome,agent,(pageNo-1)*20]),
    ]);
    return {stats:stats.rows[0],items:calls.rows.map(row=>({...row,task_id:row.task_id==null?null:Number(row.task_id),conversation_id:row.conversation_id==null?null:Number(row.conversation_id),intent_id:row.intent_id==null?null:Number(row.intent_id)})),page:pageNo,size:20};
  });
}
