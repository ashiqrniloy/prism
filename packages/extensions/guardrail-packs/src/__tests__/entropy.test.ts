/** Plan 271 Task 11: entropy detectors for keys with no known prefix, and the packs' `entropy` option. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import guardrailPacks, {
  applyContentRules,
  CONTENT_DETECTORS,
  GuardrailPackError,
  type GuardrailPackRef,
  type GuardrailRule,
  resolveGuardrailPacks,
  ruleGuardrail,
} from "../index.js";
import { normalizeForScan } from "../normalize.js";

// Assembled at runtime so the repository secret scan does not see credential-shaped literals.
const KEY = ["Zx81qLk0vW9-", "aB3dE5fG7hJ2", "_mN4pQ6rS8tU", "yC0i"].join("");
const HEX = ["9f86d081884c7d65", "9a2feaa0c55ad015"].join("");
const GIT_SHA = ["da39a3ee5e6b4b0d", "3255bfef95601890", "afd80709"].join("");
const SHA256 = [HEX, "a3bf4f1b2b0b822cd15d6c15b0f00a08"].join("");
const UUID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const KNOWN = ["sk-", "TESTONLYFAKEKEY1234"].join("");

function hits(id: string, text: string): readonly string[] {
  const detector = CONTENT_DETECTORS.get(id);
  assert.ok(detector, id);
  return [...normalizeForScan(text).text.matchAll(detector.pattern)].map((match) => match[0]).filter((match) => detector.accept?.(match));
}

function scan(ref: GuardrailPackRef, text: string) {
  return applyContentRules(
    resolveGuardrailPacks([ref]).flatMap((pack) => pack.contentRules),
    [text],
    64 * 1024,
  );
}

function evaluateToolCall(ref: GuardrailPackRef, args: Record<string, unknown>, maxScanChars?: number) {
  const [pack] = resolveGuardrailPacks([ref]);
  const [rule] = pack?.rules ?? [];
  assert.ok(pack && rule);
  return ruleGuardrail(pack, rule, {}, maxScanChars).evaluate({
    stage: "tool_input",
    value: { type: "tool_call", id: "c1", name: "shell", arguments: args },
    sessionId: "s",
    runId: "r",
    toolCallId: "c1",
    toolName: "shell",
    metadata: {},
  } as never) as { action: string; reason?: string; metadata?: Record<string, unknown> };
}

describe("entropy detectors", () => {
  it("entropy_detector_finds_unknown_prefix_key", () => {
    assert.equal(KEY.length, 40);
    assert.deepEqual(hits("secret", `value ${KEY} end`), [], "no known shape");
    assert.deepEqual(hits("secret-entropy", `value ${KEY} end`), [KEY]);
    assert.deepEqual(hits("secret-entropy", `value ${KEY}== end`), [`${KEY}==`], "padding belongs to the key");
    assert.deepEqual(hits("secret-entropy", `SERVICE_VALUE=${KEY}`), [KEY], "the name before = stays");
  });

  it("entropy_detector_skips_uuid_git_sha_and_images", () => {
    const image = `data:image/png;base64,${KEY}${KEY}`;
    const longRun = KEY.repeat(7);
    assert.ok(longRun.length > 256);
    for (const text of [UUID, UUID.toUpperCase(), GIT_SHA, SHA256, image, longRun, "a".repeat(40), "1234567890".repeat(3)]) {
      assert.deepEqual(hits("secret-entropy", `see ${text} here`), [], text.slice(0, 48));
    }
    // The image exclusion, not the token itself, is what stops the hit.
    assert.equal(hits("secret-entropy", `${KEY}${KEY}`).length, 1);
    assert.deepEqual(hits("secret-entropy-cued", `token=${UUID}`), [], "an id under a cue is still an id");
  });

  it("entropy_detector_skips_paths_and_url_paths_but_not_queries", () => {
    assert.deepEqual(hits("secret-entropy", "packages/Extensions2/guardrail-packs/src/__tests__/entropy"), []);
    assert.deepEqual(hits("secret-entropy", `https://example.com/files/${KEY}/view`), []);
    assert.deepEqual(hits("secret-entropy", `https://example.com/files?sig=${KEY}`), [KEY]);
    assert.deepEqual(hits("secret-entropy", `{"url":"https://example.com/a","value":"${KEY}"}`), [KEY], "a quote ends the URL");
  });

  it("cued_detector_needs_a_cue", () => {
    assert.deepEqual(hits("secret-entropy-cued", `token=${HEX}`), [HEX]);
    assert.deepEqual(hits("secret-entropy-cued", HEX), []);
    for (const lead of ['"api_key": "', "API-KEY => ", "Passwords: ", "auth '", String.raw`{\"secret\":\"`]) {
      assert.deepEqual(hits("secret-entropy-cued", `${lead}${HEX}`), [HEX], lead);
    }
    for (const lead of ["author: ", "keyboard=", "token for the build ", "key\n"]) {
      assert.deepEqual(hits("secret-entropy-cued", `${lead}${HEX}`), [], lead);
    }
    assert.deepEqual(hits("secret-entropy-cued", `token=${"ab".repeat(16)}`), [], "a repeated pattern is not random");
  });

  it("entropy_redacts_original_span_after_normalization", () => {
    const split = `${KEY.slice(0, 11)}\u200b${KEY.slice(11)}`;
    const result = scan({ id: "output-secrets", options: { entropy: "cued" } }, `api_key = ${split} end`);
    assert.deepEqual(result.texts, ["api_key = [redacted:no-secret-material-in-output] end"]);
    assert.equal(result.hits[0]?.count, 1);
  });

  it("entropy_all_adds_uncued_keys_and_leaves_its_own_marker", () => {
    const result = scan({ id: "output-secrets", options: { entropy: "all" } }, `${KNOWN} token: ${HEX} then ${KEY}`);
    const marker = "[redacted:no-secret-material-in-output]";
    assert.deepEqual(result.texts, [`${marker} token: ${marker} then ${marker}`]);
    assert.equal(result.hits[0]?.count, 3);
  });

  it("entropy_record_never_carries_the_value", async () => {
    let turn = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        if (turn === 1) yield providerToolCall(toolCallContent("c1", "shell", { command: `curl -H 'X-Api-Key: ${KEY}'` }));
        else yield providerTextDelta(`token: ${HEX}`);
        yield providerDone();
      },
    };
    let executed = false;
    const shell: ToolDefinition = {
      name: "shell",
      parameters: { type: "object" },
      execute: (_args, ctx) => {
        executed = true;
        return { toolCallId: ctx.toolCallId, name: "shell", value: "ran" };
      },
    };
    const options = { entropy: "cued" };
    const agent = await createAgent({
      id: "entropy",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        definePackage({
          name: "@test/entropy-provider",
          version: "0.0.0",
          requires: { api: 4 },
          setup: (prism) => void prism.providers.register(provider),
        }),
        guardrailPacks({
          packs: [
            { id: "output-secrets", options },
            { id: "secrets-hygiene", options },
          ],
        }),
      ],
      tools: { add: [shell] },
    });
    const session = await agent.session({ id: "s", create: true });
    const events: AgentEvent[] = [];
    for await (const event of session.stream("go")) events.push(event);
    await agent.dispose();
    assert.equal(executed, false, "secrets-hygiene refused the call");
    const records = events.flatMap((event) =>
      event.type === "package.event" && event.name === "guardrail.decision"
        ? [(event.data as unknown as { record: { guardrail: string; metadata: Record<string, unknown> } }).record]
        : [],
    );
    assert.deepEqual(
      records.map(({ guardrail, metadata }) => [guardrail, metadata.detector]),
      [
        ["pack:secrets-hygiene/no-secret-material-in-arguments", "secret-entropy-cued"],
        ["pack:output-secrets/no-secret-material-in-output", "secret-entropy-cued"],
      ],
    );
    for (const { metadata } of records) {
      const bits = metadata.entropy as number;
      assert.ok(bits >= 3 && bits <= 8, String(bits));
      assert.equal(bits, Math.round(bits * 10) / 10, "one decimal");
    }
    const recorded = JSON.stringify(records);
    for (const value of [KEY, HEX]) assert.equal(recorded.includes(value.slice(0, 12)), false);
  });

  it("entropy_option_off_by_default_keeps_detections", () => {
    const text = `${KNOWN} and token=${HEX} and ${KEY}`;
    const before = scan(
      { id: "inline", rules: [{ id: "no-secret-material-in-output", stage: "output", detector: "secret", action: "redact" }] },
      text,
    );
    for (const ref of ["output-secrets", { id: "output-secrets", options: { entropy: "off" } }]) {
      const result = scan(ref, text);
      assert.deepEqual(result.texts, before.texts);
      assert.equal(result.hits[0]?.count, 1);
      assert.equal(result.hits[0]?.entropy, undefined, "a known shape records no entropy");
      assert.equal(result.hits[0]?.rule.reason, "Content carries secret-shaped material");
    }
    assert.equal(evaluateToolCall("secrets-hygiene", { command: `token=${HEX} ${KEY}` }).action, "allow");
    const known = evaluateToolCall("secrets-hygiene", { command: KNOWN });
    assert.equal(known.action, "block");
    assert.deepEqual(known.metadata, { pack: "secrets-hygiene", rule: "no-secret-material-in-arguments", version: 1 });
  });

  it("secrets_hygiene_entropy_refuses_unknown_keys_and_fails_closed_past_the_bound", () => {
    const cued = { id: "secrets-hygiene", options: { entropy: "cued" } };
    const all = { id: "secrets-hygiene", options: { entropy: "all" } };
    assert.equal(evaluateToolCall(cued, { command: `deploy ${KEY}` }).action, "allow");
    const hit = evaluateToolCall(all, { nested: { value: KEY } });
    assert.equal(hit.action, "block");
    assert.equal(hit.metadata?.detector, "secret-entropy");
    const over = evaluateToolCall(cued, { command: "x ".repeat(1024) }, 1024);
    assert.equal(over.action, "block");
    assert.equal(over.metadata?.truncated, true);
  });

  it("tool_call_rule_accepts_a_detector", () => {
    const rule = (extra: Partial<GuardrailRule>): GuardrailPackRef => ({ id: "house", rules: [{ id: "r", ...extra }] });
    const asked = evaluateToolCall(rule({ detector: ["email", "secret-entropy-cued"], action: "ask", argPath: "to" }), {
      to: "alice@example.com",
    });
    assert.equal(asked.action, "interrupt");
    assert.equal(evaluateToolCall(rule({ detector: "email", argPath: "to" }), { body: "alice@example.com" }).action, "allow");
    for (const bad of [
      { detector: "nope" },
      { detector: "email", pattern: "x" },
      { detector: "email", deny: () => true },
      { detector: "email", untrustedOnly: true },
    ]) {
      assert.throws(() => resolveGuardrailPacks([rule(bad)]), GuardrailPackError);
    }
  });

  it("unknown_entropy_options_fail_the_load", () => {
    for (const id of ["output-secrets", "secrets-hygiene"]) {
      assert.throws(() => resolveGuardrailPacks([{ id, options: { entropy: "constructor" } }]), /"off", "cued", or "all"/);
      assert.throws(() => resolveGuardrailPacks([{ id, options: { entropyBits: 3 } }]), /unknown option/);
    }
  });
});
