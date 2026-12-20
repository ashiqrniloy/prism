/**
 * Plan 220 Task 5: priming as one delivery config. Scope pre-activation pins a `memory-priming` prefix block per session
 * epoch, exemplar priming adds one pointer line, primed notes get the bounded `priming` activation term, and the moved
 * fields fail named.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type ContextDraft, type HookContext, type SessionContext, validateJsonSchema } from "@arnilo/prism";
import { createMemoryVectorStore, MemoryValidationError } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory, createMemory } from "../../../index.js";
import { memoryFabricConfigSchema, resolveMemoryFabricConfig } from "../../config.js";
import { createFabricContext } from "../../context.js";
import { createFabricPriming, DEFAULT_PRIMING_SCOPE_TOKENS, PRIMING_MOVED_FIELDS } from "../priming.js";
import { createFabricRules, resolveFabricRulesOptions } from "../rules.js";

const TENANT = "t";
const PROJECT = "projects/prism--11111111";
const draft: ContextDraft = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };

function harness(options: { readonly exemplar?: boolean; readonly rules?: boolean } = {}) {
  const vectorStore = createMemoryVectorStore();
  const project = createMemory({ tenantId: TENANT, resourceId: PROJECT, threadId: "default", vectorStore });
  const fabric = createLongTermMemory({ memory: project, vectorStore, consolidate: false });
  let scope: string | undefined = "finish the billing migration to stripe invoices";
  let recalls = 0;
  const recall: typeof fabric.recall = (query, recallOptions) => {
    recalls += 1;
    return fabric.recall(query, recallOptions);
  };
  const rules =
    options.rules === true
      ? createFabricRules({
          scopes: [{ level: "project", memory: project }],
          options: resolveFabricRulesOptions(true, true) as never,
          scanMetadata: (query) => vectorStore.scanMetadata!(query),
        })
      : undefined;
  const projection = createFabricContext(
    project,
    fabric.recall,
    false,
    {},
    undefined,
    undefined,
    undefined,
    rules,
    undefined,
    [project],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      delivery: createFabricPriming({ recall, options: { maxTokens: DEFAULT_PRIMING_SCOPE_TOKENS }, exemplar: options.exemplar === true }),
      scope: () => scope,
    },
  );
  const session = { id: "s1", entries: async () => [] } as unknown as SessionContext;
  const context = { session, sessionId: "s1" } as unknown as HookContext;
  const primingBlock = async () => {
    const built = await projection.build(draft, context);
    return built.context?.find((block) => block.metadata?.source === "memory-priming");
  };
  return {
    fabric,
    project,
    projection,
    primingBlock,
    recalls: () => recalls,
    setScope: (text: string | undefined) => {
      scope = text;
    },
  };
}

describe("priming (plan 220 Task 5)", () => {
  it("scope_preactivation_block_pinned_per_epoch", async () => {
    const h = harness();
    const billing = await h.fabric.remember({ kind: "fact", content: "The billing migration moves invoices to Stripe in two phases." });
    const unrelated = await h.fabric.remember({ kind: "fact", content: "The office plant needs water on Fridays." });
    const candidate = await h.fabric.remember({ kind: "fact", content: "Billing migration candidate note about stripe invoices." }, {
      status: "candidate",
      generatedBy: "rehearsal",
    } as never);
    const first = await h.primingBlock();
    assert.ok(first, "a scope with matching verified notes builds the block");
    assert.equal(first.title, "Primed memory");
    assert.equal(first.metadata?.untrusted, true, "the block sits inside the untrusted envelope");
    const content = String(first.content);
    assert.match(content, new RegExp(`\\[${billing.id}\\] The billing migration`));
    assert.doesNotMatch(content, new RegExp(unrelated.id), "a note the scope does not match is not primed");
    assert.doesNotMatch(content, new RegExp(candidate.id), "a candidate never enters the prefix");
    assert.deepEqual(h.projection.primed("s1").includes(billing.id), true);
    const recalls = h.recalls();
    assert.ok(recalls >= 1 && recalls <= 3, "one recall per cue group, at most three, per epoch");
    // A quiet epoch: ten more builds, an additive write included, send the same bytes and run no new recall.
    await h.fabric.remember({ kind: "fact", content: "Stripe invoices carry the billing migration tag." });
    for (let turn = 0; turn < 10; turn += 1) assert.equal(String((await h.primingBlock())?.content), content);
    assert.equal(h.recalls(), recalls, "no recall within the epoch");
  });

  it("preactivation_rebuilt_only_on_scope_change_compaction_or_retraction", async () => {
    const h = harness();
    const billing = await h.fabric.remember({ kind: "fact", content: "The billing migration moves invoices to Stripe in two phases." });
    const docs = await h.fabric.remember({ kind: "fact", content: "The docs site deploys from the docs branch on merge." });
    await h.primingBlock();
    let count = h.recalls();
    assert.ok(count >= 1);
    await h.primingBlock();
    assert.equal(h.recalls(), count, "the same epoch runs no recall");
    // Scope change: a new epoch.
    h.setScope("update the docs site deploy");
    const docsBlock = await h.primingBlock();
    assert.ok(h.recalls() > count, "a scope change rebuilds");
    count = h.recalls();
    assert.match(String(docsBlock?.content), new RegExp(docs.id));
    // Compaction: the host refreshes the session's epoch.
    h.projection.refresh("s1");
    await h.primingBlock();
    assert.ok(h.recalls() > count, "a compaction rebuilds");
    // Retraction: forgetting a note bumps the retraction version.
    h.setScope("finish the billing migration to stripe invoices");
    const before = await h.primingBlock();
    assert.match(String(before?.content), new RegExp(billing.id));
    count = h.recalls();
    await h.fabric.forget({ id: billing.id });
    const after = await h.primingBlock();
    assert.ok(h.recalls() > count, "a retraction rebuilds");
    count = h.recalls();
    assert.doesNotMatch(String(after?.content ?? ""), new RegExp(billing.id));
    // No scope: no block and no query.
    h.setScope(undefined);
    assert.equal(await h.primingBlock(), undefined);
    assert.equal(h.recalls(), count, "no scope runs no recall");
  });

  it("long_scope_primes_short_notes_by_cue_group", async () => {
    // Plan 220 Task 8 (gate M-4 smoke): a task-sentence scope of ~25 terms never primed a 6-term note, because the floor
    // read the note's share of the whole scope. Each cue group is queried alone, so the floor reads that group's share.
    const h = harness();
    h.setScope(
      'Assistant task. Context home, session 3. Write the draft record with fields: tone, signoff, meeting. It holds each field\'s value as `export default {"field":"value"};`, saved with write_file at `src/<signoff>/record.ts`.',
    );
    const tone = await h.fabric.remember({ kind: "preference", content: "User prefers tone = `brief` in every draft." });
    const unrelated = await h.fabric.remember({ kind: "fact", content: "The office plant needs water on Fridays." });
    const block = await h.primingBlock();
    assert.ok(block, "a long scope still primes a matching short note");
    assert.match(String(block.content), new RegExp(`\\[${tone.id}\\]`));
    assert.doesNotMatch(String(block.content), new RegExp(unrelated.id));
    assert.ok(h.recalls() <= 3, "at most three cue-group recalls");
  });

  it("preactivation_is_deduplicated_against_the_rules_block", async () => {
    const h = harness({ rules: true });
    const rule = await h.fabric.remember({ kind: "fact", content: "The billing migration keeps old invoices read-only." });
    await h.fabric.pin(rule.id);
    const built = await h.projection.build(draft, { session: { id: "s1", entries: async () => [] }, sessionId: "s1" } as never);
    const rules = built.context?.find((block) => block.metadata?.source === "fabric-rules");
    assert.match(String(rules?.content), new RegExp(rule.id));
    const primed = built.context?.find((block) => block.metadata?.source === "memory-priming");
    assert.doesNotMatch(String(primed?.content ?? ""), new RegExp(rule.id), "a rule already shown is not primed twice");
  });

  it("exemplar_pointer_only_no_body", async () => {
    const h = harness({ exemplar: true });
    const body = "SECRET-BODY step one: freeze the invoices table; step two: backfill stripe ids.";
    const episode = await h.fabric.remember({
      kind: "episode",
      content: body,
      episode: {
        title: "Billing migration to stripe invoices, phase one",
        startedAt: "2026-11-01T10:00:00.000Z",
        endedAt: "2026-11-01T12:00:00.000Z",
        outcome: "done",
      },
    });
    await h.fabric.remember({ kind: "fact", content: "The billing migration moves invoices to Stripe in two phases." });
    const block = await h.primingBlock();
    const content = String(block?.content);
    assert.match(
      content,
      new RegExp(`\\[${episode.id}\\] episode Billing migration to stripe invoices, phase one — memory\\.read ${episode.id}`),
    );
    assert.doesNotMatch(content, /SECRET-BODY|freeze the invoices/, "the episode body is never inlined");
    assert.ok(h.projection.primed("s1").includes(episode.id), "the exemplar is primed");
    // Opt-in: without `exemplar`, no episode line.
    const off = harness();
    await off.fabric.remember({
      kind: "episode",
      content: body,
      episode: {
        title: "Billing migration to stripe invoices",
        startedAt: "2026-11-01T10:00:00.000Z",
        endedAt: "2026-11-01T12:00:00.000Z",
        outcome: "done",
      },
    });
    assert.doesNotMatch(String((await off.primingBlock())?.content ?? ""), /episode Billing/);
  });

  it("priming_false_turns_every_mechanism_off; scope_priming_is_off_by_default", () => {
    const off = resolveMemoryFabricConfig({ delivery: { priming: false } });
    assert.deepEqual(off.delivery.priming, {
      enabled: false,
      directory: false,
      rules: false,
      cues: false,
      inject: false,
      scope: false,
      exemplar: false,
    });
    assert.equal(off.retrieval.terms.priming, 0, "the priming activation term is 0");
    const on = resolveMemoryFabricConfig({});
    assert.equal(on.delivery.priming.enabled, true);
    assert.notEqual(on.delivery.priming.rules, false, "rules default on");
    assert.notEqual(on.delivery.priming.cues, false, "cues default on");
    assert.notEqual(on.delivery.priming.directory, false, "the directory defaults on with semantic notes");
    assert.equal(on.delivery.priming.inject, false, "the passive tail defaults off");
    // Plan 220.1 Task 12.2 (gate M-4.1 row N5, no gain): scope pre-activation is off unless a host turns it on.
    assert.equal(on.delivery.priming.scope, false, "scope pre-activation defaults off");
    assert.deepEqual(
      resolveMemoryFabricConfig({ delivery: { priming: { scope: true } } }).delivery.priming.scope,
      { maxTokens: DEFAULT_PRIMING_SCOPE_TOKENS },
      "scope: true turns it on at the default budget",
    );
    assert.deepEqual(
      resolveMemoryFabricConfig({ delivery: { priming: { exemplar: true } } }).delivery.priming.scope,
      { maxTokens: DEFAULT_PRIMING_SCOPE_TOKENS },
      "exemplar priming turns the block it rides on when scope is unset",
    );
    assert.equal(resolveMemoryFabricConfig({ delivery: { priming: { exemplar: true, scope: false } } }).delivery.priming.scope, false);
    assert.equal(on.delivery.priming.exemplar, false, "exemplar priming is opt-in");
    assert.ok(on.retrieval.terms.priming > 0);
    // A preset's priming fields are replaced field by field, and `priming: false` replaces them all.
    const coding = resolveMemoryFabricConfig({ preset: "coding", delivery: { priming: false } });
    assert.equal(coding.delivery.priming.rules, false);
    assert.deepEqual(coding.preset?.overridden, ["delivery.priming"]);
    const merged = resolveMemoryFabricConfig({ preset: "coding", delivery: { procedures: true } });
    assert.deepEqual(
      merged.delivery.priming.cues,
      { budgetTokens: 300, maxPerTurn: 3 },
      "a sibling delivery field keeps the preset's priming",
    );
    assert.notEqual(merged.delivery.procedures, false);
    assert.deepEqual(merged.preset?.overridden, []);
  });

  it("primed_notes_lifted_inside_band_only", async () => {
    const vectorStore = createMemoryVectorStore();
    const project = createMemory({ tenantId: TENANT, resourceId: PROJECT, threadId: "default", vectorStore });
    const fabric = createLongTermMemory({ memory: project, vectorStore, consolidate: false });
    const strong = await fabric.remember({ kind: "fact", content: "stripe invoices billing migration phases cutover" });
    const weak = await fabric.remember({ kind: "fact", content: "stripe office plant" });
    const query = "stripe invoices billing migration phases";
    const plain = await fabric.recall(query, { topK: 5 });
    const primed = await fabric.recall(query, { topK: 5, primed: [weak.id] });
    const explainOf = (result: typeof plain, id: string) => result.explain.find((entry) => entry.id === id);
    const lifted = explainOf(primed, weak.id);
    assert.ok(lifted?.terms?.priming !== undefined && lifted.terms.priming > 0, "the primed note carries the priming term");
    assert.equal(explainOf(primed, strong.id)?.terms?.priming, 0, "an unprimed note gets 0 for the term");
    const band = resolveMemoryFabricConfig({}).retrieval.priorBand;
    for (const entry of primed.explain) assert.ok(entry.score - (entry.relevance ?? 0) <= band + 1e-9, "every prior stays in the band");
    // The strong hit is more than the band more relevant, so priming the weak one cannot reorder them.
    const gap = (explainOf(primed, strong.id)?.relevance ?? 0) - (lifted?.relevance ?? 0);
    assert.ok(gap > band, `the fixture separates the two by more than the band (${gap})`);
    assert.deepEqual(
      primed.hits.map((hit) => hit.id),
      plain.hits.map((hit) => hit.id),
      "a primed note never overtakes a hit more than priorBand more relevant",
    );
    assert.ok((lifted?.score ?? 0) > (explainOf(plain, weak.id)?.score ?? 0), "priming lifts the primed note's own score");
  });

  it("moved_delivery_fields_validate_and_old_fields_fail_named", () => {
    for (const field of PRIMING_MOVED_FIELDS) {
      const value = field === "inject" ? { query: "task" } : field === "directory" ? true : {};
      assert.equal(
        validateJsonSchema(memoryFabricConfigSchema, { delivery: { priming: { [field]: value } } }).ok,
        true,
        `delivery.priming.${field} validates`,
      );
      resolveMemoryFabricConfig({ delivery: { priming: { [field]: value } } });
      assert.throws(
        () => resolveMemoryFabricConfig({ [field]: value } as never),
        (error: unknown) =>
          error instanceof MemoryValidationError &&
          error.code === "priming_fields_moved" &&
          error.message.includes(`ltm.delivery.priming.${field}`),
        `ltm.${field} fails with priming_fields_moved`,
      );
    }
    assert.equal(validateJsonSchema(memoryFabricConfigSchema, { delivery: { priming: { scope: { maxTokens: 0 } } } }).ok, false);
    assert.equal(validateJsonSchema(memoryFabricConfigSchema, { delivery: { priming: { exemplar: "yes" } } }).ok, false);
    assert.equal(validateJsonSchema(memoryFabricConfigSchema, { delivery: { priming: { unknown: true } } }).ok, false);
  });
});
