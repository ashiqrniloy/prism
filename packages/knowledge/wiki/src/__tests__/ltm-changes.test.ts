/**
 * Plan 222 Task 1: the wiki on the final long-term memory. What the wiki reads (verified evidence, co-reads,
 * deletions) and how each LTM change reaches its claims, deterministically and with no wiki model call:
 *
 * | LTM change                   | wiki action                                                       |
 * |------------------------------|-------------------------------------------------------------------|
 * | Sleep conflict supersession  | the citing claim is marked for repair and not rendered until then |
 * | duplicate merge              | the citation is repointed to the survivor (`mergedInto`)           |
 * | archive                      | the claim stays, marked `[archived evidence]` in reads            |
 * | forget, revoke               | the claim is retracted                                            |
 *
 * Sleep runs for real here (`fabric.sleep`), with a scripted judge for the one conflict it asks about; the wiki itself
 * never has a model client in these tests.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, type ModelClient } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import {
  createLongTermMemory,
  createMemory,
  createMemoryLtmPort,
  encodeMemoryNoteMetadata,
  parseMemoryNoteMetadata,
} from "@arnilo/prism-memory-system";
import { createHashEmbedder, createMemoryVectorStore, resolveMemoryWorkerLimits } from "@arnilo/prism-memory-system/core";
import { createWikiLease, runWikiPass } from "../consolidate/pass.js";
import { planScope } from "../consolidate/triggers.js";
import { wiki } from "../index.js";
import { ARCHIVED_EVIDENCE_LABEL, parseConceptBody } from "../ontology/codec.js";
import { createWikiOntology } from "../ontology/port.js";
import { createMemoryWikiStore } from "../store.js";
import { createWikiReadTool, createWikiSearchTool } from "../tools/knowledge.js";

const scope = { tenantId: "t1", threadId: "th1" };
const ctx = { sessionId: "s", runId: "r", toolCallId: "t" };

/** A judge that answers every Sleep conflict call with `outcome`. */
function judge(outcome: "supersede" | "none"): ModelClient {
  return {
    model: { provider: "fake", model: "judge" } as unknown as ModelClient["model"],
    async *generate() {
      yield { type: "content_delta", content: { type: "text", text: JSON.stringify({ pairs: [{ pair: 1, outcome }] }) } };
      yield { type: "done", usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
}

/** The wiki must not call a model: any call fails the test. */
const noModel: ModelClient = {
  model: { provider: "none", model: "none" } as unknown as ModelClient["model"],
  async *generate() {
    throw new Error("the wiki made a model call");
  },
};

function setup(outcome: "supersede" | "none" = "none") {
  const vectorStore = createMemoryVectorStore();
  const memory = createMemory({ ...scope, resourceId: "r-project", embedder: createHashEmbedder({ dimensions: 8 }), vectorStore });
  const ltm = createMemoryLtmPort({ scopes: () => [{ level: "project", memory, store: vectorStore }] });
  const fabric = createLongTermMemory({ memory, vectorStore, consolidate: false, sleep: { client: () => judge(outcome) } });
  const port = createWikiOntology({ store: createMemoryWikiStore(), ltm: () => ltm });
  const note = async (content: string, extra: { readonly key?: string; readonly subject?: string } = {}) =>
    (await fabric.remember({ kind: "fact", content, ...extra })).id;
  /** What Rehearsal writes: a candidate stamped `generated.by: rehearsal`. */
  const rehearsal = async (content: string, subject?: string) =>
    (
      await fabric.remember(
        { kind: "fact", content, ...(subject === undefined ? {} : { subject }) },
        { status: "candidate", generatedBy: "rehearsal" },
      )
    ).id;
  const status = async (id: string) => (await memory.get([id]))[0]?.metadata?.status as string | undefined;
  return { vectorStore, memory, ltm, fabric, port, note, rehearsal, status };
}
type Env = ReturnType<typeof setup>;

async function seedConcept(env: Env, claims: readonly (readonly [string, string])[]) {
  await env.port.applyConceptEdits(
    "project",
    [
      { op: "create_subject", subject: "payments", title: "Payments service", conceptType: "entity" },
      ...claims.map(([text, cite]) => ({ op: "add_claim" as const, subject: "payments", text, cites: [cite] })),
    ],
    { generatedBy: "consolidation" },
  );
  await env.port.settle("project", "payments");
  await env.port.refresh();
}

async function concept(env: Env) {
  const [record] = await env.port.concepts("project");
  assert.ok(record);
  return { record, doc: parseConceptBody(record.body, { allowUncited: true }) };
}

const textOf = (result: { content?: readonly unknown[] }): string => (result.content?.[0] as { text?: string } | undefined)?.text ?? "";
const tick = () => new Promise((resolve) => setTimeout(resolve, 3));
const plan = (env: Env, triggers: readonly ("co-read" | "accumulation" | "repair")[], minNotes = 3) =>
  planScope(env.port, "project", { triggers, minNotes, minCoReads: 2, declined: new Set() });

/** Record that these notes were read and used together in `turns` answering turns (what the lifecycle writes). */
async function coRead(env: Env, ids: readonly string[], turns: number) {
  for (const id of ids) {
    await env.memory.patchMetadata(id, (metadata) => {
      const parsed = parseMemoryNoteMetadata(metadata);
      assert.ok(parsed);
      const events = Array.from({ length: turns }, (_, turn) => ({ s: 1, t: turn + 1, with: ids.filter((other) => other !== id) }));
      return { ...metadata, fabric: encodeMemoryNoteMetadata({ ...parsed, coRead: events }) };
    });
  }
}

describe("the wiki reads verified evidence only (plan 222 Task 1)", () => {
  it("rehearsal_note_drives_triggers_only_after_verification", async () => {
    const env = setup();
    const anchor = await env.note("payments retries use exponential backoff", { subject: "payments" });
    await seedConcept(env, [["Retries use exponential backoff.", anchor]]);
    const written = [
      await env.rehearsal("payments refunds reuse the retry queue", "payments"),
      await env.rehearsal("payments pages the on-call after three failures", "payments"),
      await env.rehearsal("payments webhooks are signed with hmac", "payments"),
    ];
    await coRead(env, written.slice(0, 2), 2);

    // Candidates: no trigger fires, nothing binds, and no edit may cite one.
    assert.equal(await env.port.bindPending("project"), 1, "only the verified anchor binds; the candidates stay unbound");
    assert.deepEqual(await plan(env, ["co-read"]), [], "co-read counts verified notes only");
    assert.deepEqual(await plan(env, ["accumulation"]), [], "accumulation counts verified notes only");
    assert.deepEqual(
      (await env.port.pending("project", { subject: "payments" })).notes.map((view) => view.id),
      [anchor],
    );
    await assert.rejects(
      env.port.applyConceptEdits(
        "project",
        [{ op: "add_claim", subject: "payments", text: "Refunds reuse the retry queue.", cites: [written[0]!] }],
        { generatedBy: "consolidation" },
      ),
      /not a readable active note/,
    );

    // Verified by use: two distinct sessions use them (the lifecycle's default `verifyAfterSessions`).
    await env.fabric.recordUses("session-a", written);
    await env.fabric.recordUses("session-b", written);
    for (const id of written) assert.equal(await env.status(id), "verified", "use verified the Rehearsal note");

    assert.equal(await env.port.bindPending("project"), 3, "the verified notes bind by their topic key");
    const coReads = await plan(env, ["co-read"]);
    assert.deepEqual(
      coReads.map((item) => [item.subject, item.reasons]),
      [["payments", ["co-read"]]],
    );
    assert.deepEqual([...(coReads[0]?.noteIds ?? [])].sort(), written.slice(0, 2).sort());
    const accumulated = await plan(env, ["accumulation"]);
    assert.deepEqual(
      accumulated.map((item) => [item.subject, item.reasons]),
      [["payments", ["accumulation"]]],
    );
    assert.deepEqual([...(accumulated[0]?.noteIds ?? [])].sort(), [...written].sort());

    // Now citable; and forgetting it is a deletion the wiki reads (the repair trigger).
    await env.port.applyConceptEdits(
      "project",
      [{ op: "add_claim", subject: "payments", text: "Refunds reuse the retry queue.", cites: [written[0]!] }],
      { generatedBy: "consolidation" },
    );
    await env.memory.forget({ ids: [written[0]!] });
    const report = await env.port.refresh();
    assert.equal(report.removed, 1);
    assert.deepEqual(
      (await plan(env, ["repair"])).map((item) => item.reasons),
      [["repair"]],
    );
  });
});

describe("each LTM change reaches the claims (plan 222 Task 1)", () => {
  it("sleep_supersession_marks_citing_claim_for_repair", async () => {
    const env = setup("supersede");
    const older = await env.note("The payments database listens on port 5432", { key: "payments.db.port" });
    const kept = await env.note("payments inputs are validated with zod");
    await seedConcept(env, [
      ["The database listens on port 5432.", older],
      ["Inputs are validated with zod.", kept],
    ]);
    await tick();
    const newer = await env.note("The payments database listens on port 6543", { key: "payments.db.port" });
    const slept = await env.fabric.sleep({ jobs: ["conflicts"] });
    assert.equal(slept.jobs.conflicts?.detail?.superseded, 1);
    assert.equal(await env.status(older), "retired");

    // Before any reconcile, the read side already withholds the claim: a retired note is not delivered evidence.
    const search = createWikiSearchTool({ port: () => env.port, maxClaimsRendered: 8 });
    const before = textOf(await search.execute({ query: "payments database port" }, ctx));
    assert.equal(before.includes("5432"), false);

    // The lineage reconcile (open, or `wiki:consolidate`) marks it for repair: kept, stale, queued, not rendered.
    const report = await env.port.refresh({ lineage: true });
    assert.equal(report.stale, 1);
    assert.equal(report.removed, 0);
    const { record, doc } = await concept(env);
    assert.equal(doc.claims.length, 2, "the claim is kept for the curator to restate");
    assert.deepEqual(record.stale, [doc.claims[0]!.id]);
    assert.ok(record.dirty.includes("stale"));
    assert.deepEqual(
      (await plan(env, ["repair"])).map((item) => [item.subject, item.reasons]),
      [["payments", ["repair"]]],
    );
    const read = createWikiReadTool({ port: () => env.port, maxClaimsRendered: 8 });
    assert.equal(textOf(await read.execute({ subject: "payments" }, ctx)).includes("5432"), false);

    // Repaired (restated on the newer note): rendered again, nothing stale.
    await env.port.applyConceptEdits(
      "project",
      [{ op: "update_claim", subject: "payments", claimId: doc.claims[0]!.id, text: "The database listens on port 6543.", cites: [newer] }],
      { generatedBy: "consolidation" },
    );
    assert.deepEqual((await concept(env)).record.stale, []);
    assert.match(textOf(await search.execute({ query: "payments database port" }, ctx)), /6543/);
  });

  it("merge_repoints_citation_to_survivor", async () => {
    const env = setup();
    const one = await env.note("Deploys go out from the release branch every Friday afternoon");
    await tick();
    const two = await env.note("deploys go out from the release branch every friday afternoon");
    await seedConcept(env, [
      ["Deploys leave from the release branch.", one],
      ["Deploys go out on Friday afternoons.", two],
    ]);
    const slept = await env.fabric.sleep({ jobs: ["conflicts"] });
    assert.equal(slept.jobs.conflicts?.detail?.merged, 1);
    const [loser, survivor] = (await env.status(one)) === "archived" ? [one, two] : [two, one];
    assert.equal(await env.status(loser), "archived");
    const [survivorRow] = await env.memory.get([survivor]);
    assert.deepEqual([...(parseMemoryNoteMetadata(survivorRow?.metadata)?.mergedFrom ?? [])], [loser], "the survivor's lineage");
    assert.equal((await env.ltm.read("project", [loser]))[0]?.mergedInto, survivor, "the port shows the merge");

    const report = await env.port.refresh({ lineage: true });
    assert.equal(report.repointed, 1);
    assert.equal(report.stale + report.removed, 0);
    const { record, doc } = await concept(env);
    assert.deepEqual(
      doc.claims.map((claim) => claim.cites),
      [[survivor], [survivor]],
    );
    assert.deepEqual(record.stale, []);
    // Deterministic: a second reconcile finds nothing left to move.
    assert.equal((await env.port.refresh({ lineage: true })).repointed, 0);
  });

  it("archived_evidence_marked_in_reads", async () => {
    const env = setup();
    const a = await env.note("payments retries use exponential backoff");
    const b = await env.note("payments inputs are validated with zod");
    await seedConcept(env, [
      ["Retries use exponential backoff.", a],
      ["Inputs are validated with zod.", b],
    ]);
    // What the lifecycle's archive writes (Sleep's forget job, by the archive rule): status and `archivedAt`.
    await env.memory.patchMetadata(a, (metadata) => {
      const parsed = parseMemoryNoteMetadata(metadata);
      assert.ok(parsed);
      return {
        ...metadata,
        status: "archived",
        fabric: encodeMemoryNoteMetadata({ ...parsed, archivedAt: new Date().toISOString(), archivedFrom: "verified" }),
      };
    });
    const report = await env.port.refresh({ lineage: true });
    assert.deepEqual([report.removed, report.stale, report.repointed], [0, 0, 0], "an archive changes no claim");
    assert.deepEqual((await concept(env)).record.stale, []);

    const search = textOf(
      await createWikiSearchTool({ port: () => env.port, maxClaimsRendered: 8 }).execute({ query: "payments retries backoff zod" }, ctx),
    );
    assert.match(search, new RegExp(`exponential backoff\\. \\${ARCHIVED_EVIDENCE_LABEL.slice(0, -1)}\\]`));
    assert.match(search, /validated with zod\. ←/, "a claim on live evidence is not marked");
    const read = textOf(await createWikiReadTool({ port: () => env.port, maxClaimsRendered: 8 }).execute({ subject: "payments" }, ctx));
    assert.ok(read.includes(`Retries use exponential backoff. ${ARCHIVED_EVIDENCE_LABEL}`));
    assert.equal(read.includes(`zod. ${ARCHIVED_EVIDENCE_LABEL}`), false);
  });

  it("forget_retracts_claim_without_model_call", async () => {
    const env = setup();
    const a = await env.note("payments retries use exponential backoff");
    const b = await env.note("payments inputs are validated with zod");
    const c = await env.note("payments refunds reuse the retry queue");
    await seedConcept(env, [
      ["Retries use exponential backoff.", a],
      ["Inputs are validated with zod.", b],
      ["Refunds reuse the retry queue.", c],
    ]);
    await env.memory.forget({ ids: [a] });
    await env.memory.setConsent(b, { source: "user", scope: "thread", visible: false });
    // A pass whose curator would fail on any call: the retractions happen before planning, with no model call, and
    // planning nothing (`scopes: ["user"]` has no memory here) leaves the curator unasked.
    const pass = await runWikiPass({
      port: env.port,
      client: () => noModel,
      config: {
        minNotes: 5,
        minCoReads: 2,
        maxSubjectsPerPass: 8,
        maxClaimsPerConcept: 40,
        limits: resolveMemoryWorkerLimits(),
      },
      trigger: "manual",
      declined: new Set(),
      lease: createWikiLease(),
      scopes: ["user"],
    });
    assert.equal(pass.modelCalls, 0);
    assert.equal(pass.reconciled.removed, 2, "the forgotten and the revoked note's claims are retracted");
    assert.deepEqual(
      (await concept(env)).doc.claims.map((claim) => claim.text),
      ["Refunds reuse the retry queue."],
    );
  });
});

describe("scheduling (plan 222 Task 1)", () => {
  it("wiki_consolidate_accepts_scopes_and_max_subjects_and_refuses_others", async () => {
    const agent = await createAgent({
      id: "wiki-schedule",
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider([[providerTextDelta("ok"), providerDone()]]),
        wiki({ store: "memory", consolidate: { minIntervalTurns: 1_000 } }),
      ],
    });
    try {
      const ran = (await agent.commands.run("wiki:consolidate", { scopes: ["project"], maxSubjects: 2 })) as {
        due?: number;
        scopes?: string[];
        reconciled?: { removed: number };
        text: string;
      };
      assert.deepEqual(ran.scopes, ["project"]);
      assert.equal(ran.reconciled?.removed, 0);
      await assert.rejects(agent.commands.run("wiki:consolidate", { scopes: ["team"] }));
      await assert.rejects(agent.commands.run("wiki:consolidate", { maxSubjects: 0 }));
      await assert.rejects(agent.commands.run("wiki:consolidate", { every: "night" }));
    } finally {
      await agent.dispose();
    }
  });
});
