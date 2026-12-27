import assert from "node:assert/strict";
import test from "node:test";
import { reuseRows, sameJson } from "../src/lib/poll-data";

test("JSON comparison ignores key order but catches array, type and nested changes", () => {
  assert.ok(sameJson({ a: [null, true], b: 0 }, { b: 0, a: [null, true] }));
  assert.ok(!sameJson({ a: [1, 2] }, { a: [2, 1] }));
  assert.ok(!sameJson({ a: { b: "1" } }, { a: { b: 1 } }));
  assert.ok(!sameJson([], {}));
  assert.ok(!sameJson({ a: undefined }, { b: undefined }));
  assert.ok(!sameJson({ a: null }, {}));
});

test("unchanged polls keep row identities while edits, removals and reorders are visible", () => {
  const before = [{ id: 1, tags: ["a"] }, { id: 2, tags: [] }];
  const next = structuredClone(before);
  assert.equal(reuseRows(before, next), before);
  next[1].tags.push("b");
  const changed = reuseRows(before, next);
  assert.equal(changed[0], before[0]);
  assert.equal(changed[1], next[1]);
  assert.deepEqual(reuseRows(changed, before.slice(0, 1)), before.slice(0, 1));
  assert.deepEqual(reuseRows(before, [before[1], before[0]]), [before[1], before[0]]);
});
