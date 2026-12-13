import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import pg from 'pg';
import {postgresDSN} from '../config/index.js';
import {Database} from './index.js';
import {INITIAL_MCP} from './initial-defaults.js';
import {applyBundledDefaults} from './bundled-defaults.js';

test('bundled defaults preserve user data (isolated PostgreSQL schema)',{skip:process.env.FATE_TEST_DB!=='1'},async t=>{
 const schema='bundle_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:postgresDSN().dsn});await admin.connect();
 await admin.query(`CREATE SCHEMA ${schema}`);
 const db=new Database(new pg.Pool({connectionString:postgresDSN().dsn,options:`-c search_path=${schema}`}));
 t.after(async()=>{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
 await db.query(`CREATE TABLE settings(key text PRIMARY KEY,value text);
 CREATE TABLE mcp_servers(name text PRIMARY KEY,transport text,command text,args jsonb,env jsonb,enabled boolean)`);
 await db.query(await readFile(new URL('./sql/dictionaries.sql',import.meta.url),'utf8'));
 const directory=fileURLToPath(new URL('../../../../packaging/docker/bundle/',import.meta.url));
 const apply=()=>applyBundledDefaults(db,directory);
 for(const server of INITIAL_MCP)await db.query(`INSERT INTO mcp_servers VALUES($1,'stdio',$2,$3,'{}',false)`,[server.name,server.command,JSON.stringify(server.args)]);
 // User customization on one MCP must survive, untouched disabled default on the other remains disabled.
 await db.query("UPDATE mcp_servers SET args='[\"custom-option\"]' WHERE name='chrome-devtools'");
 await t.test('interruption rolls back dictionaries, migration and markers together',async()=>{
  await db.query(`CREATE FUNCTION reject_entry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture interruption'; END $$;
   CREATE TRIGGER reject_entry BEFORE INSERT ON dictionary_entries FOR EACH ROW EXECUTE FUNCTION reject_entry()`);
  await assert.rejects(apply(),/fixture interruption/);
  assert.equal((await db.query('SELECT * FROM settings')).rows.length,0);
  assert.equal((await db.query('SELECT * FROM dictionaries')).rows.length,0);
  assert.equal((await db.query("SELECT command FROM mcp_servers WHERE name='playwright'")).rows[0]!.command,'npx');
  await db.query('DROP TRIGGER reject_entry ON dictionary_entries');
 });
 await t.test('concurrent initialization imports exact snapshot once and preserves MCP choices',async()=>{
  await Promise.all([apply(),apply()]);
  assert.equal((await db.query('SELECT count(*) FROM dictionaries')).rows[0]!.count,'9');
  assert.equal((await db.query('SELECT count(*) FROM dictionary_entries')).rows[0]!.count,'8956');
  assert.equal((await db.query('SELECT count(*) FROM dictionary_categories')).rows[0]!.count,'2');
  const mcp=(await db.query('SELECT * FROM mcp_servers ORDER BY name')).rows;
  assert.deepEqual(mcp[0]!.args,['custom-option']);
  assert.match(String(mcp[1]!.command),/^\/opt\/fate-browser\//);
  assert.ok(mcp.every(s=>s.enabled===false));
 });
 await t.test('moving managed MCP paths from Linux to Windows preserves user env and custom commands',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'fate-mcp-upgrade-'));
  try {
   const servers=JSON.parse(await readFile(path.join(directory,'mcp.json'),'utf8'));
   await db.query("UPDATE mcp_servers SET env='{\"EXAMPLE_OPTION\":\"user-value\"}' WHERE name='playwright'");
   servers.forEach((server:{command:string;args:string[]})=>{server.command='C:\\Program Files\\nodejs\\node.exe';server.args=['C:\\用户目录\\browser tools\\server.js'];});
   await writeFile(path.join(dir,'mcp.json'),JSON.stringify(servers));
   await applyBundledDefaults(db,dir);
   assert.equal((await db.query("SELECT command FROM mcp_servers WHERE name='playwright'")).rows[0]!.command,'C:\\Program Files\\nodejs\\node.exe');
   assert.deepEqual((await db.query("SELECT env FROM mcp_servers WHERE name='playwright'")).rows[0]!.env,{EXAMPLE_OPTION:'user-value'});
   assert.deepEqual((await db.query("SELECT args FROM mcp_servers WHERE name='chrome-devtools'")).rows[0]!.args,['custom-option']);
  }finally{await rm(dir,{recursive:true,force:true});}
 });
 await t.test('restart preserves entry edits, deleted dictionaries and deleted MCP',async()=>{
  await db.query("UPDATE dictionary_entries SET value='user edited' WHERE id=(SELECT min(id) FROM dictionary_entries)");
  await db.query('DELETE FROM dictionaries WHERE id=(SELECT max(id) FROM dictionaries)');
  await db.query("DELETE FROM mcp_servers WHERE name='playwright'");
  await apply();
  assert.equal((await db.query('SELECT count(*) FROM dictionaries')).rows[0]!.count,'8');
  assert.equal((await db.query("SELECT count(*) FROM dictionary_entries WHERE value='user edited'")).rows[0]!.count,'1');
  assert.equal((await db.query('SELECT count(*) FROM mcp_servers')).rows[0]!.count,'1');
 });
 await t.test('upgrade skips populated dictionary stores and never resurrects after deletion',async()=>{
  await db.query("DELETE FROM settings WHERE key='platform_bundled_dictionaries_v1'");await apply();
  assert.equal((await db.query("SELECT value FROM settings WHERE key='platform_bundled_dictionaries_v1'")).rows[0]!.value,'existing');
  await db.query('DELETE FROM dictionaries');await apply();
  assert.equal((await db.query('SELECT * FROM dictionaries')).rows.length,0);
 });
 await t.test('native startup without Docker environment seeds dictionaries and does not rewrite MCP',async()=>{
  await db.query("DELETE FROM settings WHERE key='platform_bundled_dictionaries_v1'");
  const before=(await db.query('SELECT * FROM mcp_servers')).rows;
  await applyBundledDefaults(db,'');
  assert.equal((await db.query('SELECT count(*) FROM dictionary_entries')).rows[0]!.count,'8956');
  assert.deepEqual((await db.query('SELECT * FROM mcp_servers')).rows,before);
 });
 await t.test('published Docker seed marker prevents deleted dictionaries returning after upgrade',async()=>{
  await db.query('DELETE FROM dictionaries');
  await db.query("DELETE FROM settings WHERE key='platform_bundled_dictionaries_v1'");
  await db.query("INSERT INTO settings VALUES('docker_bundled_dictionaries_v1','done')");
  await applyBundledDefaults(db,'');
  assert.equal((await db.query('SELECT * FROM dictionaries')).rows.length,0);
 });

});
