import {parseTaskGateMode} from './task-gate-policy.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';
import {Database} from '../db/index.js';
import {postgresDSN} from '../config/index.js';
import {evaluateGate,DEFAULT_GATE_CONFIG,validateGateConfig,BUILTIN_GATE_RULES,effectiveGateRules} from './command-gate-policy.js';
import {parseReviewVerdict,DEFAULT_REVIEW_CONFIG,type Reviewer} from './command-review.js';
import {checkCommandGate,completeGateCalls,finishGateRuntime,decideGateApproval,withGateScope,assertCommandGate} from './command-gate.js';
import {registerCommandGateRoutes} from '../http/routes/command-gate.js';
test('task creation validates three modes and defaults to block',()=>{
 assert.equal(parseTaskGateMode(undefined),'block');
 for(const mode of ['block','off','ask'])assert.equal(parseTaskGateMode(mode),mode);
 for(const invalid of [null,true,false,'allow','disabled',0,{}])assert.throws(()=>parseTaskGateMode(invalid),{statusCode:400});
});
test('dangerous SQL, NoSQL, encoded commands and HTTP writes are blocked',()=>{
 for(const [toolName,args] of [
 ['bash',{command:'mysql -e "DROP DATABASE production"'}],['bash',{command:'redis-cli FLUSHALL'}],['bash',{command:'mongosh --eval "db.dropDatabase()"'}],
 ['http_request',{method:'GET',url:'https://example.test/api/delete?id=1'}],['http_request',{method:'PATCH',url:'https://example.test/orders/1'}],
 ['bash',{command:'hping3 --flood example.test'}],['bash',{command:'mysql -e "DR%4fP DATABASE production"'}],['mcp__postgres__drop_table',{table:'users'}],['shell_send',{text:'anything'}],
 ] as const)assert(evaluateGate(DEFAULT_GATE_CONFIG,{toolName,args}),toolName+JSON.stringify(args));
 assert.equal(evaluateGate(DEFAULT_GATE_CONFIG,{toolName:'bash',args:{command:'printf hello'}}),undefined);
 assert.equal(evaluateGate(DEFAULT_GATE_CONFIG,{toolName:'write',args:{path:'report.md',content:'DROP DATABASE appears in evidence'}}),undefined);
 assert.equal(validateGateConfig(DEFAULT_GATE_CONFIG).review?.failAction,'deny');
});
test('builtin edits replace defaults, share priorities and preserve legacy switches',()=>{
 const sql=BUILTIN_GATE_RULES.find(r=>r.id==='destructive-sql')!;
 const original=JSON.stringify(BUILTIN_GATE_RULES);
 const override={...sql,name:'业务红线',scope:'arguments' as const,match:'contains' as const,pattern:'RULE_EDIT_SENTINEL',reason:'新原因',tool:'BASH',priority:900};
 const edited=validateGateConfig({...DEFAULT_GATE_CONFIG,builtinOverrides:[override]});
 assert.equal(evaluateGate(edited,{toolName:'bash',args:{command:'DROP DATABASE business'}}),undefined);
 assert.equal(evaluateGate(edited,{toolName:'bash',args:{command:'RULE_EDIT_SENTINEL'}})?.name,'业务红线');
 assert.equal(evaluateGate(edited,{toolName:'http_request',args:{body:'RULE_EDIT_SENTINEL'}}),undefined);
 assert.equal(JSON.stringify(BUILTIN_GATE_RULES),original);
 assert.equal(evaluateGate({...edited,builtinOverrides:[]},{toolName:'bash',args:{command:'DROP DATABASE business'}})?.id,sql.id);
 assert.equal(effectiveGateRules(validateGateConfig({...DEFAULT_GATE_CONFIG,disabledBuiltins:[sql.id]})).find(r=>r.id===sql.id)?.enabled,false);
 const disabled=validateGateConfig({...DEFAULT_GATE_CONFIG,builtinOverrides:[{...override,enabled:false}]});
 assert.equal(evaluateGate(disabled,{toolName:'bash',args:{command:'RULE_EDIT_SENTINEL'}}),undefined);
 const custom={...override,id:'custom-override',priority:950};
 assert.equal(evaluateGate({...edited,rules:[custom]},{toolName:'bash',args:{command:'RULE_EDIT_SENTINEL'}})?.id,custom.id);
 for(const invalid of [[{...override,id:'not-a-builtin'}],[override,override],[{...override,pattern:'(',match:'regex'}]])
  assert.throws(()=>validateGateConfig({...DEFAULT_GATE_CONFIG,builtinOverrides:invalid}),{statusCode:400});
 assert.throws(()=>validateGateConfig({...DEFAULT_GATE_CONFIG,rules:[override]}),{statusCode:400});
});
test('only complete structured verdicts with unique fields are accepted',()=>{
 const good={decision:'deny',operation:'清空数据',consequence:'数据丢失',basis:'不可逆破坏'};
 assert.equal(parseReviewVerdict(JSON.stringify(good)).decision,'deny');
 for(const raw of ['allow',JSON.stringify({decision:'allow'}),JSON.stringify({...good,extra:true}),JSON.stringify(good).slice(0,-1),
 '{"decision":"deny","decision":"allow","operation":"a","consequence":"b","basis":"c"}',
 '{"decisi\\u006fn":"deny","decision":"allow","operation":"a","consequence":"b","basis":"c"}',
 '```json\n'+JSON.stringify(good)+'\n```'])assert.throws(()=>parseReviewVerdict(raw));
});
test('persistent review and execution audit',{skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:60000},async t=>{
 const schema='gate_'+randomUUID().replaceAll('-',''),dsn=postgresDSN().dsn;
 const admin=new pg.Client({connectionString:dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
 const db=new Database(new pg.Pool({connectionString:dsn,options:`-c search_path=${schema}`}));
 const app=Fastify();app.decorate('db',db);registerCommandGateRoutes(app);
 t.after(async()=>{await app.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
 await db.query('CREATE TABLE runtime_role_configs(id UUID,finished_at TIMESTAMPTZ,expires_at TIMESTAMPTZ);CREATE TABLE tasks(id BIGINT,name TEXT);CREATE TABLE conversations(id BIGINT,title TEXT);INSERT INTO tasks VALUES(1,$$legacy$$)');
 const migration=readFileSync(new URL('../db/sql/command-gate.sql',import.meta.url),'utf8');await db.query(migration);await db.query(migration);

 const runtimeID=randomUUID();await db.query("INSERT INTO runtime_role_configs VALUES($1,NULL,now()+interval '1 hour')",[runtimeID]);
 const scope={taskID:1,role:'worker',runtimeID};
 const configure=async()=>{await db.query('UPDATE command_gate_config SET config=$1,revision=revision+1',[JSON.stringify({...DEFAULT_GATE_CONFIG,review:{...DEFAULT_REVIEW_CONFIG,enabled:true}})]);};
 const input=()=>({toolName:'bash',toolCallId:randomUUID(),args:{command:'printf hello'}});
 const verdict=(decision:'allow'|'deny'|'ask'):Reviewer=>async()=>({fallback:false,model:'fixture',profileID:1,verdict:{decision,operation:'检查当前命令',consequence:'返回测试结果',basis:'审查策略'}});
 const latest=async()=>((await db.query('SELECT * FROM command_gate_events ORDER BY id DESC LIMIT 1')).rows[0]!);
 const pending=async()=>{for(let i=0;i<50;i++){const e=await latest();if(e?.status==='pending')return e;await new Promise(r=>setTimeout(r,20));}throw new Error('no pending');};
 await configure();
 await t.test('builtin edits save, reload and control real gate decisions; test route is removed',async()=>{
 const sql=BUILTIN_GATE_RULES.find(r=>r.id==='destructive-sql')!;
 const row=(await db.query('SELECT revision FROM command_gate_config')).rows[0]!;
 const edited={...DEFAULT_GATE_CONFIG,builtinOverrides:[{...sql,name:'可编辑内置 SQL',pattern:'API_EDIT_SENTINEL',reason:'已修改的拦截原因',priority:999}]};
 const saved=await app.inject({method:'PUT',url:'/api/command-gate',payload:{revision:row.revision,config:edited}});
 assert.equal(saved.statusCode,200,saved.body);
 assert.equal(saved.json().config.builtinOverrides[0].pattern,'API_EDIT_SENTINEL');
 assert.equal((await app.inject({method:'PUT',url:'/api/command-gate',payload:{revision:row.revision,config:edited}})).statusCode,409);
 const current=(await db.query('SELECT config,revision FROM command_gate_config')).rows[0]!;
 assert.equal((await checkCommandGate(db,scope,{...input(),args:{command:'API_EDIT_SENTINEL'}}))?.block,true);
 const event=await latest();assert.equal(event.rule_name,'可编辑内置 SQL');assert.equal(event.review.rule.pattern,'API_EDIT_SENTINEL');
 const restore=await app.inject({method:'PUT',url:'/api/command-gate',payload:{revision:current.revision,config:DEFAULT_GATE_CONFIG}});
 assert.equal(restore.statusCode,200,restore.body);
 assert.equal((await checkCommandGate(db,scope,{...input(),args:{command:'DROP DATABASE business'}}))?.block,true);
 assert.equal((await latest()).rule_name,sql.name);
 assert.equal((await app.inject({method:'POST',url:'/api/command-gate/test',payload:{}})).statusCode,404);
 await configure();
 });
 await t.test('rules skip model and execution, preserve exact input',async()=>{
 let reviews=0,executions=0;const cmd={...input(),args:{command:'mysql -e "DROP DATABASE production"'}};
 const r=await checkCommandGate(db,scope,cmd,async()=>{reviews++;throw new Error();});if(!r?.block)executions++;
 assert.equal(reviews,0);assert.equal(executions,0);const e=await latest();assert.equal(e.execution_status,'not_executed');assert.deepEqual(e.input,cmd.args);
 });
 await t.test('allow is distinct from actual execution success or failure',async()=>{
 const call=input();assert.equal(await checkCommandGate(db,scope,call,verdict('allow')),undefined);assert.equal((await latest()).execution_status,'awaiting_result');
 await completeGateCalls(db,scope,call.toolCallId,false);assert.equal((await latest()).execution_status,'succeeded');
 const second=input();await checkCommandGate(db,scope,second,verdict('allow'));await completeGateCalls(db,scope,second.toolCallId,true);assert.equal((await latest()).execution_status,'failed');
 });
 await t.test('model failure is denied',async()=>{assert.equal((await checkCommandGate(db,scope,input(),async()=>{throw new Error('failed');}))?.block,true);assert.equal((await latest()).review.fallback,true);});
 await t.test('human decision is one-time, pending calls do not execute',async()=>{
 let executed=false;const run=checkCommandGate(db,scope,input(),verdict('ask')).then(r=>{executed=!r?.block;return r;});const e=await pending();assert.equal(executed,false);
 const list=await app.inject('/api/command-gate/events?status=pending');assert.equal(list.statusCode,200,list.body);assert.equal(list.json().items[0].input,undefined);
 const detail=await app.inject(`/api/command-gate/events/${e.id}`);assert.equal(detail.json().input.command,'printf hello');
 const url=`/api/command-gate/events/${e.id}/decide`;assert.equal((await app.inject({method:'POST',url,payload:{allow:true}})).statusCode,200);
 assert.equal((await app.inject({method:'POST',url,payload:{allow:true}})).statusCode,409);await run;assert.equal(executed,true);
 });
 await t.test('cancellation and deadline do not execute',async()=>{
 const controller=new AbortController();const run=checkCommandGate(db,scope,{...input(),signal:controller.signal},verdict('ask'));await pending();controller.abort();assert.equal((await run)?.block,true);assert.equal((await latest()).status,'cancelled');
 const expired=checkCommandGate(db,scope,input(),verdict('ask'));const e=await pending();await db.query("UPDATE command_gate_events SET expires_at=now()-interval '1 second' WHERE id=$1",[e.id]);assert.equal(await decideGateApproval(db,e.id,true),false);assert.equal((await expired)?.block,true);
 });
 await t.test('policy revision invalidates an old approval',async()=>{const run=checkCommandGate(db,scope,input(),verdict('ask'));const e=await pending();await configure();await decideGateApproval(db,e.id,true);assert.equal((await run)?.block,true);});
 await t.test('missing execution receipt is unknown; closed runtimes reject pending decisions',async()=>{
 await checkCommandGate(db,scope,input(),verdict('allow'));await finishGateRuntime(db,runtimeID);assert.equal((await latest()).execution_status,'unknown');
 const run=checkCommandGate(db,scope,input(),verdict('ask'));const e=await pending();await db.query('UPDATE runtime_role_configs SET finished_at=now() WHERE id=$1',[runtimeID]);assert.equal(await decideGateApproval(db,e.id,true),false);assert.equal((await run)?.block,true);
 });
 await t.test('argument mutation while waiting cannot inherit an approval',async()=>{
 await db.query('UPDATE runtime_role_configs SET finished_at=NULL WHERE id=$1',[runtimeID]);
 const call=input();const run=checkCommandGate(db,scope,call,verdict('ask'));const e=await pending();call.args.command='different command';await decideGateApproval(db,e.id,true);assert.equal((await run)?.block,true);
 });
 await t.test('audit write failure blocks instead of executing',async()=>{
 await db.query('ALTER TABLE command_gate_events RENAME TO gate_events_backup');
 try{assert.equal((await checkCommandGate(db,scope,input(),verdict('allow')))?.block,true);}finally{await db.query('ALTER TABLE gate_events_backup RENAME TO command_gate_events');}
 });
 await t.test('task modes persist and override global switch without affecting other tasks',async()=>{
 assert.equal((await db.query('SELECT command_gate_mode FROM tasks WHERE id=1')).rows[0].command_gate_mode,null);
 await db.query("INSERT INTO tasks(id,name) VALUES(2,'new');INSERT INTO tasks(id,name,command_gate_mode) VALUES(3,'off','off'),(4,'ask','ask')");
 assert.equal((await db.query('SELECT command_gate_mode FROM tasks WHERE id=2')).rows[0].command_gate_mode,'block');
 const runtime=randomUUID();await db.query("INSERT INTO runtime_role_configs VALUES($1,NULL,now()+interval '1 hour')",[runtime]);
 await db.query('UPDATE command_gate_config SET config=$1,revision=revision+1',[JSON.stringify({...DEFAULT_GATE_CONFIG,enabled:false,review:{...DEFAULT_REVIEW_CONFIG,enabled:false}})]);
 const danger=()=>({...input(),args:{command:'mysql -e "DROP DATABASE production"'}});
 const blockScope={...scope,taskID:2,runtimeID:runtime},askScope={...blockScope,taskID:4},offScope={...blockScope,taskID:3};
 assert.equal((await checkCommandGate(db,blockScope,danger(),verdict('allow')))?.block,true);
 assert.equal((await latest()).task_mode,'block');
 let reviews=0;
 const reviewer:Reviewer=async()=>{reviews++;throw new Error('must not run');};
 const before=(await latest()).id;
 assert.equal(await checkCommandGate(db,offScope,danger(),reviewer),undefined);
 assert.equal(reviews,0);assert.equal((await latest()).id,before);
 // Explicit task-off wins every global combination, across roles and nested calls.
 let globalReads=0;
 const offDB=new Proxy(db,{get(target,key,receiver){
  if(key==='query')return (sql:string,values?:unknown[])=>{if(sql.includes('command_gate_config'))globalReads++;return target.query(sql,values);};
  return Reflect.get(target,key,receiver);
 }});
 for(const enabled of [false,true])for(const modelEnabled of [false,true]){
  await db.query('UPDATE command_gate_config SET config=$1,revision=revision+1',[JSON.stringify({...DEFAULT_GATE_CONFIG,enabled,review:{...DEFAULT_REVIEW_CONFIG,enabled:modelEnabled}})]);
  for(const role of ['planner','worker','mainagent']){
   assert.equal(await checkCommandGate(offDB,{...offScope,role},danger(),reviewer),undefined);
   await withGateScope({...offScope,role},()=>assertCommandGate(offDB,{taskID:1,role},{...danger(),toolName:'mcp__postgres__drop_table'}));
  }
 }
 assert.equal(globalReads,0);assert.equal(reviews,0);assert.equal((await latest()).id,before);
 // Off skips even a missing global config; it does not weaken other tasks.
 await db.query('ALTER TABLE command_gate_config RENAME TO saved_gate_config');
 try{assert.equal(await checkCommandGate(db,offScope,danger(),reviewer),undefined);assert.equal((await checkCommandGate(db,blockScope,danger(),reviewer))?.block,true);}finally{await db.query('ALTER TABLE saved_gate_config RENAME TO command_gate_config');}
 let executed=false;
 const run=checkCommandGate(db,askScope,danger(),reviewer).then(r=>{executed=!r?.block;return r;});
 const e=await pending();assert.equal(executed,false);assert.equal(reviews,0);assert.equal(e.task_mode,'ask');assert.equal(e.source,'rule');
 await decideGateApproval(db,e.id,true);assert.equal(await run,undefined);assert.equal(executed,true);
 const denied=checkCommandGate(db,askScope,danger(),reviewer);const d=await pending();await decideGateApproval(db,d.id,false);assert.equal((await denied)?.block,true);
 assert.equal(await checkCommandGate(db,askScope,input(),verdict('allow')),undefined);
 assert.equal((await checkCommandGate(db,blockScope,input(),verdict('ask')))?.block,true);
 const inferred=checkCommandGate(db,askScope,input(),verdict('deny'));const m=await pending();await decideGateApproval(db,m.id,false);assert.equal((await inferred)?.block,true);
 assert.equal((await checkCommandGate(db,askScope,{...input(),args:{command:'x'.repeat(600000)}},reviewer))?.block,true);
 assert.equal((await latest()).decision,'deny');
 await configure();
 });
 await t.test('missing configuration fails closed',async()=>{await db.query('DELETE FROM command_gate_config');assert.equal((await checkCommandGate(db,scope,input(),verdict('allow')))?.block,true);});
});
