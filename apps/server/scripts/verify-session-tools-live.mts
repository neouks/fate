// Read-only live verification: no model requests and no configuration writes.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import pg from 'pg';
import {postgresDSN} from '../src/config/index.js';
import {signJWT} from '../src/http/auth.js';
const pool=new pg.Pool({connectionString:postgresDSN().dsn});
const token=signJWT((await readFile('jwt.key','utf8')).trim());
const origin=process.env.FATE_TEST_ORIGIN??'http://127.0.0.1:8787';
const task=Number(process.env.FATE_TEST_TASK??4902);
const evidence:unknown[]=[];
try{
 for(const [session,role,scope] of [['main:0','mainagent',"effective->'usage_scope'->>'mainSegment'='0'"],['main:1','mainagent',"effective->'usage_scope'->>'mainSegment'='1'"],['plan','planner','true'],['intent:39304','worker',"effective->'usage_scope'->>'intentID'='39304'"]]){
  const response=await fetch(`${origin}/api/tasks/${task}/session-controls/tools?session=${session}`,{headers:{'X-Series-Token':token}});
  assert.equal(response.status,200);const value=await response.json() as any;
  const row=(await pool.query(`SELECT id,effective FROM runtime_role_configs WHERE task_id=$1 AND conversation_id IS NULL AND role=$2 AND ${scope} AND COALESCE(effective->>'run_kind','agent')<>'compaction' ORDER BY (finished_at IS NULL AND expires_at>now()) DESC,started_at DESC,id DESC LIMIT 1`,[task,role])).rows[0];
  assert.equal(value.runtime_id,row?.id??null);assert.equal(value.role,role);
  assert.deepEqual(value.active,[...new Set(row?.effective.active_tools??[])].sort());
  evidence.push({session,...value});console.log('PASS',session,value.status,value.active.length);
 }
 for(const session of ['invalid','intent:999999999']){
  const response=await fetch(`${origin}/api/tasks/${task}/session-controls/tools?session=${session}`,{headers:{'X-Series-Token':token}});
  assert.ok([400,404].includes(response.status));
 }
}finally{
 await pool.end();
 await writeFile('../../docs/reviews/evidence/session-tools-20261121/live-api.json',JSON.stringify(evidence,null,2));
}
