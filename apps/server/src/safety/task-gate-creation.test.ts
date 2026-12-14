import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {Database} from '../db/index.js';
import {postgresDSN} from '../config/index.js';
import {TaskStore} from '../db/tasks.js';
import {type TaskGateMode} from './task-gate-policy.js';

test('task creation commits selected audit mode and restores it through the task store',{skip:process.env.FATE_TEST_POSTGRES!=='1',timeout:30000},async t=>{
 const schema='task_gate_'+randomUUID().replaceAll('-',''),dsn=postgresDSN().dsn;
 const admin=new pg.Client({connectionString:dsn});await admin.connect();await admin.query(`CREATE SCHEMA ${schema}`);
 const pool=new pg.Pool({connectionString:dsn,options:`-c search_path=${schema}`}),db=new Database(pool);
 t.after(async()=>{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
 await db.query(`CREATE TABLE explorations(id BIGSERIAL PRIMARY KEY,description TEXT,goal TEXT);
 CREATE TABLE exploration_nodes(id BIGSERIAL PRIMARY KEY,exploration_id BIGINT,kind TEXT,payload JSONB,priority INTEGER,state TEXT,origin TEXT);
 CREATE TABLE tasks(id BIGSERIAL PRIMARY KEY,name TEXT,category_id BIGINT,description TEXT,goal TEXT,goal_operator TEXT DEFAULT 'AND',exploration_id BIGINT,status TEXT DEFAULT 'created',paused BOOLEAN DEFAULT false,queued BOOLEAN DEFAULT false,queued_at TIMESTAMPTZ,queue_mode TEXT,llm_profile_id BIGINT,active_llm_profile_id BIGINT,parent_ref TEXT,pinned_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT now(),completed_at TIMESTAMPTZ,timeout_seconds INTEGER,plan_heartbeat_seconds INTEGER,coverage_enabled BOOLEAN,first_run_at TIMESTAMPTZ,deadline_at TIMESTAMPTZ,execution_mode TEXT DEFAULT 'managed',deleted_at TIMESTAMPTZ,archived_at TIMESTAMPTZ);
 CREATE TABLE task_categories(id BIGINT,name TEXT);
 CREATE TABLE task_relations(task_id BIGINT,source_task_id BIGINT,created_at TIMESTAMPTZ);
 CREATE TABLE task_asset_links(task_id BIGINT,asset_id BIGINT);
 CREATE TABLE exploration_anchors(node_id BIGINT,asset_id BIGINT,UNIQUE(node_id,asset_id));`);
 await db.query(readFileSync(new URL('../db/sql/command-gate.sql',import.meta.url),'utf8'));
 for(const mode of [undefined,'block','off','ask'] as (TaskGateMode|undefined)[]){
  const created=await db.tasks().createTaskWithOptions('受控验收','只读验证',{commandGateMode:mode});
  assert.equal(created.command_gate_mode,mode??'block');
  const read=await new TaskStore(new Database(pool)).getTask(created.id);
  assert.equal(read?.command_gate_mode,mode??'block');
 }
 const before=Number((await db.query('SELECT count(*) n FROM tasks')).rows[0].n);
 await assert.rejects(db.tasks().createTaskWithOptions('无效策略','只读验证',{commandGateMode:'invalid' as TaskGateMode}),{statusCode:400});
 assert.equal(Number((await db.query('SELECT count(*) n FROM tasks')).rows[0].n),before);
});
