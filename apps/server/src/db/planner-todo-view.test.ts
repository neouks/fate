import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openDatabase} from './index.js';
import {projectPlannerTodos,readPlannerTodoView} from './planner-todo-view.js';
import {runContext,type TodoItem} from '../tools/context.js';
import {todoWriteTool} from '../tools/intents.js';

test('execution badges preserve plans and never turn stopped work into completed work',()=>{
 const todos:TodoItem[]=[
  {content:'#101 local report',status:'in_progress'},
  {content:'explicit link',intent_id:102,status:'in_progress'},
  {content:'#103 blocked fixture',status:'in_progress'},
  {content:'future plan',status:'pending'},
  {content:'recorded result',status:'completed'},
  {content:'compare with #101',status:'in_progress'},
 ];
 const original=structuredClone(todos);
 const result=projectPlannerTodos(todos,{'101':'done','102':'stopped','103':'blocked'},'done');
 assert.deepEqual(result.map(t=>t.display_status),['finished','stopped','blocked','not_continued',undefined,'not_continued']);
 assert.deepEqual(result.map(t=>t.status),todos.map(t=>t.status));
 assert.deepEqual(todos,original);
 assert.equal(projectPlannerTodos([{content:'#1010 different id',status:'pending'}],{'101':'done'},'running')[0]?.display_status,undefined);
 assert.equal(projectPlannerTodos([{content:'#101 legacy',intent_id:404,status:'pending'}],{'101':'done'},'running')[0]?.linked_intent,undefined,'explicit links never fall back to a different prose id');
 assert.equal(projectPlannerTodos(todos,{},'paused')[0]?.display_status,undefined,'paused tasks retain their plans');
 assert.equal(projectPlannerTodos(todos,{'101':'running'},'timeout')[0]?.display_status,'not_continued','stale running nodes do not outlive a terminal task in the UI');
});

const dsn=process.env.TEST_PLANNER_TODO_DSN;
test('Todo snapshots follow committed execution state and reject foreign intent links',{skip:!dsn&&'isolated PostgreSQL required'},async t=>{
 assert.match(new URL(dsn!).pathname,/^\/test_[a-z0-9_]+$/);process.env.SERIES_PG_DSN=dsn;
 const db=await openDatabase();t.after(()=>db.close());
 const exp=await db.createExploration('Todo fixture','review synthetic text');
 const other=await db.createExploration('Other fixture','unrelated');
 await db.query("INSERT INTO tasks(description,goal,exploration_id) VALUES('fixture','review synthetic text',$1)",[exp]);
 const task=Number((await db.query('SELECT id FROM tasks WHERE exploration_id=$1',[exp])).rows[0]!.id);
 const graph=db.exploration(exp);
 const intent=await graph.addNode('intent',{summary:'local document check'},0,'running','fixture',[]);
 const foreign=await db.exploration(other).addNode('intent',{summary:'other task'},0,'done','fixture',[]);
 const ctx=runContext(db,task,exp,'planner');
 const write=async(todos:TodoItem[])=>todoWriteTool(ctx).execute('todo-fixture',{todos});
 assert.equal((await write([{content:'linked check',intent_id:intent,status:'in_progress'}])).isError,undefined);
 assert.equal((await readPlannerTodoView(db,exp))[0]?.display_status,'in_progress');
 await graph.setNodeState(intent,'stopped');
 const stopped=(await readPlannerTodoView(db,exp))[0]!;
 assert.equal(stopped.display_status,'stopped');assert.equal(stopped.status,'in_progress');
 assert.deepEqual(stopped.linked_intent,{id:intent,state:'stopped'});
 assert.equal((await write([{content:'foreign',intent_id:foreign,status:'pending'}])).isError,true);
 assert.equal((await readPlannerTodoView(db,exp))[0]?.content,'linked check','failed linkage preserves the last committed list');
 const legacy:TodoItem[]=[{content:`#${intent} legacy check`,status:'in_progress'},{content:`#${foreign} foreign reference`,status:'pending'},{content:`compare #${intent}`,status:'pending'}];
 await db.query('UPDATE explorations SET planner_todos=$2::jsonb WHERE id=$1',[exp,JSON.stringify(legacy)]);
 const projected=await readPlannerTodoView(db,exp);
 assert.equal(projected[0]?.display_status,'stopped');
 assert.equal(projected[1]?.linked_intent,undefined,'foreign nodes never enter the UI projection');
 assert.equal(projected[2]?.linked_intent,undefined,'incidental references are not ownership');
 assert.deepEqual((await db.query('SELECT planner_todos FROM explorations WHERE id=$1',[exp])).rows[0]!.planner_todos,legacy);
 await db.query("UPDATE tasks SET status='timeout' WHERE id=$1",[task]);
 assert.equal((await readPlannerTodoView(db,exp))[2]?.display_status,'not_continued');
});
