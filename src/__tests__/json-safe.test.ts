// Plan 256 Task 18: the kernel's one JSON clone/merge/freeze module, with the strictest key rule.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { JsonObject } from "../contracts.js";
import { cloneJson, deepFreeze, isSafeKey, mergeJson } from "../json-safe.js";

describe("json-safe", () => {
  it("json_safe_rejects_proto_keys", () => {
    for (const key of ["__proto__", "prototype", "constructor"]) {
      assert.equal(isSafeKey(key), false);
      const hostile = JSON.parse(`{"a":{"${key}":{"polluted":true}}}`) as JsonObject;
      assert.throws(() => cloneJson(hostile), /forbidden JSON key/);
      assert.throws(() => mergeJson({}, hostile), /forbidden JSON key/);
      assert.throws(() => mergeJson(hostile, {}), /forbidden JSON key/);
    }
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("clones deeply and merges objects while arrays replace", () => {
    const base = { a: { b: 1, list: [1, 2] }, keep: "x" } as JsonObject;
    const merged = mergeJson(base, { a: { c: 2, list: [3] } });
    assert.deepEqual(merged, { a: { b: 1, c: 2, list: [3] }, keep: "x" });
    assert.notEqual(merged.a, base.a);
    const copy = cloneJson(base);
    assert.deepEqual(copy, base);
    assert.notEqual((copy.a as JsonObject).list, (base.a as JsonObject).list);
  });

  it("deepFreeze freezes nested values and tolerates cycles", () => {
    const value: Record<string, unknown> = { nested: { list: [1] } };
    value.self = value;
    deepFreeze(value);
    assert.ok(Object.isFrozen(value));
    assert.ok(Object.isFrozen((value.nested as { list: unknown[] }).list));
  });
});
