import type {FastifyInstance} from 'fastify';
import {toolHistoryTarget,mcpHistoryTarget,historyQuery,readToolHistory,readToolHistoryContent} from '../../db/tool-call-history.js';
export function registerToolHistoryRoutes(app:FastifyInstance){
 for(const kind of ['tools','mcp'] as const){
  const base=`/api/${kind}/:${kind==='tools'?'key':'id'}/call-history`;
  const target=(p:Record<string,string>)=>kind==='tools'?toolHistoryTarget(app.db,p.key!):mcpHistoryTarget(app.db,Number(p.id));
  app.get(base,async(req,reply)=>{
   reply.header('Cache-Control','no-store');const query=historyQuery(req.query as Record<string,unknown>);
   return readToolHistory(app.db,await target(req.params as Record<string,string>),query);
  });
  app.get(base+'/content',async(req,reply)=>{
   reply.header('Cache-Control','no-store');const q=req.query as Record<string,unknown>;
   if(typeof q.call!=='string'||typeof q.part!=='string')throw Object.assign(new Error('缺少调用编号或内容类型'),{statusCode:400});
   return readToolHistoryContent(app.db,await target(req.params as Record<string,string>),q.call,q.part,q);
  });
 }
}
