import type {FastifyInstance} from 'fastify';
import {readOperations} from '../../db/operation-journal.js';
import {runContext} from '../../tools/context.js';

/** Read-only operation history for the authenticated task API. */
export function registerOperationRoutes(app:FastifyInstance){
  app.get('/api/tasks/:id/operations',async(req,reply)=>{
    const task=await app.db.tasks().getTask(Number((req.params as {id:string}).id));
    if(!task)return reply.code(404).send({error:'task not found'});
    const q=req.query as Record<string,string>;
    return readOperations(runContext(app.db,task.id,task.exploration_id,'mainagent'),{
      intent_id:q.intent_id?Number(q.intent_id):undefined,id:q.operation_id?Number(q.operation_id):undefined,
      after:q.cursor?Number(q.cursor):undefined,limit:q.limit?Number(q.limit):undefined});
  });
}
