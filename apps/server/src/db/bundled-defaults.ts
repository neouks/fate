import {readFile} from 'node:fs/promises';
import path from 'node:path';
import type {Database} from './index.js';
import {INITIAL_MCP} from './initial-defaults.js';
import bundle from './defaults/dictionaries.json' with {type:'json'};

/** Shared dictionary defaults and optional deployment-specific MCP executables. Never copy local database IDs, credentials or history.
 * The caller holds the normal schema migration lock; markers and data commit together. */
export async function applyBundledDefaults(db:Database,directory=process.env.FATE_BUNDLE_DIR) {
  if(bundle.version!==1)throw new Error('不支持的内置字典版本');
  const servers: {name:string;command:string;args:string[]}[]=directory
    ? JSON.parse(await readFile(path.join(directory,'mcp.json'),'utf8')) : [];
  await db.transaction(async tx=>{
    const claim=async(key:string)=>{
      const result=await tx.query("INSERT INTO settings(key,value) VALUES($1,'done') ON CONFLICT DO NOTHING RETURNING key",[key]);
      return result.rows.length>0;
    };
    if(directory){
      await tx.query("INSERT INTO settings(key,value) VALUES('platform_bundled_mcp_manifest_v1','[]') ON CONFLICT DO NOTHING");
      const saved=(await tx.query("SELECT value FROM settings WHERE key='platform_bundled_mcp_manifest_v1' FOR UPDATE")).rows[0]!.value;
      const managed: typeof servers=JSON.parse(String(saved));
      for(const server of servers){
        const previous=INITIAL_MCP.find(item=>item.name===server.name);
        if(!previous)continue;
        const installed=managed.find(item=>item.name===server.name);
        const last=installed??previous;
        // Upgrade only an untouched default or our last installed executable.
        // Never recreate a deleted server or change enabled state / grants.
        // An env override does not make a platform-managed executable portable.
        await tx.query(`UPDATE mcp_servers SET command=$1,args=$2::jsonb
          WHERE name=$3 AND transport='stdio'
          AND ((env='{}'::jsonb AND command=$4 AND args=$5::jsonb)
            OR ($8::boolean AND command=$6 AND args=$7::jsonb))`,
          [server.command,JSON.stringify(server.args),server.name,previous.command,JSON.stringify(previous.args),last.command,JSON.stringify(last.args),!!installed]);
      }
      await tx.query("UPDATE settings SET value=$1 WHERE key='platform_bundled_mcp_manifest_v1'",[JSON.stringify(servers)]);
    }
    // Honor the marker from already published Docker images, including user deletions.
    await tx.query(`INSERT INTO settings(key,value) SELECT 'platform_bundled_dictionaries_v1',value
      FROM settings WHERE key='docker_bundled_dictionaries_v1' ON CONFLICT DO NOTHING`);
    if(await claim('platform_bundled_dictionaries_v1')){
      // Existing dictionaries are user data. Seed an empty installation only;
      // subsequent restarts never resurrect deleted or overwrite edited entries.
      if((await tx.query('SELECT 1 FROM dictionaries LIMIT 1')).rows.length){
        await tx.query("UPDATE settings SET value='existing' WHERE key='platform_bundled_dictionaries_v1'");
        return;
      }
      for(const dictionary of bundle.dictionaries){
        let categoryId:unknown=null;
        if(dictionary.category){
          categoryId=(await tx.query(`INSERT INTO dictionary_categories(name,nkey) VALUES($1,lower(btrim($1)))
            ON CONFLICT(nkey) DO UPDATE SET nkey=EXCLUDED.nkey RETURNING id`,[dictionary.category])).rows[0]!.id;
        }
        const id=(await tx.query('INSERT INTO dictionaries(name,category_id) VALUES($1,$2) RETURNING id',[dictionary.name,categoryId])).rows[0]!.id;
        await tx.query(`INSERT INTO dictionary_entries(dictionary_id,value)
          SELECT $1,value FROM unnest($2::text[]) WITH ORDINALITY AS entry(value,position) ORDER BY position`,[id,dictionary.entries]);
      }
    }
  });
}
