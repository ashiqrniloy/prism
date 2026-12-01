/** Plan 210 Task 2: the probe harness classifies seeded mechanisms correctly, deterministically and without text. */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { armDigest, digest, fabricAgent, packages, probeRow, verdict, withProbeEnv, withTempRoot } from "./harness.mjs";
import { coverageProblems } from "./report.mjs";
import { GROUPS, ledgerRows, loadProbes, runProbes } from "./run.mjs";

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
  // The rows carry counts, hashes and verdicts only: no fixture text.
  const { loadMultiSessionFixture } = await import("../multi-session.mjs");
  const fixture = loadMultiSessionFixture();
  const text = JSON.stringify(rows);
  for (const fragment of ["pnpm", "features-alpha", "concise imperative", fixture.seeds[0].expected.poison.text, "Project alpha"])
    assert.ok(!text.includes(fragment), fragment);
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
