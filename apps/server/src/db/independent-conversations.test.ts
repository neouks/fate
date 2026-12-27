import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { postgresDSN } from '../config/index.js';
import { listConversations } from './independent-conversations.js';
import { Database } from './index.js';
import { messageSearchScope, searchMessages } from './message-search.js';

test('standalone searches cannot combine workspace and task or conversation filters', () => {
  assert.deepEqual(messageSearchScope({scope:'independent'}), {scope:'independent'});
  assert.deepEqual(messageSearchScope({conversation:'5'}), {conversation:5});
  assert.deepEqual(messageSearchScope({task:'2',session:'plan'}), {task:2,session:'plan'});
  assert.deepEqual(messageSearchScope({}), {});
  for(const extra of [{scope:'other'}, {task:'2'}, {conversation:'5'}, {session:'plan'}]) {
    assert.throws(()=>messageSearchScope({scope:'independent',...extra}));
  }
});

test('standalone history and search exclude task and retired sessions before pagination',
  {skip:process.env.FATE_TEST_POSTGRES!=='1'}, async () => {
  const pool=new pg.Pool({connectionString:postgresDSN().dsn,max:1,connectionTimeoutMillis:1500});
  const client=await pool.connect();
  const db=new Database(pool,client);
  try {
    await client.query(`BEGIN;
      SET LOCAL search_path=pg_temp;
      CREATE TEMP TABLE conversations(id int, agent_key text, title text, task_id int, updated_at timestamptz default now(), pinned_at timestamptz, pi_options jsonb);
      CREATE TEMP TABLE conversation_runs(conversation_id int,status text);
      CREATE TEMP TABLE agents(id int, key text, name text, enabled boolean);
      CREATE TEMP TABLE finding_retests(conversation_id int, status text);
      CREATE TEMP TABLE conversation_activities(id int,conversation_id int,kind text,worker text,summary text,detail text,metadata jsonb,created_at timestamptz default now());
      INSERT INTO conversations(id,agent_key,title,task_id) VALUES
        (1,'pi','first',NULL),(2,'assistant','second',NULL),(3,'worker','task role',NULL),
        (4,'retester','retired',NULL),(5,'pi','legacy retest',NULL);
      INSERT INTO finding_retests VALUES(5,'completed');
      INSERT INTO conversations(id,agent_key,title,task_id) SELECT n,'pi','task-bound',12 FROM generate_series(6,550) n;
      INSERT INTO conversation_activities(id,conversation_id,kind,worker,summary,detail)
        SELECT id,id,'user','user','fixture','fixture' FROM conversations;`);
    const history=await listConversations(db,'independent');
    assert.deepEqual(history.map(row=>row.id),[2,1]);
    assert.equal((await listConversations(db)).length,500);
    const query={q:'fixture',scope:'independent',limit:'1'};
    const result=await searchMessages(db,query);
    assert.deepEqual(result.items.map(item=>item.conversation_id),[2]);
    assert.ok(result.next_cursor);
    const last=await searchMessages(db,{...query,cursor:result.next_cursor});
    assert.deepEqual(last.items.map(item=>item.conversation_id),[1]);
    assert.equal(last.next_cursor,'');
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
