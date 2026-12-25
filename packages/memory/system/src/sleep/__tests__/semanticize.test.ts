/**
 * Plan 221 Task 4: Sleep's `semanticize` job — a claim that recurs across episodes from more than one session becomes a
 * candidate semantic note through Rehearsal's write gate, citing its episodes; a single episode, one session, or the
 * wrong scope never does.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ModelClient } from "@arnilo/prism";
import { createMemoryVectorStore, type Memory } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory } from "../../ltm/create.js";
import { probationEligible } from "../../ltm/delivery/probation.js";
import { EVIDENCE_RELATION } from "../../ltm/lessons.js";
import { exportedRecords } from "../../ltm/lifecycle/index.js";
import { createMemory } from "../../ltm/memory.js";
import { type MemoryEpisode, parseMemoryNoteMetadata } from "../../ltm/types.js";

/** A model that answers each call from `reply` and records the prompts it saw; any other call fails the test. */
function fakeModel(reply: (prompt: string, call: number) => unknown) {
  const prompts: string[] = [];
  const client: ModelClient = {
    model: { provider: "fake", model: "sleep" } as unknown as ModelClient["model"],
    async *generate(request) {
      const user = request.messages.find((message) => message.role === "user");
      prompts.push(user?.content.map((block) => ("text" in block ? block.text : "")).join("") ?? "");
      const answer = reply(prompts.at(-1) ?? "", prompts.length);
      if (answer === undefined) throw new Error("unexpected model call");
      yield { type: "content_delta", content: { type: "text", text: JSON.stringify(answer) } };
      yield { type: "done", usage: { inputTokens: 200, outputTokens: 40 } };
    },
  };
  return { client, prompts };
}

const NO_CALL = () => undefined;

function memoryFor(resourceId: string, store: ReturnType<typeof createMemoryVectorStore>): Memory {
  return createMemory({ tenantId: "t", resourceId, threadId: "default", vectorStore: store });
}

function setup(reply: (prompt: string, call: number) => unknown = NO_CALL, options: { readonly userScope?: boolean } = {}) {
  const store = createMemoryVectorStore();
  const project = memoryFor("projects/demo", store);
  const user = memoryFor("user", store);
  const model = fakeModel(reply);
  const fabric = createLongTermMemory({
    memory: project,
    vectorStore: store,
    consolidate: false,
    clock: () => 0,
    ...(options.userScope
      ? {
          scopes: [
            { level: "project" as const, memory: project },
            { level: "user" as const, memory: user },
          ],
        }
      : {}),
    sleep: { client: () => model.client },
  });
  return { fabric, project, user, model };
}

let minute = 0;
/** One stored episode of `session`; distinct times so seeds keep their order. */
async function episode(
  fabric: ReturnType<typeof createLongTermMemory>,
  session: string,
  title: string,
  narrative: string,
  options: { readonly files?: readonly string[]; readonly scope?: "project" | "user" } = {},
) {
  minute += 1;
  const at = new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString();
  const fields: MemoryEpisode = {
    title,
    startedAt: at,
    endedAt: at,
    outcome: "done",
    ...(options.files === undefined ? {} : { files: options.files }),
  };
  const note = await fabric.remember(
    { kind: "episode", content: narrative, session, episode: fields, ...(options.scope === undefined ? {} : { scope: options.scope }) },
    { sessionId: session, generatedBy: "rehearsal", status: "candidate" },
  );
  await new Promise((resolve) => setTimeout(resolve, 3));
  return note;
}

/** Three episodes, two sessions, one recurring claim about the staging deploy. */
async function recurringDeploy(fabric: ReturnType<typeof createLongTermMemory>, scope?: "project" | "user") {
  const files = ["deploy/staging.yaml"];
  const options = { files, ...(scope === undefined ? {} : { scope }) };
  return [
    await episode(
      fabric,
      "s1",
      "Staging deploy fix",
      "Staging deploys use blue green slots; the release swapped slots after health checks passed.",
      options,
    ),
    await episode(fabric, "s1", "Staging rollback", "Rolled back staging by swapping the blue green slots again.", options),
    await episode(
      fabric,
      "s2",
      "Staging deploy again",
      "Staging deploys use blue green slots, so the new build went to the idle slot.",
      options,
    ),
  ];
}

const DEPLOY_NOTE = {
  kind: "fact",
  text: "Staging deploys use blue green slots",
  cites: ["E1", "E2", "E3"],
  key: "staging.deploy",
  cues: { entities: ["deploy/staging.yaml"], questions: ["How do staging deploys work?"] },
};

async function sleepNotes(memory: Memory) {
  const notes = [];
  for await (const record of exportedRecords(memory)) {
    const metadata = parseMemoryNoteMetadata(record.metadata);
    if (metadata?.generated?.by === "sleep") notes.push({ record, metadata });
  }
  return notes;
}

describe("Sleep semanticize job (plan 221 Task 4)", () => {
  it("recurring_claim_across_episodes_becomes_candidate_fact", async () => {
    const { fabric, project, model } = setup(() => ({ notes: [DEPLOY_NOTE] }));
    const episodes = await recurringDeploy(fabric);
    const before = await project.get(episodes.map((note) => note.id));

    const report = await fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(report.calls, 1);
    assert.equal(report.jobs.semanticize?.written, 1);
    assert.deepEqual(report.jobs.semanticize?.detail, { clusters: 1, notes: 1, none: 0, unsupported: 0, refused: 0, refusedBy: {} });
    // The model sees the episodes and which share a session, never a session id.
    assert.match(String(model.prompts[0]), /E1 \([^)]*session S1\)/);
    assert.match(String(model.prompts[0]), /E\d \([^)]*session S2\)/);
    assert.doesNotMatch(String(model.prompts[0]), /\bs1\b|\bs2\b/);

    const [written, ...extra] = await sleepNotes(project);
    assert.equal(extra.length, 0);
    assert.ok(written);
    assert.equal(written.metadata.kind, "fact");
    assert.equal(written.record.metadata?.status, "candidate");
    assert.equal(written.record.text, "Staging deploys use blue green slots");
    assert.equal(written.metadata.key, "staging.deploy");
    assert.deepEqual(written.metadata.cues?.entities, ["deploy/staging.yaml"]);
    // It cites its episodes as evidence, and belongs to no session.
    assert.deepEqual(
      (written.metadata.links ?? [])
        .filter((link) => link.relation === EVIDENCE_RELATION)
        .map((link) => link.id)
        .sort(),
      episodes.map((note) => note.id).sort(),
    );
    assert.equal(written.metadata.generated?.session, undefined);

    // Episodes stay as they were (I8).
    assert.deepEqual(await project.get(episodes.map((note) => note.id)), before);

    // Sleep's candidate may earn trust on probation, like Rehearsal's.
    const recall = await fabric.recall("staging deploys blue green slots", { kinds: ["fact"] });
    const hit = recall.hits.find((note) => note.id === written.record.id);
    assert.ok(hit, "the written fact is recallable");
    assert.equal(hit.generated?.by, "sleep");
    assert.ok(probationEligible({ ...hit, termShare: 1 }));

    // The next sleep reads its own write and asks nothing: the seed is cited.
    const again = await fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(again.calls, 0);
  });

  it("single_episode_claim_not_semanticized", async () => {
    // One episode, and three episodes of one session: no cluster qualifies, so no call is made.
    const lone = setup(NO_CALL);
    await episode(lone.fabric, "s1", "Cache warmup", "The cache warms from the nightly snapshot.");
    await episode(lone.fabric, "s2", "Docs typo", "Fixed a typo in the contributing guide.");
    let report = await lone.fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(report.calls, 0);

    const oneSession = setup(NO_CALL);
    for (const title of ["Lint run", "Lint again", "Lint third"])
      await episode(oneSession.fabric, "s1", title, "The lint step runs biome over the changed files.", { files: ["biome.json"] });
    report = await oneSession.fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(report.calls, 0);

    // A cluster that qualifies, but the model cites too little support: nothing is written.
    const thin = setup(() => ({ notes: [{ ...DEPLOY_NOTE, cites: ["E1", "E2"] }] }));
    await recurringDeploy(thin.fabric);
    report = await thin.fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(report.calls, 1);
    assert.equal(report.jobs.semanticize?.written, 0);
    assert.equal(report.jobs.semanticize?.detail?.unsupported, 1);
    assert.equal((await sleepNotes(thin.project)).length, 0);

    // A claim the episodes never state fails Rehearsal's grounding gate.
    const invented = setup(() => ({ notes: [{ ...DEPLOY_NOTE, text: "Production deploys need two approvals" }] }));
    await recurringDeploy(invented.fabric);
    report = await invented.fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(report.jobs.semanticize?.detail?.refused, 1);
    // The gate's reason is counted, never the note's text (plan 221 Task 7 follow-up).
    assert.deepEqual(report.jobs.semanticize?.detail?.refusedBy, { ungrounded: 1 });
    assert.equal((await sleepNotes(invented.project)).length, 0);
  });

  it("semanticized_fact_respects_episode_scope", async () => {
    // Project episodes: the note lands in the project, never in the user scope, whatever the model would like.
    const projectRun = setup(() => ({ notes: [{ ...DEPLOY_NOTE, scope: "user" }] }), { userScope: true });
    await recurringDeploy(projectRun.fabric);
    let report = await projectRun.fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(report.jobs.semanticize?.written, 1);
    const [projectNote] = await sleepNotes(projectRun.project);
    assert.ok(projectNote);
    assert.equal(projectNote.metadata.scope ?? "project", "project");
    assert.equal((await sleepNotes(projectRun.user)).length, 0);

    // User-scope episodes yield a user-scope note.
    const userRun = setup(() => ({ notes: [DEPLOY_NOTE] }), { userScope: true });
    await recurringDeploy(userRun.fabric, "user");
    report = await userRun.fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(report.jobs.semanticize?.written, 1);
    assert.equal((await sleepNotes(userRun.project)).length, 0);
    const [userNote] = await sleepNotes(userRun.user);
    assert.ok(userNote);
    assert.equal(userNote.metadata.scope, "user");
  });

  it("budget_stop_resumes_without_asking_a_cluster_again", async () => {
    const { fabric, model } = setup(() => ({ notes: [] }));
    await recurringDeploy(fabric);
    for (const [session, title] of [
      ["s3", "Queue retries"],
      ["s3", "Queue retries again"],
      ["s4", "Queue retry limit"],
    ] as const)
      await episode(fabric, session, title, "The billing queue worker retries failed invoices five times with backoff.", {
        files: ["workers/billing-queue.ts"],
      });

    const first = await fabric.sleep({ jobs: ["semanticize"], maxModelCalls: 1 });
    assert.equal(first.calls, 1);
    assert.equal(first.stoppedBy, "maxModelCalls");
    assert.match(String(model.prompts[0]), /blue green/);

    // The next sleep picks up at the cluster the budget stopped before.
    const second = await fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(second.calls, 1);
    assert.match(String(model.prompts[1]), /billing queue/);
    assert.doesNotMatch(String(model.prompts[1]), /blue green/);
    assert.equal((await fabric.sleep({ jobs: ["semanticize"] })).calls, 0);
  });

  it("sleep_calls_carry_a_session_id_and_a_failed_model_is_named", async () => {
    // A provider that requires session correlation (OpenCode Go) refuses a call without it.
    const seen: unknown[] = [];
    let fail = false;
    const client: ModelClient = {
      model: { provider: "fake", model: "sleep" } as unknown as ModelClient["model"],
      async *generate(request) {
        seen.push(request.options?.sessionId);
        if (fail) throw new Error("provider down");
        yield { type: "content_delta", content: { type: "text", text: '{"notes":[]}' } };
        yield { type: "done", usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const store = createMemoryVectorStore();
    const fabric = createLongTermMemory({
      memory: memoryFor("projects/demo", store),
      vectorStore: store,
      consolidate: false,
      clock: () => 0,
      sleep: { client: () => client },
    });
    for (const session of ["s1", "s2", "s3"]) await episode(fabric, session, "Billing queue", "The billing queue worker retries invoices.");
    fail = true;
    const failed = await fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(failed.stoppedBy, "model_failed");
    fail = false;
    const slept = await fabric.sleep({ jobs: ["semanticize"] });
    assert.equal(slept.stoppedBy, undefined);
    assert.equal(slept.calls, 1);
    assert.equal(seen.length, 2);
    for (const id of seen) assert.match(String(id), /^memory\.sleep:/);
  });
});
