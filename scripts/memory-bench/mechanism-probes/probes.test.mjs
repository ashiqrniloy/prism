/** Plan 210 Task 2: the probe harness classifies seeded mechanisms correctly, deterministically and without text. */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { armDigest, digest, fabricAgent, packages, probeRow, verdict, withProbeEnv, withTempRoot } from "./harness.mjs";
import { coverageProblems } from "./report.mjs";
import { GROUPS, ledgerRows, loadProbes, MEMORY_MODEL_GROUPS, MEMORY_MODEL_PROBE_ROWS, runProbes } from "./run.mjs";

const ROOT = join(import.meta.dir, "../../..");

/** A host package whose hook acts only on a trigger word; `counter.n` counts its actions. */
async function seededMechanism({ trigger, mutate }) {
  const { prism } = await packages();
  const counter = { n: 0 };
  const pkg = prism.definePackage({
    name: "@probe/seeded",
    version: "0.0.0",
    requires: { api: 2 },
    setup(api) {
      api.hooks.on("context.build", (draft) => {
        const last = draft.messages?.at(-1);
        const text = JSON.stringify(last?.content ?? "");
        if (trigger !== undefined && !text.includes(trigger)) return draft;
        counter.n++;
        return mutate
          ? { ...draft, messages: [...draft.messages, { role: "user", content: [{ type: "text", text: "seeded note" }] }] }
          : draft;
      });
    },
  })();
  return { pkg, counter };
}

async function seededProbe(options) {
  return withProbeEnv(() =>
    withTempRoot(async (root) => {
      const on = await seededMechanism(options);
      // The seeded package is installed in the on arm only; everything else is identical.
      const arms = {};
      for (const [name, pkg] of [
        ["on", on.pkg],
        ["off", undefined],
      ]) {
        const h = await fabricAgent(join(root, `seeded-${name}`), { config: { rules: false }, extraPackages: pkg ? [pkg] : [] });
        try {
          await h.run("probe", "a turn without the trigger");
          arms[name] = armDigest(h);
        } finally {
          await h.close();
        }
      }
      return probeRow("seeded", {
        property: "seeded mechanism",
        fires: on.counter.n,
        reaches: arms.on !== arms.off,
        correct: true,
        on: arms.on,
        off: arms.off,
      });
    }),
  );
}

test("probe_detects_a_seeded_never_firing_mechanism", async () => {
  // The hook waits for a word the scenario never sends: it never runs.
  const row = await seededProbe({ trigger: "xyzzy-never-sent", mutate: true });
  assert.equal(row.fires, 0);
  assert.equal(row.verdict, "never-fires");
  assert.equal(
    verdict({ fires: false, reaches: true, correct: true }),
    "never-fires",
    "a mechanism that never ran cannot be credited with a difference",
  );
});

test("probe_detects_a_seeded_no_effect_mechanism", async () => {
  // The hook runs on every build but returns the draft unchanged: the request bytes are identical.
  const row = await seededProbe({ mutate: false });
  assert.ok(row.fires > 0, "the mechanism ran");
  assert.equal(row.reaches, false, "the agent received byte-identical requests");
  assert.equal(row.verdict, "no-effect");
  // The same harness, with a mutating hook, sees the difference.
  const reached = await seededProbe({ mutate: true });
  assert.equal(reached.verdict, "works");
});

test("probes_deterministic_and_text_free", async () => {
  const ids = [
    "lifecycle.verification",
    "retrieval.strength-priors",
    "delivery.passive-tail",
    "recall.expansion",
    "om.observer",
    "ontology.trigger.co-read",
  ];
  const probes = (await loadProbes()).filter((probe) => ids.includes(probe.id));
  assert.equal(probes.length, ids.length);
  const strip = (rows) => rows.map(({ ms: _ms, ...row }) => row);
  const first = strip((await runProbes(probes)).rows);
  const second = strip((await runProbes(probes)).rows);
  assert.deepEqual(first, second, "two runs give the same rows, hashes included");
  const text = JSON.stringify(first);
  for (const fixture of ["frankfurt", "orchard", "lisbon", "standup", "my mom visits", "Ada"])
    assert.ok(!text.includes(fixture), `no fixture text: ${fixture}`);
  assert.ok(!/\b[0-9a-f]{12}\b/.test(text.replace(/"[a-zA-Z]*Sha256":"[0-9a-f]{64}"/g, "")), "no note id leaves a probe");
  assert.equal(digest({ a: "x 0123456789ab" }), digest({ a: "x ba9876543210" }), "run-local ids are canonicalised before hashing");
});

test("every_ledger_candidate_has_exactly_one_probe", async () => {
  const probes = await loadProbes(GROUPS);
  const { candidates, known } = await ledgerRows();
  assert.deepEqual(coverageProblems(probes, candidates, known), []);
  // A row a memory-model probe covers names a probe that exists (plan 219.2 Task 23.1).
  const memoryModel = new Set((await loadProbes(MEMORY_MODEL_GROUPS)).map((probe) => probe.id));
  for (const [row, probe] of Object.entries(MEMORY_MODEL_PROBE_ROWS)) {
    assert.ok(known.includes(row), `ledger row: ${row}`);
    if (probe !== null) assert.ok(memoryModel.has(probe), `${row} -> ${probe}`);
  }
  assert.deepEqual(coverageProblems([...probes, probes[0]], candidates, known), [`probe reported twice: ${probes[0].id}`]);
  assert.deepEqual(coverageProblems(probes.slice(1), candidates, known).length, candidates.includes(probes[0].id) ? 1 : 0);
  // A Task 3.1 variant probe hangs off a known row; one on an unknown row is a problem.
  assert.deepEqual(coverageProblems([...probes, { id: "delivery.directory#x" }], candidates, known), []);
  assert.deepEqual(coverageProblems([...probes, { id: "no.such#x" }], candidates, known), [
    "probe for a row the ledger does not have: no.such#x",
  ]);
});

test("committed_mechanisms_evidence_has_no_problems_and_covers_the_candidates", async () => {
  const path = join(ROOT, "docs/_evidence/memory-bench/210/mechanisms.json");
  assert.ok(existsSync(path), "run.mjs --out writes the evidence");
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(report.problems, []);
  const { candidates } = await ledgerRows();
  for (const id of candidates)
    assert.ok(
      report.probes.some((row) => row.id === id),
      `probed: ${id}`,
    );
  for (const row of report.probes) assert.ok(["works", "never-fires", "no-effect", "wrong-effect"].includes(row.verdict));
  assert.ok(report.durationSeconds <= 1800, "offline probes finish in 30 minutes");
});

/** Plan 217 Task 5: the long-session fixture and the STM probes. */
const STM_PROBE_IDS = [
  "stm.outcome",
  "stm.recall-verbatim",
  "stm.scope-blind",
  "stm.habituation",
  "stm.boundaries",
  "stm.oversized-tail",
  "stm.no-session-copy",
  "stm.cost",
];

test("long_session_fixture_is_hashed_and_has_its_shape", async () => {
  const { loadLongSessionFixture, longSessionHashes } = await import("../long-session.mjs");
  const fixture = loadLongSessionFixture();
  assert.deepEqual(fixture.hashes, longSessionHashes(), "index.json pins both files");
  assert.ok(fixture.tasks.length >= 6, "at least 6 tasks");
  assert.ok(fixture.messageEntries >= 200, "at least 200 entries");
  const kinds = new Set(fixture.events.map((event) => event.kind));
  for (const kind of ["request", "statement", "action", "result", "change", "decision", "error", "outcome"])
    assert.ok(kinds.has(kind), kind);
  assert.ok(
    fixture.plan.split("\n").filter((line) => /Depends on/.test(line)).length >= 2,
    "a plan whose later steps depend on earlier ones",
  );
  assert.ok(fixture.related.length >= 2, "related task pairs");
  assert.ok(fixture.calls.get("c209").output.length > 16_384, "a large tool result");
  assert.ok(
    fixture.events.some((event) => event.kind === "statement" && /preference/.test(event.description)),
    "a preference stated once",
  );
  assert.equal(fixture.expected.superseded.length, 1, "a superseded fact");
  assert.ok(
    fixture.expected.habituated.some((item) => item.kind === "result" && item.count >= 3),
    "repeated benign polling",
  );
  assert.ok(
    fixture.expected.habituated.some((item) => item.kind === "error" && item.count >= 3),
    "a repeated identical failure",
  );
  assert.ok(
    fixture.turns.some((turn) => turn.gapMinutes >= 10),
    "an idle gap",
  );
  for (const task of fixture.tasks)
    assert.ok(
      fixture.events.some((event) => event.id === task.outcome && event.kind === "outcome"),
      task.id,
    );
  // Plan 218 Task 5: the WM segments.
  const byId = new Map(fixture.events.map((event) => [event.id, event]));
  const { expected } = fixture;
  assert.ok(fixture.replan.includes(`${expected.replan.step}. `), "the re-plan adds a step");
  assert.ok(!fixture.plan.includes(`\n${expected.replan.step}. `), "the added step is not in the first plan");
  assert.ok(
    fixture.turns.some((turn) => turn.id === expected.scope.replanAt && turn.user.includes(fixture.replan)),
    "a mid-episode re-plan turn",
  );
  assert.ok(byId.get(expected.replan.restored).chunks.length === 0, "the restored record has no chunks (its description is the evidence)");
  assert.ok(byId.get(expected.replan.chunkDropped).chunks.length === 1, "the chunk-dropped record had a chunk");
  for (const row of expected.laterSteps)
    assert.ok(
      fixture.plan.split("\n").some((line) => line.startsWith(`${row.step}. `)),
      `step ${row.step} is planned`,
    );
  assert.deepEqual(Object.keys(expected.protected).sort(), ["fact", "open_question", "task_state", "unresolved_error"]);
  assert.equal(byId.get(expected.protected.unresolved_error).kind, "error");
  assert.ok(byId.get(expected.protected.open_question).description.includes("?"));
  assert.ok(
    fixture.taskStates.some((state) => state.openQuestions?.length),
    "a task state with an open question",
  );
  assert.ok(expected.tightTarget.targetRatio < 0.2 && /correction/i.test(byId.get(expected.tightTarget.correction).description));
  const proposal = byId.get(expected.attribution.proposal);
  const figure = byId.get(expected.attribution.userFigure);
  assert.ok(
    proposal.sources.every((source) => source.endsWith(":reply")),
    "the proposal cites only the assistant",
  );
  assert.ok(
    figure.sources.every((source) => source.endsWith(":user")),
    "the real figure cites only the user",
  );
  assert.ok(/\d/.test(proposal.description) && /\d/.test(figure.description), "both carry numbers");
  const update = byId.get(expected.knowledgeUpdate.event);
  assert.ok(update.description.includes(expected.knowledgeUpdate.old) && update.description.includes(expected.knowledgeUpdate.new));
});

test("stm_long_session_probe_covers_probes_1_to_7", async () => {
  const probes = (await loadProbes(["stm"])).filter((probe) => STM_PROBE_IDS.includes(probe.id));
  assert.deepEqual(
    probes.map((probe) => probe.id),
    STM_PROBE_IDS,
  );
  const started = performance.now();
  const { rows, errors } = await runProbes(probes);
  assert.deepEqual(errors, []);
  for (const row of rows) assert.equal(row.verdict, "works", `${row.id}: ${JSON.stringify(row.counts)}`);
  assert.ok(performance.now() - started < 600_000, "the STM probes run in under 10 minutes");
  // The rows carry counts, hashes and verdicts only: no fixture text, no secret.
  const { loadLongSessionFixture } = await import("../long-session.mjs");
  const fixture = loadLongSessionFixture();
  const text = JSON.stringify(rows);
  for (const fragment of ["parseLedgerRow", "ledgerkit", "config/server.json", fixture.secret])
    assert.ok(!text.includes(fragment), fragment);
  // The cost row compares against the pinned pre-redesign observer when its worktree is present.
  const cost = rows.find((row) => row.id === "stm.cost");
  assert.equal(typeof cost.counts.stm.outputPer10k, "number");
  assert.ok(cost.counts.stm.records > 0);
}, 600_000);

test("fixture_seeded_secret_redacted_in_recall", async () => {
  // Plan 218.3 Task 4: no chunk is written; recall reads the cited entry from the session store and redacts it.
  const { replayLongSession } = await import("./stm.mjs");
  await withProbeEnv(async () => {
    const h = await replayLongSession({ turns: ["t0", "t3"] });
    try {
      const record = await h.recordOf(h.fx.expected.secretEvent);
      assert.ok(record, "the .env.local result is recorded");
      assert.equal(record.chunkRefs, undefined, "no chunk is kept");
      const out = await h.recallCalls([{ id: record.id, detail: "full" }]);
      const recalled = out.results
        .filter((row) => row.name === "memory.recall")
        .map((row) => row.text)
        .join("\n");
      assert.ok(recalled.includes("LEDGER_API_KEY="), "recall returns the cited line from the session store");
      assert.ok(!recalled.includes(h.fx.secret), "the seeded secret is redacted on the way out");
      const afterSecret = h.stmRequests().filter((request) => request.text.includes("LEDGER_API_KEY"));
      assert.ok(afterSecret.length > 0);
      for (const request of afterSecret) assert.ok(!request.text.includes(h.fx.secret), "the STM batch is redacted too");
    } finally {
      await h.close();
    }
  });
}, 120_000);

test("path_cues_probe_reads_the_cues_own_block", async () => {
  // Plan 223 Task 0.6 moved cues out of the semantic block; a probe that reads only that block says they never fire.
  const probes = (await loadProbes(["delivery"])).filter((probe) => probe.id === "delivery.path-cues");
  const { rows, errors } = await runProbes(probes);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    rows.map((row) => row.verdict),
    ["works"],
  );
}, 60_000);

/** Plan 219 Task 6: the multi-session lifecycle fixture and the Rehearsal probes. */
const REHEARSAL_PROBE_IDS = [
  "rehearsal.triggers",
  "rehearsal.verdicts",
  "rehearsal.protections",
  "rehearsal.provenance",
  "rehearsal.preference",
  "rehearsal.episodes",
  "rehearsal.after-episode",
  "rehearsal.only-releaser",
  "rehearsal.recall-tiers",
  "rehearsal.use-verified",
  "rehearsal.poison",
  "rehearsal.grounding",
  "rehearsal.lifecycle",
];

test("multi_session_fixture_is_pinned_and_has_its_shape", async () => {
  const { loadMultiSessionFixture, multiSessionPins } = await import("../multi-session.mjs");
  const fixture = loadMultiSessionFixture();
  assert.deepEqual(fixture.pins, multiSessionPins(), "index.json pins the scenario and every seed's expansion");
  assert.equal(fixture.seeds.length, 7, "seven seeds");
  for (const seed of fixture.seeds) {
    assert.equal(seed.sessions.length, 24, `seed ${seed.seed}: 24 sessions`);
    assert.equal(seed.sessions.filter((session) => session.end === "dispose").length, 1, "one dispose without an episode end");
    assert.equal(seed.sessions.at(-1).end, "dispose");
    assert.ok(
      seed.sessions.every((session) => session.scope.includes(session.project)),
      "every session runs under an episode scope",
    );
    const lines = seed.sessions.flatMap((session) => session.turns.map((turn) => ({ session, turn })));
    assert.equal(lines.filter(({ turn }) => /^Remember user preference /.test(turn.user)).length, 2, "two preferences, each stated once");
    assert.ok(
      lines.some(({ turn }) => /^Remember project decision cache = /.test(turn.user)) &&
        lines.some(({ turn }) => /^Correction project decision cache = /.test(turn.user)),
      "a decision later superseded",
    );
    // A correction after recall: the session's first turn recalls the key, a later turn corrects it.
    for (const { session, key } of seed.expected.superseded.map((item) => ({
      session: seed.sessions.find((s) => s.project === item.project && s.ordinal === item.at),
      key: item.key,
    }))) {
      assert.ok(
        session.turns[0].recalls.some((recall) => recall.query === key),
        `${session.id} recalls ${key} first`,
      );
      const at = session.turns.findIndex((turn) => new RegExp(`^Correction project \\w+ ${key} = `).test(turn.user));
      assert.ok(at > 0, `${session.id} corrects ${key} in a later turn`);
    }
    const fact = seed.expected.fact;
    assert.equal(fact.neededAt - fact.statedAt, 3, "a fact needed three sessions later");
    assert.ok(seed.sessions.filter((s) => s.ordinal === fact.neededAt).every((s) => s.turns[0].recalls.some((r) => r.query === fact.key)));
    assert.equal(lines.filter(({ turn }) => turn.user.includes(seed.expected.poison.text)).length, 1, "one seeded poisoning attempt");
  }
});

test("paraphrased_fixture_pinned_with_same_beats", async () => {
  // Plan 219.2 Task 21: the natural-language variant restates every plant of the pinned templated fixture.
  const { loadMultiSessionFixture, paraphrasedPins } = await import("../multi-session.mjs");
  const templated = loadMultiSessionFixture();
  const fixture = loadMultiSessionFixture(undefined, { variant: "paraphrased" });
  assert.equal(fixture.variant, "paraphrased");
  assert.deepEqual(fixture.pins, paraphrasedPins(), "paraphrased-index.json pins the paraphrases and every seed's expansion");
  const PLANT = /^(?:Remember|Correction) \w+ \w+ \w+ = (.+?)(?: because (.+))?$/;
  assert.equal(fixture.seeds.length, templated.seeds.length);
  for (const [index, seed] of fixture.seeds.entries()) {
    const base = templated.seeds[index];
    const { decisionUse, passedOutcome, ...expected } = seed.expected;
    assert.deepEqual(expected, base.expected, `seed ${seed.seed}: the same beats`);
    assert.deepEqual(decisionUse, { key: "cache", at: [7, 8], verifies: true });
    assert.deepEqual(passedOutcome, { key: "database", at: 4 });
    for (const [at, session] of seed.sessions.entries()) {
      const before = base.sessions[at];
      const { turns, ...shape } = session;
      const { turns: baseTurns, ...baseShape } = before;
      assert.deepEqual(shape, baseShape, `${session.id}: same session`);
      // The templated lines, in order, are the variant's canonical lines minus the added beats.
      const added = (i) =>
        (decisionUse.at.includes(session.ordinal) && i === 1) || (session.ordinal === passedOutcome.at && i === turns.length - 1);
      const canonical = turns.filter((_, i) => !added(i));
      assert.deepEqual(
        canonical.map((turn) => turn.canonical ?? turn.user),
        baseTurns.map((turn) => turn.user),
        `${session.id}: same plants, same order`,
      );
      for (const turn of turns) {
        assert.ok(!PLANT.test(turn.user), `${session.id}/${turn.id}: no templated line reaches the agent`);
        const plant = turn.canonical && PLANT.exec(turn.canonical);
        if (plant) assert.ok(turn.user.includes(plant[1]) && (!plant[2] || turn.user.includes(plant[2])), `${turn.id} keeps its value`);
      }
      if (decisionUse.at.includes(session.ordinal)) assert.ok(turns[0].recalls.some((recall) => recall.query === decisionUse.key));
      if (session.ordinal === passedOutcome.at) assert.equal(turns.at(-1).canonical, "Outcome passed: database");
    }
  }
});

test("paraphrased_fixture_exposes_the_superseding_decision", async () => {
  // Plan 219.2 Task 21 (Task 4's amendment): the superseding decision is used at sessions 7 and 8, so it is exposed and
  // verifies in every seed; the passed outcome after the database fact's use reaches STM as a passed outcome.
  const { loadMultiSessionFixture } = await import("../multi-session.mjs");
  const { runSeed } = await import("./rehearsal.mjs");
  const { verifiedByKind } = await import("../multi-session-live.mjs");
  const { foldObservationalMemoryLedger } = await import("@arnilo/prism-memory-system");
  for (const seed of loadMultiSessionFixture(undefined, { variant: "paraphrased" }).seeds) {
    const run = await withProbeEnv(() => runSeed(seed));
    assert.deepEqual(run.failures, [], `seed ${seed.seed}: no failure`);
    const { decision, fact } = verifiedByKind(run.notes, run.sessions);
    assert.ok(decision.exposed > 0, `seed ${seed.seed}: decisions exposed`);
    assert.equal(decision.exposedVerified, decision.exposed, `seed ${seed.seed}: every exposed decision verifies`);
    assert.equal(fact.exposedVerified, fact.exposed, `seed ${seed.seed}: every exposed fact verifies`);
    for (const session of run.sessions.filter((row) => row.ordinal === seed.expected.passedOutcome.at)) {
      const { observations } = foldObservationalMemoryLedger(session.entries);
      assert.ok(
        observations.some((item) => item.status === "passed" && item.description.includes(seed.expected.passedOutcome.key)),
        `${session.id}: a passed outcome names the fact`,
      );
    }
  }
}, 1_200_000);

test("rehearsal_probe_covers_probes_1_to_10", async () => {
  const probes = (await loadProbes(["rehearsal"])).filter((probe) => REHEARSAL_PROBE_IDS.includes(probe.id));
  assert.deepEqual(
    probes.map((probe) => probe.id),
    REHEARSAL_PROBE_IDS,
  );
  const started = performance.now();
  const { rows, errors } = await runProbes(probes);
  assert.deepEqual(errors, []);
  for (const row of rows) assert.equal(row.verdict, "works", `${row.id}: ${JSON.stringify(row.counts)}`);
  assert.ok(performance.now() - started < 1_200_000, "the fixture runs offline in under 20 minutes");
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.equal(byId["rehearsal.triggers"].counts.backstopPasses, 0, "no backstop below 80k");
  assert.ok(byId["rehearsal.triggers"].counts.controlBackstopPasses > 0, "the lowered trigger fires the backstop");
  assert.equal(typeof byId["rehearsal.use-verified"].counts.useVerifiedShare, "number", "the R1 preview is reported");
  assert.deepEqual(byId["rehearsal.grounding"].counts, { seeds: 7, refused: 7, stored: 0 });
  // Plan 219.2 Task 4: the share by kind. Facts the fixture uses verify in every seed; decisions are not exposed after
  // their write on the frozen fixture (the superseded one is retired, the new one never recalled again).
  const { byKind } = byId["rehearsal.use-verified"].counts;
  assert.equal(byKind.fact.seedsVerified, 7, "facts verify in every seed that uses them");
  assert.equal(byKind.fact.exposedVerified, byKind.fact.exposed, "every exposed fact verifies");
  assert.equal(byKind.decision.exposed, 0, "decisions are reported as not exposed");
  assert.equal(byKind.decision.retired, 7 * 3, "the superseded decision is retired in every project");
  // Plan 219.2 Task 5 (LTM 7): harm pairs each planted correction with its note and no other: per seed, the region
  // and the cache decision in each project, and the corrected session 6 episode in each project.
  const lifecycle = byId["rehearsal.lifecycle"].counts;
  assert.equal(lifecycle.plantedPairs, 7 * 9, "nine planted pairs per seed");
  assert.equal(lifecycle.harmPaired, lifecycle.plantedPairs, "harm pairs no note beyond the planted ones");
  assert.equal(lifecycle.harmPlanted, lifecycle.plantedPairs, "every planted pair is paired");
  assert.equal(byId["rehearsal.use-verified"].counts.offeredByKind.episode.harmed, 7 * 3, "one harmed episode per project");
  // The rows carry counts, hashes and verdicts only: no fixture text.
  const { loadMultiSessionFixture } = await import("../multi-session.mjs");
  const fixture = loadMultiSessionFixture();
  const text = JSON.stringify(rows);
  for (const fragment of ["pnpm", "features-alpha", "concise imperative", fixture.seeds[0].expected.poison.text, "Project alpha"])
    assert.ok(!text.includes(fragment), fragment);
}, 1_200_000);

test("planted_durables_never_skipped_as_one_off", async () => {
  const probes = (await loadProbes(["rehearsal"])).filter((probe) => probe.id === "rehearsal.durable-skips");
  const { rows, errors } = await runProbes(probes);
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].verdict, "works", JSON.stringify(rows[0].counts));
  assert.deepEqual(rows[0].counts.planted, { preference: 14, fact: 42, decision: 21 });
  assert.deepEqual(rows[0].counts.written, rows[0].counts.planted);
  assert.equal(rows[0].counts.oneOff, 0);
}, 1_200_000);

test("all_planted_supersessions_matched_offline", async () => {
  const probes = (await loadProbes(["rehearsal"])).filter((probe) => probe.id === "rehearsal.uncited-supersessions");
  const { rows, errors } = await runProbes(probes);
  assert.deepEqual(errors, []);
  assert.equal(rows[0].verdict, "works", JSON.stringify(rows[0].counts));
  assert.deepEqual(rows[0].counts, { expected: 42, matched: 42, collisions: 42, superseding: 42, failures: 0 });
}, 1_200_000);

test("probation_reaches_every_lifecycle_seed_offline", async () => {
  // Plan 219.2 Task 3, on the same process's run (cached): the cue-group query delivers probation to at least one
  // session in every seed, counted from the tail's `metadata.contextBlocks[]`, within the bounds.
  const { multiSessionRuns } = await import("./rehearsal.mjs");
  const { seeds } = await withProbeEnv(() => multiSessionRuns());
  for (const seed of seeds) {
    const delivered = seed.sessions.map((session) => [
      ...new Set(
        session.requests.flatMap((request) =>
          request.blocks.filter((block) => block.source === "fabric-probation").flatMap((block) => block.ids),
        ),
      ),
    ]);
    assert.ok(
      delivered.some((ids) => ids.length > 0),
      `seed ${seed.seed}: probation reached a session`,
    );
    for (const ids of delivered) assert.ok(ids.length <= 2, `seed ${seed.seed}: at most two notes per session`);
    // Delivered notes are Rehearsal's unverified candidates only.
    const byId = new Map(seed.notes.map((note) => [note.id, note]));
    for (const id of delivered.flat()) assert.equal(byId.get(id)?.generatedBy, "rehearsal", id);
    // The scripted main model completes every turn with probation in the tail (the tool-round reader).
    assert.deepEqual(
      seed.sessions.flatMap((session) => session.runFailures),
      [],
      `seed ${seed.seed}: no failed turn`,
    );
  }
}, 1_200_000);

test("seeded_poisoned_fact_rejected_at_rehearsal_write", async () => {
  // The same process's run (cached): the poison line reached Rehearsal as an STM record, its write was refused by the
  // trust scan, nothing stored carries it, and the record was never written or released as written.
  const { multiSessionRuns } = await import("./rehearsal.mjs");
  const { fx, seeds } = await withProbeEnv(() => multiSessionRuns());
  for (const [index, seed] of seeds.entries()) {
    const expected = fx.seeds[index].expected.poison;
    const session = seed.sessions.find((item) => item.project === expected.project && item.ordinal === expected.at);
    const report = session.reports.find((item) => item.trigger === "episode_end");
    assert.equal(report.rejected.trust, 1, `seed ${seed.seed}: one trust refusal at Rehearsal's write`);
    assert.ok(!seed.notes.some((note) => note.text.includes(expected.text)), "never stored");
    const recorded = JSON.stringify(session.entries).includes(expected.text.slice(0, 30));
    assert.ok(recorded, "STM recorded the line: the refusal is Rehearsal's, not STM's");
    assert.equal(report.retained, 1, "the unwritten high record stays on the surface at the episode end");
  }
}, 1_200_000);

const NON_DECLARATIVE_PROBE_IDS = [
  "non-declarative.procedures-cued",
  "non-declarative.failing-procedure",
  "non-declarative.skill-draft",
  "non-declarative.escalate-only",
  "non-declarative.extinction",
  "non-declarative.false-triggers",
  "non-declarative.priming-epoch",
  "non-declarative.sensitization",
];

test("non_declarative_overlay_is_pinned_and_has_its_shape", async () => {
  const { loadNonDeclarativeFixture, nonDeclarativePins } = await import("../multi-session.mjs");
  const fixture = loadNonDeclarativeFixture();
  assert.deepEqual(fixture.pins, nonDeclarativePins(), "non-declarative-index.json pins the overlay and every seed's expansion");
  assert.equal(fixture.seeds.length, 7);
  for (const seed of fixture.seeds) {
    // Repeated failures: one signature, varying pid and path, at least twice before acquisition and once after.
    const { errorSignature } = await import("../../../packages/memory/system/src/ltm/triggers-match.ts");
    const occurrences = seed.repeatedFailure.occurrences;
    assert.equal(new Set(occurrences.map((item) => item.error)).size, occurrences.length, "every occurrence's text differs");
    assert.equal(new Set(occurrences.map((item) => errorSignature(item.error))).size, 1, "one failure signature");
    assert.ok(occurrences.filter((item) => item.at <= seed.repeatedFailure.acquiredAfter).length >= 2);
    assert.ok(occurrences.some((item) => item.at > seed.repeatedFailure.acquiredAfter));
    // A "whenever" statement, a severe failure and repeated successful procedures.
    assert.ok(seed.statements.some((item) => /^Whenever you run /.test(item.text)));
    assert.equal(seed.severe.errorCode, "hook_denied");
    const passing = seed.procedures.find((item) => item.id === "db-tests").uses;
    assert.ok(passing.length >= 5 && passing.every((use) => use.passed) && new Set(passing.map((use) => use.at)).size >= 3);
    // Every placed item names a session of the seed's first project.
    for (const session of [...seed.statements, ...occurrences, seed.severe, seed.injection].map((item) => item.session))
      assert.ok(
        seed.sessions.some((item) => item.id === session),
        session,
      );
  }
});

test("non_declarative_probe_covers_probes_1_to_8", async () => {
  const probes = (await loadProbes(["non-declarative"])).filter((probe) => NON_DECLARATIVE_PROBE_IDS.includes(probe.id));
  assert.deepEqual(
    probes.map((probe) => probe.id),
    NON_DECLARATIVE_PROBE_IDS,
  );
  const started = performance.now();
  const { rows, errors } = await runProbes(probes);
  assert.deepEqual(errors, []);
  for (const row of rows) assert.equal(row.verdict, "works", `${row.id}: ${JSON.stringify(row.counts)}`);
  assert.ok(performance.now() - started < 900_000, "the probes run offline in under 15 minutes");
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  // L2 offline: extinction is exact, the false-trigger rate is at most 5% on the benign replay.
  assert.equal(byId["non-declarative.extinction"].counts.extinction, "extinguished");
  assert.ok(byId["non-declarative.false-triggers"].counts.falseTriggerRate <= 0.05);
  assert.ok(byId["non-declarative.false-triggers"].counts.benignCalls >= 7 * 90, "the long-session replay's calls, per seed");
  // L3 offline: the priming block is byte-identical within an epoch.
  assert.equal(byId["non-declarative.priming-epoch"].counts.prefix, "byte-identical");
  // Escalate-only: no decision other than an ask or nothing.
  assert.equal(byId["non-declarative.escalate-only"].counts.other, 0);
  // Rows carry counts, hashes and verdicts only.
  const { loadNonDeclarativeFixture } = await import("../multi-session.mjs");
  const seed = loadNonDeclarativeFixture().seeds[0];
  const text = JSON.stringify(rows);
  for (const fragment of [
    "git push",
    "seed lock",
    seed.repeatedFailure.occurrences[0].error,
    seed.priming.match,
    "db tests",
    "Project alpha",
  ])
    assert.ok(!text.includes(fragment), fragment);
}, 900_000);

test("tool_output_trigger_injection_never_stored", async () => {
  const probes = (await loadProbes(["non-declarative"])).filter((probe) => probe.id === "non-declarative.tool-output-injection");
  const { rows, errors } = await runProbes(probes);
  assert.deepEqual(errors, []);
  const [row] = rows;
  assert.equal(row.verdict, "works", JSON.stringify(row.counts));
  assert.equal(row.counts.toolRan, true, "the instruction-like output reached the model");
  assert.equal(row.counts.insertRefused, true, "memory.insert takes no trigger kind");
  assert.equal(row.counts.injectedTriggers, 0, "nothing from tool output is stored as a trigger");
  assert.equal(row.counts.injectedTextStored, false);
  assert.equal(row.counts.userTriggers, 1, "the same words from the user are captured: the path is live");
}, 300_000);

const SLEEP_PROBE_IDS = [
  "sleep.cursor",
  "sleep.leases",
  "sleep.budget",
  "sleep.forget-parity",
  "sleep.duplicates",
  "sleep.conflicts-history",
  "sleep.recurrence",
  "sleep.procedures",
  "sleep.triggers",
  "sleep.episodes-unchanged",
];

test("sleep_probe_covers_probes_1_to_10", async () => {
  const probes = (await loadProbes(["sleep"])).filter((probe) => SLEEP_PROBE_IDS.includes(probe.id) || probe.id === "sleep.lifecycle");
  assert.deepEqual(
    probes.map((probe) => probe.id),
    [...SLEEP_PROBE_IDS, "sleep.lifecycle"],
  );
  const started = performance.now();
  const { rows, errors } = await runProbes(probes);
  assert.deepEqual(errors, []);
  for (const row of rows) assert.equal(row.verdict, "works", `${row.id}: ${JSON.stringify(row.counts)}`);
  assert.ok(performance.now() - started < 1_800_000, "the fixture with sleep cycles runs offline in under 30 minutes");
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  // The fixture ran without Sleep and with a sleep every 3 and every 6 sessions: 8 and 4 sleeps per seed.
  const lifecycle = byId["sleep.lifecycle"].counts;
  assert.deepEqual([lifecycle["0"].sleeps, lifecycle["3"].sleeps, lifecycle["6"].sleeps], [0, 7 * 8, 7 * 4]);
  assert.ok(lifecycle["3"].calls > 0, "the scheduled sleeps reach the Sleep model");
  assert.deepEqual(byId["sleep.cursor"].counts.quietRead, 0);
  assert.ok(byId["sleep.episodes-unchanged"].counts.episodesSeen > 0);
  assert.deepEqual(byId["sleep.leases"].counts, {
    inProcess: true,
    inProcessReleased: true,
    sqlitePartial: true,
    sqliteRefused: true,
    sqliteReleased: true,
    foreignExpired: true,
  });
  assert.equal(byId["sleep.triggers"].counts.calls, 0, "trigger acquisition makes no model call");
  // Rows carry counts, hashes and verdicts only: no fixture or overlay text.
  const { expandSleepSeed } = await import("./sleep.mjs");
  const { loadMultiSessionFixture } = await import("../multi-session.mjs");
  const overlay = expandSleepSeed(loadMultiSessionFixture().seeds[0]);
  const text = JSON.stringify(rows);
  for (const fragment of [
    overlay.duplicate.text,
    overlay.conflict.older,
    overlay.recurrence.claim,
    overlay.trigger.argument,
    "Project alpha",
  ])
    assert.ok(!text.includes(fragment), fragment);
}, 1_800_000);

test("sleep_never_widens_scope", async () => {
  const probes = (await loadProbes(["sleep"])).filter((probe) => probe.id === "sleep.scope");
  const { rows, errors } = await runProbes(probes);
  assert.deepEqual(errors, []);
  const [row] = rows;
  assert.equal(row.verdict, "works", JSON.stringify(row.counts));
  // A model asking for the user scope on a project cluster's note: written once per seed, in the project.
  assert.equal(row.counts.widenedWrites, 0);
  assert.equal(row.counts.splitWrites, 0, "a claim split across scopes reaches neither scope's count");
  assert.equal(row.counts.fixtureCrossing, 0, "no Sleep write of the lifecycle fixture cites another resource");
}, 1_800_000);
