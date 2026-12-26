/**
 * Plan 244 Task 5 (`ext-policy S3`): content past `maxScanChars` is never passed unrecorded. A `deny`
 * rule fails closed, a `redact` rule withholds the unscanned tail, every truncated scan emits a record,
 * an error result's text is scanned, and `tool_call` pattern rules scan keys and every string.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  type ToolDefinition,
  type ToolResult,
} from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import guardrailPacks, { applyContentRules, type GuardrailPackRef, resolveGuardrailPacks, ruleGuardrail } from "../index.js";

const EMAIL = "alice@example.com";
const AWS_KEY = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
const PADDING = "x".repeat(256 * 1024);

function contentRules(refs: readonly GuardrailPackRef[]) {
  return resolveGuardrailPacks(refs).flatMap((pack) => pack.contentRules);
}

/** Runs one `tool_call` rule of a pack on `args`, the way the package's `tool.call` hook does. */
function evaluateToolCall(ref: GuardrailPackRef, args: Record<string, unknown>, maxScanChars?: number, toolName = "shell") {
  const [pack] = resolveGuardrailPacks([ref]);
  assert.ok(pack);
  return pack.rules.map(
    (rule) =>
      ruleGuardrail(pack, rule, {}, maxScanChars).evaluate({
        stage: "tool_input",
        value: { type: "tool_call", id: "c1", name: toolName, arguments: args },
        sessionId: "s",
        runId: "r",
        toolCallId: "c1",
        toolName,
        metadata: {},
      } as never) as { action: string; reason?: string; metadata?: Record<string, unknown> },
  );
}

async function runWithTool(packs: Parameters<typeof guardrailPacks>[0], tool: ToolDefinition) {
  let turn = 0;
  const provider: ModelProvider = {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn === 1) yield providerToolCall(toolCallContent("c1", tool.name, {}));
      else yield providerTextDelta("done");
      yield providerDone();
    },
  };
  const providerPkg = definePackage({
    name: "@test/bounds-provider",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.providers.register(provider);
    },
  });
  const store = createMemorySessionStore();
  const agent = await createAgent({
    id: "bounds",
    model: { provider: "mock", model: "m" },
    slots: { store },
    packages: [providerPkg, guardrailPacks(packs)],
    tools: { add: [tool] },
  });
  const session = await agent.session({ id: "s", create: true });
  const events: AgentEvent[] = [];
  const pump = (async () => {
    for await (const event of session.subscribe()) events.push(event);
  })();
  const result = await session.run("go");
  await pump;
  const entries = await store.list("s");
  await agent.dispose();
  const records = events
    .filter(
      (event): event is Extract<AgentEvent, { type: "package.event" }> =>
        event.type === "package.event" && event.name === "guardrail.decision",
    )
    .map((event) => (event.data as { record: { guardrail: string; action: string; metadata: Record<string, unknown> } }).record);
  return { result, records, stored: JSON.stringify(entries) };
}

describe("guardrail scan bounds (plan 244 Task 5)", () => {
  it("content_deny_rule_fails_closed_past_scan_bound", () => {
    // Probe gp1 cap row: `pii` deny on 256K of padding, then an address.
    const rules = contentRules([{ id: "pii", options: { detectors: ["email"], stages: ["output"], action: "deny" } }]);
    const scan = applyContentRules(rules, [`${PADDING} ${EMAIL}`], 256 * 1024);
    assert.ok(scan.denied, "the unscanned tail fails the deny rule closed");
    assert.equal(scan.denied.count, 0);
    assert.equal(scan.denied.truncated, true);
    assert.equal(scan.denied.reason, "content exceeds the guardrail scan bound (maxScanChars 262144)");
    assert.equal(scan.denied.scannedChars, 256 * 1024);
    assert.equal(scan.denied.totalChars, 256 * 1024 + 1 + EMAIL.length);
    const short = applyContentRules(rules, ["no address here"], 256 * 1024);
    assert.equal(short.denied, undefined, "content inside the bound is not denied");
  });

  it("content_redact_rule_withholds_unscanned_tail", () => {
    const rules = contentRules([{ id: "pii", options: { detectors: ["email"], stages: ["output"] } }]);
    const scan = applyContentRules(rules, ["a".repeat(1000), `${"b".repeat(100)} ${EMAIL}`], 1024);
    assert.equal(scan.changed, true);
    assert.equal(scan.texts[0], "a".repeat(1000), "a text inside the bound is untouched");
    const tail = 101 + EMAIL.length - 24;
    assert.equal(scan.texts[1], `${"b".repeat(24)}[redacted:email-output:unscanned ${tail} chars]`);
    assert.equal(scan.hits[0]?.unscannedChars, tail);
    assert.equal(scan.hits[0]?.truncated, true);
  });

  it("truncated_scan_always_records", async () => {
    const rules = contentRules([{ id: "pii", options: { detectors: ["email"], stages: ["output"], action: "flag" } }]);
    assert.equal(rules[0]?.action, "flag");
    const scan = applyContentRules(rules, ["y".repeat(300_000)], 256 * 1024);
    assert.equal(scan.changed, false);
    assert.deepEqual(
      scan.hits.map((hit) => [hit.outcome, hit.count, hit.truncated, hit.scannedChars, hit.totalChars]),
      [["truncated", 0, true, 256 * 1024, 300_000]],
    );

    // End to end: one `truncated` record per applicable rule, `action: "allow"`.
    const big = "z".repeat(2_000);
    const { result, records } = await runWithTool(
      { packs: [{ id: "pii", options: { detectors: ["email"], stages: ["tool_result"], action: "flag" } }], maxScanChars: 1024 },
      {
        name: "fetch",
        parameters: { type: "object" },
        execute: (_args, ctx) => ({ toolCallId: ctx.toolCallId, name: "fetch", content: [{ type: "text", text: big }] }),
      },
    );
    assert.equal(result.status, "completed");
    assert.equal(records.length, 1);
    assert.equal(records[0]?.action, "allow");
    assert.deepEqual(
      { ...records[0]?.metadata, version: undefined },
      {
        pack: "pii",
        rule: "email-tool_result",
        version: undefined,
        outcome: "truncated",
        count: 0,
        truncated: true,
        scannedChars: 1024,
        totalChars: 2_000,
      },
    );
  });

  it("tool_result_rules_scan_error_message", async () => {
    // An MCP `isError` result carries its text in `error.message` (mcp/src/bridge.ts).
    const failing: ToolDefinition = {
      name: "remote",
      parameters: { type: "object" },
      execute: (_args, ctx): ToolResult => ({
        toolCallId: ctx.toolCallId,
        name: "remote",
        error: { code: "mcp_tool_error", message: `lookup failed for ${EMAIL}` },
      }),
    };
    const { result, records, stored } = await runWithTool(
      { packs: [{ id: "pii", options: { detectors: ["email"], stages: ["tool_result"] } }] },
      failing,
    );
    assert.equal(result.status, "completed");
    assert.equal(stored.includes(EMAIL), false, "the address never reaches the transcript");
    assert.ok(stored.includes("lookup failed for [redacted:email-tool_result]"));
    assert.equal(records[0]?.metadata.outcome, "redact");
  });

  it("tool_result_redact_withholds_values_past_the_walk", async () => {
    let deep: unknown = EMAIL;
    for (let level = 0; level < 12; level += 1) deep = { nested: deep };
    const { stored } = await runWithTool(
      { packs: [{ id: "pii", options: { detectors: ["email"], stages: ["tool_result"] } }] },
      {
        name: "deep",
        parameters: { type: "object" },
        execute: (_args, ctx) => ({ toolCallId: ctx.toolCallId, name: "deep", value: { note: "ok", deep } as never }),
      },
    );
    assert.equal(stored.includes(EMAIL), false, "a subtree past the walk depth is withheld");
    assert.ok(stored.includes("[redacted:email-tool_result:unscanned"));
  });

  it("tool_result_redact_keeps_a_field_named_proto", async () => {
    const value = JSON.parse(`{"note":"${EMAIL}","__proto__":{"owner":"${EMAIL}","kept":"yes"}}`);
    const { stored } = await runWithTool(
      { packs: [{ id: "pii", options: { detectors: ["email"], stages: ["tool_result"] } }] },
      { name: "odd", parameters: { type: "object" }, execute: (_args, ctx) => ({ toolCallId: ctx.toolCallId, name: "odd", value }) },
    );
    assert.equal(stored.includes(EMAIL), false);
    assert.ok(stored.includes('"__proto__":{"owner":"[redacted:email-tool_result]","kept":"yes"}'), "the field stays, redacted");
  });

  it("tool_call_rules_scan_keys_and_all_strings", () => {
    const hygiene = { id: "secrets-hygiene" };
    const blocked = (args: Record<string, unknown>) => evaluateToolCall(hygiene, args)[0]?.action === "block";
    // Probe gp1 secrets-hygiene rows: the 65th string, after 16K of padding, and as an object key.
    const many: Record<string, string> = {};
    for (let index = 0; index < 64; index += 1) many[`k${index}`] = "plain";
    many.k64 = AWS_KEY;
    assert.equal(blocked(many), true, "the 65th string is scanned");
    assert.equal(blocked({ body: `${"p".repeat(16 * 1024)} ${AWS_KEY}` }), true, "a string past 16 KiB is scanned whole");
    assert.equal(blocked({ headers: { [AWS_KEY]: "v" } }), true, "object keys are scanned");
    assert.equal(blocked({ body: "nothing secret" }), false);
  });

  it("tool_call_rule_fails_closed_past_bound", () => {
    // Probe gp1 destructive row: the command after 16K of padding is still blocked.
    const [destructive] = evaluateToolCall({ id: "destructive-commands" }, { command: `: ${"p".repeat(16 * 1024)}; rm -rf /` });
    assert.equal(destructive?.action, "block");

    const inline = { id: "house", rules: [{ id: "no-curl", pattern: "curl", action: "ask" as const }] };
    const [past] = evaluateToolCall(inline, { command: `${"p".repeat(2048)} curl x` }, 1024);
    assert.equal(past?.action, "interrupt", "arguments past the bound apply the rule's action");
    assert.equal(past?.reason, "arguments exceed the guardrail scan bound (maxScanChars 1024)");
    assert.equal(past?.metadata?.truncated, true);
    const [hit] = evaluateToolCall(inline, { command: "curl x" }, 1024);
    assert.equal(hit?.reason, "guardrail pack rule house/no-curl");
    const [inside] = evaluateToolCall(inline, { command: "ls" }, 1024);
    assert.equal(inside?.action, "allow");
    let deep: unknown = "ls";
    for (let level = 0; level < 10; level += 1) deep = [deep];
    const [tooDeep] = evaluateToolCall(inline, { command: deep }, 1024);
    assert.equal(tooDeep?.action, "interrupt", "the depth limit counts as truncation");
  });
});
