/**
 * Plan 256 Task 6 (KP-S1): a tool-schema `pattern` cannot block the event loop. Probe
 * `kernel-plumbing/p2.ts`: `pattern: "^(a+)+$"` against 28 `a`s and a `!` blocked validation for
 * 4.4 s. In tolerant mode (tool `parameters`, MCP schemas) a pattern whose shape can backtrack is
 * dropped and noted; strict config schemas still apply it.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, type JsonObject, type ToolDefinition } from "../index.js";
import { compileToolSchema, isLinearPattern, validateJsonSchema } from "../packages/schema.js";

function stringTool(pattern: string): JsonObject {
  return { type: "object", properties: { value: { type: "string", pattern } }, required: ["value"] } as JsonObject;
}

describe("tool-schema pattern safety", () => {
  it("nested_quantifier_pattern_is_ignored_in_tool_schema", async () => {
    const schema = stringTool("^(a+)+$");
    const compiled = compileToolSchema(schema);
    const started = performance.now();
    const errors = compiled.validate({ value: `${"a".repeat(28)}!` });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 10, `validation took ${elapsed.toFixed(1)} ms`);
    assert.deepEqual(errors, []);
    assert.equal(compiled.skipped.length, 1);
    assert.match(compiled.skipped[0] ?? "", /pattern ignored: may backtrack/);
    assert.match(compiled.skipped[0] ?? "", /\/properties\/value/);
    assert.match(compiled.skipped[0] ?? "", /\^\(a\+\)\+\$/);
    // Only the pattern is dropped: the rest of the subschema still checks.
    assert.equal(compiled.validate({ value: 1 }).length, 1);
    assert.equal(compiled.validate({}).length, 1);

    const tool: ToolDefinition = {
      name: "redos_probe",
      parameters: schema,
      execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "redos_probe", value: "ok" }),
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "demo" },
      tools: { add: [tool] },
      slots: { store: createMemorySessionStore() },
    });
    const note = agent.inspect().statusNotes.find((entry) => entry.message.includes("redos_probe"));
    assert.match(note?.message ?? "", /pattern ignored: may backtrack/);
  });

  it("first_party_tool_patterns_still_apply", () => {
    // Task 1 (e): web controls, work artifact hash, wiki and rehearsal ids.
    const table: readonly (readonly [string, string, string])[] = [
      ["^[A-Za-z]{2}$", "us", "usa"],
      ["^[0-9a-f]{64}$", "a".repeat(64), "a".repeat(63)],
      ["^[0-9a-f]{12}$", "0123456789ab", "0123456789abc"],
      ["^[a-z0-9.-]{1,64}$", "note.v1-a", "Not Valid"],
      ["^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?$", "-12.5", "01"],
    ];
    for (const [pattern, good, bad] of table) {
      assert.equal(isLinearPattern(pattern), true, pattern);
      const compiled = compileToolSchema(stringTool(pattern));
      assert.deepEqual(compiled.skipped, [], pattern);
      assert.equal(compiled.validate({ value: good }).length, 0, `${pattern} accepts ${good}`);
      assert.equal(compiled.validate({ value: bad })[0]?.rule, "pattern", `${pattern} rejects ${bad}`);
    }
  });

  const rejected: readonly (readonly [string, string])[] = [
    ["nested plus", "^(a+)+$"],
    ["nested star in non-capturing group", "^(?:a*)*b$"],
    ["open brace quantifier", "^(a{1,})+$"],
    ["group under open brace", "^(a+){2,}$"],
    ["nested through an inner group", "^((?:ab)+c)*$"],
    ["alternation under star", "^(a|aa)*$"],
    ["alternation under plus", "^(?:x|y)+$"],
    ["backreference", "^(a)\\1$"],
    ["named backreference", "^(?<q>a)\\k<q>$"],
    ["quantified lookbehind", "(?<=a+)b"],
    ["negative lookbehind with brace", "(?<!a{2})b"],
  ];
  for (const [label, pattern] of rejected) {
    it(`rejects ${label}: ${pattern}`, () => {
      assert.equal(isLinearPattern(pattern), false);
      assert.match(compileToolSchema(stringTool(pattern)).skipped.join(";"), /pattern ignored: may backtrack/);
    });
  }

  it("backreference_pattern_is_ignored", () => {
    const compiled = compileToolSchema(stringTool("^(a)\\1$"));
    assert.deepEqual(compiled.validate({ value: "xyz" }), []);
  });

  it("alternation_under_star_is_ignored", () => {
    const compiled = compileToolSchema(stringTool("^(a|aa)*$"));
    const started = performance.now();
    assert.deepEqual(compiled.validate({ value: `${"a".repeat(40)}!` }), []);
    assert.ok(performance.now() - started < 10);
  });

  const accepted = [
    "^[a-z]+$",
    "^(abc)?$",
    "^(?:a+){2,5}$", // bounded outer quantifier
    "^\\(a+\\)+$", // escaped parentheses are literals
    "^[(a+)+]$", // a character class is one atom
    "^(?:a|b)$",
    "^a|b$",
    "^(?=a+)a$", // lookahead may quantify
    "^(?<=x)y$",
    "^\\d{3}-\\d{4}$",
    "^(a)?\\0$",
  ];
  for (const pattern of accepted) {
    it(`accepts ${pattern}`, () => {
      assert.equal(isLinearPattern(pattern), true);
    });
  }

  it("config_schema_pattern_unchanged", () => {
    // Strict mode still applies a pattern the tolerant scan would drop.
    const schema = { type: "string", pattern: "^(a|b)+$" } as const;
    assert.equal(validateJsonSchema(schema, "abab").errors.length, 0);
    assert.equal(validateJsonSchema(schema, "abc").errors[0]?.rule, "pattern");
  });
});
