import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { openDatabase } from "../../db/index.js";
import { registerCompatRoutes } from "./compat.js";

const testDSN = process.env.FATE_LINEAGE_TEST_DSN;

test("finding lineage returns the complete recorded ancestry within its task scope", {
  skip: !testDSN,
  timeout: 30_000,
}, async (t) => {
  process.env.FATE_PG_DSN = testDSN;
  const db = await openDatabase();
  t.after(() => db.close());
  const app = Fastify();
  t.after(() => app.close());
  app.decorate("db", db);
  registerCompatRoutes(app);

  const createTask = async () => {
    const exp = (await db.query("INSERT INTO explorations(goal) VALUES ('Fixture') RETURNING id")).rows[0]!.id;
    const task = (await db.query(
      "INSERT INTO tasks(description,goal,exploration_id) VALUES ('Fixture','Fixture',$1) RETURNING id",
      [exp],
    )).rows[0]!.id;
    return { exp, task };
  };
  const owner = await createTask();
  const inheriting = await createTask();
  const unrelated = await createTask();
  await db.query("INSERT INTO task_relations(task_id,source_task_id) VALUES ($1,$2)", [inheriting.task, owner.task]);
  const createNode = async (kind: string, state: string) =>
    String((await db.query("INSERT INTO exploration_nodes(exploration_id,kind,state) VALUES ($1,$2,$3) RETURNING id",
      [owner.exp, kind, state])).rows[0]!.id);
  const start = await createNode("fact", "origin");
  const goal = await createNode("goal", "open");
  const intent = await createNode("intent", "done");
  const branch = await createNode("fact", "confirmed");
  const target = await createNode("finding", "confirmed");
  const disconnected = await createNode("finding", "confirmed");
  const expectedEdges = [
    { src: start, dst: goal, rel: "spawns" },
    { src: goal, dst: intent, rel: "derived_from" },
    { src: intent, dst: target, rel: "yields" },
    { src: branch, dst: intent, rel: "derived_from" },
    { src: intent, dst: branch, rel: "yields" },
  ];
  for (const { src, dst, rel } of [...expectedEdges, { src: target, dst: goal, rel: "proves" }]) {
    await db.query("INSERT INTO exploration_edges(exploration_id,src_id,dst_id,rel) VALUES ($1,$2,$3,$4)",
      [owner.exp, src, dst, rel]);
  }

  const createFinding = async (node: string | null) =>
    String((await db.query("INSERT INTO findings(task_id,node_id) VALUES ($1,$2) RETURNING id",
      [owner.task, node])).rows[0]!.id);
  const finding = await createFinding(target);
  const isolatedFinding = await createFinding(disconnected);
  const standaloneFinding = await createFinding(null);
  const path = (id: string) => `/api/exploration/findings/${id}/lineage`;
  const lineage = `${path(finding)}?id_kind=record`;

  const response = await app.inject(`${lineage}&context_task=${inheriting.task}`);
  assert.equal(response.statusCode, 200, response.body);
  const graph = response.json();
  assert.deepEqual(graph.nodes.map((node: { id: string }) => node.id), [start, goal, intent, branch, target]);
  assert.deepEqual(graph.edges, expectedEdges);
  assert.deepEqual((await app.inject(path(target))).json(), graph);
  assert.equal((await app.inject(`${lineage}&context_task=${unrelated.task}`)).statusCode, 403);

  const isolated = (await app.inject(`${path(isolatedFinding)}?id_kind=record`)).json();
  assert.deepEqual(isolated.nodes.map((node: { id: string }) => node.id), [disconnected]);
  assert.deepEqual(isolated.edges, []);
  assert.deepEqual((await app.inject(`${path(standaloneFinding)}?id_kind=record`)).json(), { nodes: [], edges: [] });
  assert.equal((await app.inject(`${path("0")}?id_kind=record`)).statusCode, 400);
});
