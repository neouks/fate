import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { registerStaticPages } from "./static-pages.js";

test("serves exported nested pages through URL-style sendFile paths", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fate static pages "));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "function", "findings"), { recursive: true });
  await writeFile(path.join(root, "index.html"), "home");
  await writeFile(path.join(root, "function", "findings", "index.html"), "findings");
  const app = Fastify();
  t.after(() => app.close());
  registerStaticPages(app, root);
  await app.ready();

  for (const url of ["/function/findings", "/function/findings/", "/function/findings/?tab=all"]) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200, url);
    assert.equal(response.body, "findings", url);
  }
  assert.equal((await app.inject("/missing")).statusCode, 404);
});
