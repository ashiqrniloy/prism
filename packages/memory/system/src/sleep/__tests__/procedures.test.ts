/**
 * Plan 221 Task 5: Sleep's `procedures` job — a way of doing a task that repeats across successful episodes from more
 * than one session becomes a candidate procedure citing its episodes; an existing procedure of the same subject is
 * superseded with lineage; one success, one session, a failed episode or a protected note never yields a write.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ModelClient } from "@arnilo/prism";
import { createMemoryVectorStore, type Memory } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory } from "../../ltm/create.js";
import { fixProcedureKey } from "../../ltm/fix-procedures.js";
import { EVIDENCE_RELATION } from "../../ltm/lessons.js";
import { exportedRecords } from "../../ltm/lifecycle/index.js";
import { createMemory } from "../../ltm/memory.js";
import { type MemoryEpisode, parseMemoryNoteMetadata } from "../../ltm/types.js";
import { declinesProcedure, parseProcedure, proceduresPrompt } from "../procedures-prompt.js";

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
      yield { type: "done", usage: { inputTokens: 300, outputTokens: 60 } };
    },
  };
  return { client, prompts };
}

const NO_CALL = () => undefined;

function setup(reply: (prompt: string, call: number) => unknown = NO_CALL) {
  const store = createMemoryVectorStore();
  const project: Memory = createMemory({ tenantId: "t", resourceId: "projects/demo", threadId: "default", vectorStore: store });
  const model = fakeModel(reply);
  const fabric = createLongTermMemory({
    memory: project,
    vectorStore: store,
    consolidate: false,
    clock: () => 0,
    sleep: { client: () => model.client },
  });
  return { fabric, project, model };
}

let minute = 0;
async function episode(
  fabric: ReturnType<typeof createLongTermMemory>,
  session: string,
  title: string,
  narrative: string,
  options: { readonly outcome?: MemoryEpisode["outcome"]; readonly files?: readonly string[]; readonly failures?: readonly string[] } = {},
) {
  minute += 1;
  const at = new Date(Date.UTC(2026, 11, 2, 9, minute)).toISOString();
  const note = await fabric.remember(
    {
      kind: "episode",
      content: narrative,
      session,
      episode: { title, startedAt: at, endedAt: at, outcome: options.outcome ?? "done", files: options.files ?? ["scripts/release.mjs"] },
      ...(options.failures === undefined ? {} : { tags: options.failures.map((signature) => `failure:${signature}`) }),
    },
    { sessionId: session, generatedBy: "rehearsal", status: "candidate" },
  );
  await new Promise((resolve) => setTimeout(resolve, 3));
  return note;
}

const RELEASE = "Released the web app: run the build, tagged the release, then published the package.";

async function releases(fabric: ReturnType<typeof createLongTermMemory>, failures?: readonly string[]) {
  return [
    await episode(fabric, "s1", "Release the web app", RELEASE, failures === undefined ? {} : { failures }),
    await episode(fabric, "s1", "Release again", RELEASE, failures === undefined ? {} : { failures }),
    await episode(fabric, "s2", "Release the web app", RELEASE, failures === undefined ? {} : { failures }),
  ];
}

const PROCEDURE = {
  text: "Release the web app",
  when: { task: "release" },
  steps: ["Run the build", "Tag the release", "Publish the package"],
  cites: ["E1", "E2", "E3"],
};

async function procedures(memory: Memory) {
  const notes = [];
  for await (const record of exportedRecords(memory)) {
    const metadata = parseMemoryNoteMetadata(record.metadata);
    if (metadata?.kind === "procedure") notes.push({ record, metadata });
  }
  return notes;
}

describe("Sleep procedures job (plan 221 Task 5)", () => {
  it("three_successful_episodes_yield_a_cited_procedure", async () => {
    const { fabric, project, model } = setup(() => ({ procedure: PROCEDURE }));
    const episodes = await releases(fabric);
    const before = await project.get(episodes.map((note) => note.id));

    const report = await fabric.sleep({ jobs: ["procedures"] });
    assert.equal(report.calls, 1);
    assert.equal(report.jobs.procedures?.written, 1);
    assert.deepEqual(report.jobs.procedures?.detail, {
      clusters: 1,
      procedures: 1,
      superseded: 0,
      none: 0,
      malformed: 0,
      unsupported: 0,
      refused: 0,
      kept: 0,
      refusedBy: {},
    });
    assert.match(String(model.prompts[0]), /E1 \([^)]*session S1\)/);
    assert.doesNotMatch(String(model.prompts[0]), /\bs1\b|\bs2\b/);

    const [written, ...extra] = await procedures(project);
    assert.equal(extra.length, 0);
    assert.ok(written);
    assert.equal(written.record.metadata?.status, "candidate");
    assert.equal(written.metadata.generated?.by, "sleep");
    assert.deepEqual(written.metadata.procedure?.when, { task: "release" });
    assert.deepEqual(written.metadata.procedure?.steps, PROCEDURE.steps);
    assert.match(written.record.text, /^Release the web app\n1\. Run the build/);
    assert.deepEqual(
      (written.metadata.links ?? [])
        .filter((link) => link.relation === EVIDENCE_RELATION)
        .map((link) => link.id)
        .sort(),
      episodes.map((note) => note.id).sort(),
    );
    // Episodes stay as they were (I8), and the next sleep asks nothing: the seed is cited.
    assert.deepEqual(await project.get(episodes.map((note) => note.id)), before);
    assert.equal((await fabric.sleep({ jobs: ["procedures"] })).calls, 0);
  });

  it("one_session_one_success_or_failed_episodes_yield_nothing", async () => {
    const oneSession = setup(NO_CALL);
    for (const title of ["Release one", "Release two", "Release three"]) await episode(oneSession.fabric, "s1", title, RELEASE);
    assert.equal((await oneSession.fabric.sleep({ jobs: ["procedures"] })).calls, 0);

    const failed = setup(NO_CALL);
    await episode(failed.fabric, "s1", "Release the web app", RELEASE, { outcome: "abandoned" });
    await episode(failed.fabric, "s1", "Release again", RELEASE, { outcome: "partial" });
    await episode(failed.fabric, "s2", "Release the web app", RELEASE);
    assert.equal((await failed.fabric.sleep({ jobs: ["procedures"] })).calls, 0);

    // A cluster that qualifies, but the model cites too little support: nothing is written.
    const thin = setup(() => ({ procedure: { ...PROCEDURE, cites: ["E1", "E2"] } }));
    await releases(thin.fabric);
    const report = await thin.fabric.sleep({ jobs: ["procedures"] });
    assert.equal(report.jobs.procedures?.detail?.unsupported, 1);
    assert.equal((await procedures(thin.project)).length, 0);

    // Steps the episodes never show fail Rehearsal's grounding gate.
    const invented = setup(() => ({ procedure: { ...PROCEDURE, steps: ["Email the security team for approval"] } }));
    await releases(invented.fabric);
    const refused = (await invented.fabric.sleep({ jobs: ["procedures"] })).jobs.procedures?.detail;
    assert.equal(refused?.refused, 1);
    assert.deepEqual(refused?.refusedBy, { ungrounded: 1 });
    assert.equal((await procedures(invented.project)).length, 0);
  });

  it("existing_procedure_superseded_with_lineage", async () => {
    const { fabric, project, model } = setup(() => ({ procedure: PROCEDURE }));
    const episodes = await releases(fabric);
    const old = await fabric.remember(
      {
        kind: "procedure",
        content: "Release the web app",
        when: { task: "release" },
        steps: ["Run the build"],
        evidence: [String(episodes[0]?.id)],
      },
      { generatedBy: "agent", status: "candidate" },
    );

    const report = await fabric.sleep({ jobs: ["procedures"] });
    assert.equal(report.jobs.procedures?.written, 1);
    assert.equal(report.jobs.procedures?.detail?.superseded, 1);
    // The stored procedure was shown to the model.
    assert.match(String(model.prompts[0]), /P1 \(when: task "release"\)/);

    const all = await procedures(project);
    const prior = all.find((note) => note.record.id === old.id);
    const next = all.find((note) => note.record.id !== old.id);
    assert.ok(prior && next);
    assert.equal(prior.record.metadata?.status, "retired");
    assert.ok(prior.metadata.validTo !== undefined);
    assert.equal(next.metadata.supersedes, old.id);
    assert.equal(next.metadata.generated?.by, "sleep");
  });

  it("human_written_procedure_is_kept", async () => {
    const { fabric, project } = setup(() => ({ procedure: PROCEDURE }));
    const episodes = await releases(fabric);
    const human = await fabric.remember(
      {
        kind: "procedure",
        content: "Release the web app",
        when: { task: "release" },
        steps: ["Run the build"],
        evidence: [String(episodes[0]?.id)],
      },
      { generatedBy: "human" },
    );
    const report = await fabric.sleep({ jobs: ["procedures"] });
    assert.equal(report.jobs.procedures?.written, 0);
    assert.equal(report.jobs.procedures?.detail?.kept, 1);
    const all = await procedures(project);
    assert.deepEqual(
      all.map((note) => note.record.id),
      [human.id],
    );
    assert.notEqual(all[0]?.record.metadata?.status, "retired");
  });

  it("shared_failure_takes_the_fix_key_and_replaces_the_deterministic_fix", async () => {
    const signature = "abcdef012345";
    const { fabric, project } = setup(() => ({ procedure: PROCEDURE }));
    const episodes = await releases(fabric, [signature]);
    // The deterministic writer's candidate for that failure (plan 220.1 Task 12.5).
    const fix = await fabric.remember(
      {
        kind: "procedure",
        content: "When the release build fails",
        when: { tool: "bash" },
        steps: ["Run the build"],
        key: fixProcedureKey(signature),
        evidence: [String(episodes[0]?.id)],
      },
      { generatedBy: "host", status: "candidate" },
    );
    const report = await fabric.sleep({ jobs: ["procedures"] });
    assert.equal(report.jobs.procedures?.written, 1);
    const current = (await procedures(project)).filter((note) => note.record.metadata?.status !== "retired");
    assert.equal(current.length, 1);
    assert.equal(current[0]?.metadata.key, fixProcedureKey(signature));
    assert.equal(current[0]?.metadata.supersedes, fix.id);
  });
});

describe("procedures prompt (plan 221 Task 5)", () => {
  it("parses_one_procedure_through_the_shared_validator", () => {
    const sizes = { episodes: 3, procedures: 1 };
    assert.deepEqual(parseProcedure(JSON.stringify({ procedure: { ...PROCEDURE, replaces: "P1", key: "release" } }), sizes), {
      text: "Release the web app",
      when: { task: "release" },
      steps: PROCEDURE.steps,
      episodes: [0, 1, 2],
      replaces: 0,
      key: "release",
    });
    assert.equal(parseProcedure('{"procedure":null}', sizes), undefined);
    // No when, a citation outside the cluster, a label outside the stored procedures, an unbounded glob: dropped.
    assert.equal(parseProcedure(JSON.stringify({ procedure: { ...PROCEDURE, when: undefined } }), sizes), undefined);
    assert.equal(parseProcedure(JSON.stringify({ procedure: { ...PROCEDURE, cites: ["E4"] } }), sizes), undefined);
    assert.equal(parseProcedure(JSON.stringify({ procedure: { ...PROCEDURE, replaces: "P2" } }), sizes), undefined);
    assert.equal(parseProcedure(JSON.stringify({ procedure: { ...PROCEDURE, when: { paths: ["/etc/*"] } } }), sizes), undefined);
    assert.equal(parseProcedure("not json", sizes), undefined);
    // Plan 223 Task 0.6: an empty optional list is absent (Nemotron 3 Super fills every field), not a reason to drop the proposal.
    const filled = { ...PROCEDURE, when: { ...PROCEDURE.when, paths: [] }, preconditions: [] };
    const parsed = parseProcedure(JSON.stringify({ procedure: filled }), sizes);
    assert.equal(parsed?.text, PROCEDURE.text);
    assert.equal(parsed?.preconditions, undefined);
    assert.equal(parsed?.when.paths, undefined);
    assert.equal(
      parseProcedure(JSON.stringify({ procedure: { ...PROCEDURE, when: { paths: [] } } }), sizes),
      undefined,
      "an empty when stays refused",
    );
    assert.equal(declinesProcedure('{"procedure":null}'), true);
    assert.equal(declinesProcedure("not json"), false, "a malformed reply is not a decline");
  });

  it("prompt_shows_sessions_by_label_and_stored_procedures", () => {
    const prompt = proceduresPrompt(
      {
        episodes: [{ date: "2026-12-02", session: "S1", title: "Release", text: RELEASE, files: ["scripts/release.mjs"] }],
        procedures: [{ text: "Release the web app", when: { task: "release", paths: ["scripts/**"] } }],
      },
      3,
    );
    assert.match(prompt, /at least 3 episodes from at least 2 sessions/);
    assert.match(prompt, /E1 \(2026-12-02, session S1\): Release/);
    assert.match(prompt, /P1 \(when: task "release"; paths scripts\/\*\*\): Release the web app/);
  });
});
