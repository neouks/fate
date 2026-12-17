import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import Fastify from "fastify";
import pg from "pg";
import { postgresDSN } from "../../config/index.js";
import { Database } from "../../db/index.js";
import { registerCompatRoutes } from "./compat.js";
import { projectFindingAssets } from "./finding-assets.js";

const domain = "shop.team.example.test";
const base = { id: "1", source_id: "1", type: "service", domain, ip: null, port: null, url: null,
  root_domain: null, app_name: null, bundle_id: null, company_id: null, company_name: null };
type Asset = Parameters<typeof projectFindingAssets>[0][number];
function labels(rows: Partial<Asset>[], refs: string[] = []) {
  return projectFindingAssets(rows.map(row => ({ ...base, ...row })), refs).map(row => row.label);
}

test("one host per port, independent of paths, protocol defaults or parent bindings", () => {
  assert.deepEqual(labels([
    { type: "root_domain", domain: "example.test" }, { type: "subdomain" },
    { url: "https://SHOP.team.example.test./a?private=1" },
    { type: "endpoint", url: "https://user:secret@shop.team.example.test:443/b" },
    { url: "http://shop.team.example.test" }, { port: 8443 }, { port: 8443 },
  ]), [domain + ":443", domain + ":80", domain + ":8443"]);
  assert.deepEqual(labels([{domain:domain+":80"}]),[domain+":80"]);
  assert.deepEqual(labels([{domain:null,ip:"2001:db8::1",port:8080}]), ["[2001:db8::1]:8080"]);
  assert.deepEqual(labels([{type:"app",app_name:"Example"},{type:"subdomain"}]), ["Example",domain]);
});

test("match only bound hosts and use only relevant ports", () => {
  assert.deepEqual(labels([{type:"subdomain"},{domain:"assets.example.test",port:80},{port:9000}],
    ["https://" + domain, "GET https://" + domain + ":8443/path", "https://another.example.test"]),
    [domain + ":443",domain + ":8443"]);
  assert.deepEqual(labels([{type:"ip",domain:null,ip:"192.0.2.1"},{ip:"192.0.2.1",port:8080}]),[domain + ":8080"]);
  assert.deepEqual(labels([],["https://another.example.test"]),[]);
});

test("list, detail, legacy records and tree agree on scoped host and port", {
  skip: process.env.FATE_TEST_POSTGRES !== "1", timeout: 30000,
}, async t => {
  const pool=new pg.Pool({connectionString:postgresDSN().dsn}), client=await pool.connect();
  t.after(async()=>{try{await client.query("ROLLBACK");}finally{client.release();await pool.end();}});
  const schema="labels_"+randomUUID().replaceAll("-","");
  const db=new Database(pool,client);
  await db.query("BEGIN; CREATE SCHEMA "+schema+"; SET LOCAL search_path="+schema);
  for (const file of ["schema","finding-reproduction"])
    await db.query(readFileSync(new URL("../../db/sql/"+file+".sql",import.meta.url),"utf8"));
  await db.query(`
    INSERT INTO explorations(id,goal) VALUES(1,'fixture'),(2,'fixture');
    INSERT INTO tasks(id,exploration_id,description,goal) VALUES (1,1,'a','a'),(2,2,'b','b');
    INSERT INTO assets(id,type,domain,root_domain,port,url) VALUES
      (1,'subdomain','shop.team.example.test','example.test',NULL,NULL),
      (2,'service','shop.team.example.test','example.test',443,'https://shop.team.example.test'),
      (3,'endpoint','shop.team.example.test','example.test',443,'https://shop.team.example.test/a'),
      (4,'service','shop.team.example.test','example.test',8443,'https://shop.team.example.test:8443'),
      (5,'subdomain','cdn.example.test','example.test',NULL,NULL);
    INSERT INTO asset_id_aliases(old_id,asset_id,original) VALUES(42,2,'{}');
    INSERT INTO findings(id,task_id,asset_ids) VALUES(1,1,'[1,42,3,4,5]'),(2,1,'[4]'),(3,1,'[42]'),(4,1,'[99]');
    INSERT INTO exploration_nodes(id,exploration_id,kind,state) VALUES(71,1,'finding','confirmed');
    INSERT INTO exploration_anchors(node_id,asset_id) VALUES(71,3);
    INSERT INTO traffic_evidence_snapshots(id,source_traffic_id,captured_at,url,method,status,req_head,resp_head,req_hash,resp_hash,req_len,resp_len,task_id)
      SELECT id::text,id::text,1,url,'GET',200,'','','','',0,0,task_id FROM
        (VALUES(1,'https://shop.team.example.test/a',1),(2,'https://shop.team.example.test:8443',1),
          (3,'https://cdn.example.test',2)) AS s(id,url,task_id);
    INSERT INTO finding_traffic_bindings(finding_id,snapshot_id,role,position) VALUES(1,'1','proof',1),(1,'2','baseline',2),(1,'3','proof',3);
  `);
  const app=Fastify();app.decorate("db",db);registerCompatRoutes(app);t.after(()=>app.close());
  async function get(suffix:string) {
    const response=await app.inject("/api/exploration/findings"+suffix);
    assert.equal(response.statusCode,200,response.body.slice(0,220));
    return response.json();
  }
  const detail=await get("/1?id_kind=record");
  assert.deepEqual(detail.assets,[{id:"2",type:"service",label:domain+":443"}]);
  assert.equal((await get("?context_task=1&legacy_node=71")).assets[0].label,domain+":443");
  const tree=await get("/asset-tree");
  const matched=tree.nodes.filter((n: {label:string})=>n.label===domain+":443");
  assert.equal(matched.length,1);
  assert.equal(matched[0].total,3);
  const page=await get("?summary_only=1&limit=1&asset_scope="+encodeURIComponent(matched[0].key));
  assert.equal(page.total,3);assert.equal(page.items.length,1);
  assert.equal(page.items[0].assets[0].label,domain+":443");
  assert.equal((await get("?asset_scope=__none__")).total,1);
  assert.equal((await get("?asset_scope=r%3Aexample.test")).total,4);
  assert.equal((await get("?asset_scope=unknown")).total,0);
  const csv = await app.inject("/api/exploration/findings/export?scope=filtered&format=csv&asset_scope=" +
    encodeURIComponent("h:"+domain+":8443"));
  assert.equal(csv.statusCode, 200);
  assert.equal(csv.body.trim().split("\n").length, 2);
  assert.match(csv.body, /\n2,/);
});
