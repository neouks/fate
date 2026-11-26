/** Synthetic regression only: no models, live task changes or target requests. */
import pg from 'pg';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {postgresDSN} from '../src/config/index.js';

if(!process.argv.includes('--run'))throw new Error('Pass --run to create and remove an isolated test database');
const url=new URL(postgresDSN().dsn),name='test_task_integrity_'+Date.now();url.pathname='/postgres';
const admin=new pg.Pool({connectionString:url.href});let created=false;
try{
 await admin.query(`CREATE DATABASE "${name}"`);created=true;url.pathname='/'+name;
 const result=await promisify(execFile)(process.execPath,['--import','tsx','--test','--test-concurrency=1',
  'src/db/goal-integrity.test.ts','src/db/planner-todo-view.test.ts','src/http/planner-todos.test.ts','src/engine/goal-settlement.test.ts'],{
  env:{...process.env,TEST_GOAL_INTEGRITY_DSN:url.href,TEST_PLANNER_TODO_DSN:url.href},maxBuffer:4*1024*1024,
 });
 console.log(result.stdout);
}catch(error){const failure=error as {stdout?:string;stderr?:string};console.error(failure.stdout??'',failure.stderr??'');process.exitCode=1;}
finally{if(created)await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);await admin.end();}
