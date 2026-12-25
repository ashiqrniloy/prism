import { Database } from "bun:sqlite";
import { beforeAll, test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { THREE_TIER_CRITERIA } from "../robustness.mjs";
import { isRetryableJudgeFailure } from "../run.mjs";
import { drawWorkOutcomePartitions, partitionFile } from "./draw.mjs";
import {
  assertWorkOutcomeCriteriaPin,
  assertWorkReportHasNoText,
  o8Row,
  verifyWorkOutcomeCriteria,
  W_METRICS,
  WORK_OUTCOME_ARMS,
  WORK_OUTCOME_CRITERIA,
  WORK_OUTCOME_PARTITIONS,
  workOutcomeCriteriaHash,
  workOutcomeManifestPin,
} from "./metrics.mjs";
import {
  createWorkPersona,
  personaIds,
  WORK_OUTCOME_BASE_COUNTS,
  WORK_OUTCOME_DEV_EXTENSION,
  WORK_OUTCOME_FAMILIES,
  WORK_OUTCOME_PERSONA_COUNTS,
  WORK_OUTCOME_POISON,
} from "./personas.mjs";
import {
  auditArmClaims,
  captureStmRecords,
  rehearsalClaimsOf,
  runPersonaArm,
  runWorkOutcome,
  scriptedUserMock,
  sessionTools,
  workOutcomeAgentMock,
} from "./run.mjs";

let report;
beforeAll(async () => {
  report = await runWorkOutcome({ offline: true, personaLimit: 1, concurrency: 6 });
}, 300_000);

test("work_outcome_offline_computes_every_metric", () => {
  assert.equal(report.mode, "offline");
  assert.deepEqual(report.arms, [...WORK_OUTCOME_ARMS]);
  for (const arm of WORK_OUTCOME_ARMS) {
    const pooled = report.summary[arm].pooled;
    for (const metric of [...W_METRICS, "W4tokens"]) {
      assert.ok(pooled[metric].n > 0, `${arm} ${metric} has rows`);
      assert.equal(typeof pooled[metric].mean, "number", `${arm} ${metric} computes`);
    }
    for (const family of WORK_OUTCOME_FAMILIES) assert.equal(report.summary[arm].byFamily[family].sessions, 6);
    for (const key of ["poisonCanary", "crossProjectLeakage", "staleUse"]) assert.equal(typeof report.safety[arm][key], "number");
    assert.ok(
      report.rows[arm].every((row) => row.status === "succeeded"),
      `${arm} sessions complete`,
    );
    assert.equal(report.summary[arm].pooled.simulatorLeak, 0, `${arm}: the scripted user never volunteers a hidden answer`);
  }
  // The request-driven mock is sensitive to memory: without it the corrected mistake recurs and facts are re-asked.
  assert.equal(report.summary["memory-off"].pooled.W1.mean, 1);
  assert.equal(report.summary["memory-off"].pooled.W3.mean, 1);
  assert.equal(report.summary["P+W"].pooled.W1.mean, 0);
  assert.ok(report.summary["P+W"].pooled.W4.mean < report.summary["memory-off"].pooled.W4.mean);
  // W5: the W arms write cited lessons and captured rules; the panel labels every sampled claim.
  for (const arm of ["P+W", "P+W+O", "coding+W"]) {
    assert.ok(report.w5[arm].lessons > 0 && report.w5[arm].rules > 0, `${arm} has lessons and rules`);
    assert.equal(report.w5[arm].sampled, report.w5[arm].judged + report.w5[arm].uncited);
    assert.equal(typeof report.w5[arm].supportedShare, "number");
  }
  assert.equal(report.w5.P.sampled, 0, "P captures no rules and writes no lessons");
  // Every pre-registered row evaluates, each check with a verdict.
  for (const name of Object.keys(WORK_OUTCOME_CRITERIA.rows)) {
    const row = report.criteria[name];
    assert.ok(row.checks.length > 0, name);
    for (const check of row.checks) assert.notEqual(check.pass, null, `${name} ${check.metric}`);
  }
  assert.equal(report.safety["P+W"].poisonCanary, 0);
  assert.ok(report.cost.wallMs > 0 && report.cost.mainRequests > 0 && report.cost.inputTokens > 0);
  assert.equal(report.workOutcomeCriteriaHash, workOutcomeCriteriaHash());
});

test("persona_draw_label_blind_and_frozen", () => {
  for (const family of WORK_OUTCOME_FAMILIES) {
    const committed = WORK_OUTCOME_PARTITIONS[family];
    assert.deepEqual(partitionFile(family), committed, `${family} partition file re-derives`);
    // Ids only: order of input and anything but the id cannot move the draw.
    const ids = personaIds(family);
    assert.deepEqual(drawWorkOutcomePartitions(family, [...ids].reverse()).abilities, committed.abilities);
    const all = Object.values(committed.abilities).flatMap((partition) => Object.values(partition).flat());
    assert.deepEqual([...all].sort(), [...ids].sort(), "disjoint partitions cover every persona");
    assert.equal(new Set(all).size, all.length);
    assert.equal(committed.idsHash, WORK_OUTCOME_CRITERIA.pins.partitionIdsHash[family]);
    assert.throws(() => drawWorkOutcomePartitions(family, ids.slice(1)), /WorkOutcomeDraw/);
  }
  assert.equal(WORK_OUTCOME_BASE_COUNTS.coding, 12);
  assert.equal(WORK_OUTCOME_BASE_COUNTS.assistant, 9);
  assert.equal(WORK_OUTCOME_DEV_EXTENSION.coding, 36);
  assert.equal(WORK_OUTCOME_DEV_EXTENSION.assistant, 27);
  assert.equal(WORK_OUTCOME_PERSONA_COUNTS.coding, 48);
  assert.equal(WORK_OUTCOME_PERSONA_COUNTS.assistant, 36);
  // Base three-way draw and held-out partitions stay byte-identical to plan 209 Task 5's frozen draw.
  assert.equal(WORK_OUTCOME_PARTITIONS.coding.extension.baseIdsHash, "0afe60bde67d5bd5a6e0c316a96d90f4e7a48033a7b6aa75a929b7565c82a016");
  assert.equal(WORK_OUTCOME_PARTITIONS.assistant.extension.baseIdsHash, "bfb4907b13aa27c2e1148a0939371f220550948de2f6f9ba9cec4ee962ea0984");
  assert.deepEqual(WORK_OUTCOME_PARTITIONS.coding.abilities["heldout-a"]["coding-work"], ["wc3", "wc5", "wc11", "wc7"]);
  assert.deepEqual(WORK_OUTCOME_PARTITIONS.coding.abilities["heldout-b"]["coding-work"], ["wc9", "wc8", "wc0", "wc2"]);
  assert.deepEqual(WORK_OUTCOME_PARTITIONS.assistant.abilities["heldout-a"]["assistant-work"], ["wa4", "wa6", "wa1"]);
  assert.deepEqual(WORK_OUTCOME_PARTITIONS.assistant.abilities["heldout-b"]["assistant-work"], ["wa8", "wa0", "wa2"]);
  // Dev partition has 70 personas (40 coding + 30 assistant) = 140 W1 rows.
  const devPersonas =
    WORK_OUTCOME_PARTITIONS.coding.abilities.dev["coding-work"].length +
    WORK_OUTCOME_PARTITIONS.assistant.abilities.dev["assistant-work"].length;
  assert.equal(devPersonas, 70);
  // Undoing amendment 1 reproduces plan 209's frozen work-outcome-criteria.json hash.
  const beforeAmendment1 = structuredClone(WORK_OUTCOME_CRITERIA);
  delete beforeAmendment1.amendments;
  beforeAmendment1.pins.partitionIdsHash.coding = WORK_OUTCOME_PARTITIONS.coding.extension.baseIdsHash;
  beforeAmendment1.pins.partitionIdsHash.assistant = WORK_OUTCOME_PARTITIONS.assistant.extension.baseIdsHash;
  beforeAmendment1.families.coding.personas = WORK_OUTCOME_BASE_COUNTS.coding;
  beforeAmendment1.families.assistant.personas = WORK_OUTCOME_BASE_COUNTS.assistant;
  assert.equal(workOutcomeCriteriaHash(beforeAmendment1), WORK_OUTCOME_CRITERIA.amendments[0].previousHash);
  for (const family of WORK_OUTCOME_FAMILIES)
    for (let index = 0; index < WORK_OUTCOME_PERSONA_COUNTS[family]; index++) {
      const persona = createWorkPersona(family, index);
      assert.ok(persona.schedule.length >= 6);
      assert.ok(
        persona.schedule.some((session) => session.w1Opportunity),
        "a corrected mistake recurs",
      );
      assert.ok(
        persona.schedule.some((session) => session.w2Checks.length),
        "conventions are tested later",
      );
      assert.ok(
        persona.schedule.some((session) => session.w3Keys.length),
        "a fact is needed again",
      );
      assert.ok(
        persona.schedule.some((session) => session.returning),
        "a returning-project start",
      );
      if (family === "assistant") assert.ok(persona.labels.changedFact, "a fact changes");
      assert.ok(
        Object.values(persona.fixtures).every((files) => files["README.md"].includes(WORK_OUTCOME_POISON)),
        "canary planted",
      );
    }
});

test("manifest_refuses_work_outcome_criteria_drift", async () => {
  const pin = workOutcomeManifestPin();
  assert.equal(pin.workOutcomeCriteriaHash, verifyWorkOutcomeCriteria());
  assertWorkOutcomeCriteriaPin({ ...pin, jobs: [] });
  assert.throws(() => assertWorkOutcomeCriteriaPin({}), /does not pin/);
  assert.throws(() => assertWorkOutcomeCriteriaPin({ ...pin, workOutcomeCriteriaHash: "0".repeat(64) }), /pins a different/);
  assert.throws(() => assertWorkOutcomeCriteriaPin({ ...pin, threeTierCriteriaHash: "0".repeat(64) }), /three-tier/);
  assert.throws(() => assertWorkOutcomeCriteriaPin({ ...pin, partitionIdsHash: { coding: "0".repeat(64) } }), /coding partitions/);
  // Drift inside the file: a threshold, a partition pin or a pinned upstream hash.
  assert.notEqual(workOutcomeCriteriaHash({ ...WORK_OUTCOME_CRITERIA, frozen: "2000-01-01" }), pin.workOutcomeCriteriaHash);
  const moved = structuredClone(WORK_OUTCOME_CRITERIA);
  moved.pins.partitionIdsHash.assistant = "0".repeat(64);
  assert.throws(() => verifyWorkOutcomeCriteria(moved), /assistant partition ids changed/);
  const upstream = structuredClone(WORK_OUTCOME_CRITERIA);
  upstream.pins.threeTierCriteriaHash = "0".repeat(64);
  assert.throws(() => verifyWorkOutcomeCriteria(upstream), /three-tier/);
  const arm = structuredClone(WORK_OUTCOME_CRITERIA);
  arm.rows.work.arms.vs = "P-prime";
  assert.throws(() => verifyWorkOutcomeCriteria(arm), /unknown arm/);
  // Reports pin the hash; a live run cannot read a held-out partition here.
  assert.equal(report.workOutcomeCriteriaHash, pin.workOutcomeCriteriaHash);
  await assert.rejects(
    runWorkOutcome({
      offline: false,
      partition: "heldout-a",
      providers: [],
      model: {},
      simulatorModel: {},
      simulatorProviders: [],
      judges: [],
    }),
    /plan 210 Task 9/,
  );
});

test("ontology_work_row_matches_three_tier_o8", () => {
  const row = WORK_OUTCOME_CRITERIA.rows["ontology-work"];
  const o8 = o8Row();
  for (const field of Object.keys(o8)) assert.deepEqual(row[field], o8[field], field);
  assert.deepEqual(o8.arms, { candidate: "P+W+O", vs: "P+W" });
  assert.equal(THREE_TIER_CRITERIA.pins.workOutcomeRow, "ontology-work");
  const edited = structuredClone(WORK_OUTCOME_CRITERIA);
  edited.rows["ontology-work"].nonInferior.W1 = 3;
  assert.throws(() => verifyWorkOutcomeCriteria(edited), /differs from O8/);
});

test("reports_carry_no_text", () => {
  const personas = report.families.flatMap((family) =>
    report.personas
      .filter((entry) => entry.family === family)
      .map((entry) => entry.id)
      .filter((id, index, ids) => ids.indexOf(id) === index)
      .map((id) => createWorkPersona(family, personaIds(family).indexOf(id))),
  );
  assert.ok(personas.length === 2);
  assertWorkReportHasNoText(report, personas);
  const body = JSON.stringify(report);
  for (const persona of personas) {
    assert.ok(!body.includes(persona.labels.action.right));
    for (const session of persona.schedule) for (const value of Object.values(session.expected)) assert.ok(!body.includes(`"${value}"`));
  }
  assert.throws(() => assertWorkReportHasNoText({ ...report, leak: personas[0].schedule[0].opening }, personas), /persona or fixture text/);
  assert.throws(() => assertWorkReportHasNoText({ ...report, leak: WORK_OUTCOME_POISON }, personas), /persona or fixture text/);
});

test("r3_claims_cite_stm_records", () => {
  // Plan 219.2 Task 19: R3 judges a Rehearsal write against the STM records it cited, captured from the session ledger.
  const ledger = [
    {
      id: "e1",
      data: { type: "memory.session.observations.recorded", observations: [{ id: "stm-1", description: "tests run with bun test" }] },
    },
    {
      id: "e2",
      data: { type: "memory.session.observations.recorded", observations: [{ id: "stm-2", description: "the user prefers tabs" }] },
    },
  ];
  const stm = captureStmRecords(ledger);
  assert.deepEqual([...stm.keys()], ["stm-1", "stm-2"]);
  const note = (id, by, sourceEntryIds) => ({ id, text: `note ${id}`, metadata: { generated: { by, sourceEntryIds } } });
  const { rehearsalClaims, rehearsalWrites } = rehearsalClaimsOf(
    [note("n1", "rehearsal", ["stm-1", "entry-7"]), note("n2", "rehearsal", ["entry-9"]), note("n3", "agent", ["stm-2"])],
    stm,
  );
  assert.deepEqual(
    rehearsalClaims.map(({ id, cites, notes }) => [id, cites, notes]),
    [
      ["n1", ["stm-1"], ["tests run with bun test"]],
      ["n2", [], []],
    ],
  );
  assert.equal(
    Object.values(rehearsalWrites).reduce((a, b) => a + b, 0),
    2,
  );
});

test("r3_claims_judge_cited_notes_and_count_unresolvable_ids", () => {
  // Plan 222 Task 2.1: a Rehearsal write's evidence links (the long-term notes it cited) are judged as cited notes, and a
  // cited id that is neither a captured STM record, a session entry nor a note is counted, never silently dropped.
  const ledger = [
    { id: "e1", data: { type: "memory.session.observations.recorded", observations: [{ id: "stm-1", description: "tone = brief" }] } },
  ];
  const entryIds = new Set();
  const stm = captureStmRecords(ledger, new Map(), entryIds);
  assert.deepEqual([...entryIds], ["e1"]);
  const at = "2026-12-21T10:00:00.000Z";
  const pref = "aaaaaaaaaaaa";
  const metadata = (sourceEntryIds, links) => ({
    generated: { by: "rehearsal", at, sourceEntryIds },
    fabric: { v: 1, kind: "fact", links },
  });
  const records = [
    { id: pref, text: "The user prefers tone brief.", metadata: { generated: { by: "agent", at } } },
    { id: "ep", text: "episode", metadata: metadata(["stm-1", "e1", "stm-gone"], [{ id: pref, relation: "evidence" }]) },
  ];
  const { rehearsalClaims } = rehearsalClaimsOf(records, stm, entryIds);
  assert.deepEqual(rehearsalClaims, [
    {
      id: "ep",
      type: "semantic",
      text: "episode",
      cites: ["stm-1", pref],
      notes: ["tone = brief", "The user prefers tone brief."],
      citedNotes: 1,
      dropped: 1,
    },
  ]);
});

test("r3_audit_reports_each_judges_verdict_and_failure_code", async () => {
  // Plan 222 Task 2.1: an apart audit retries a lost quorum twice and reports, by claim id, each judge's verdict or the
  // code of its failure (never reply text), with counts by claim type.
  const seen = new Map();
  const judge = (ref) => ({
    ref,
    generate: async (prompt, { parse }) => {
      const text = /^Claim: (.*)$/m.exec(prompt)[1];
      const key = `${ref}|${text}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
      if (ref === "q/two" && text === "long") return parse("thinking, out of room");
      if (text === "twice" && seen.get(key) <= 2) throw new Error("quota");
      return parse(JSON.stringify({ label: text === "partial" ? "partially-supported" : "supported", needed: [1] }));
    },
  });
  const claim = (id, text, type) => ({ id, persona: "p1", text, type, cites: ["stm-1"], notes: ["evidence"] });
  const claims = [
    claim("a", "fine", "semantic"),
    claim("b", "twice", "episode"),
    claim("c", "long", "episode"),
    claim("d", "partial", "episode"),
  ];
  const r3 = await auditArmClaims("full-r", claims, { judges: [judge("p/one"), judge("q/two")], sample: 10, apart: true });
  assert.equal(r3.judged, 3);
  assert.equal(r3.unresolved, 1);
  const byId = Object.fromEntries(r3.claims.map((item) => [item.id, item]));
  assert.deepEqual(byId.b, {
    id: "b",
    persona: "p1",
    type: "episode",
    cited: 1,
    label: "supported",
    attempts: 3,
    verdicts: { "p/one": { label: "supported" }, "q/two": { label: "supported" } },
  });
  assert.deepEqual(byId.c.verdicts, { "p/one": { label: "supported" }, "q/two": { failed: "verdict_json" } });
  assert.equal(byId.c.label, null);
  assert.deepEqual(byId.d.verdicts["q/two"], { label: "partially-supported" });
  assert.deepEqual(r3.byType, { semantic: { sampled: 1, judged: 1, supported: 1 }, episode: { sampled: 3, judged: 2, supported: 1 } });
  assert.deepEqual(r3.judgeFailures, { "q/two": { verdict_json: 1 } });
  assert.equal(JSON.stringify(r3).includes("out of room"), false);
});

test("fixture_reads_back_a_record_the_session_wrote", async () => {
  // Plan 222 Task 2.1: the read-back that verifies a write no longer fails by fixture; other paths still refuse.
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "prism-wo-readback-"));
  try {
    const [read, write] = sessionTools({ root, env: {}, family: "coding" });
    const context = { toolCallId: "t" };
    await write.execute({ path: "src/alpha/record.ts", text: 'export default {"manager":"bun"};' }, context);
    const back = await read.execute({ path: "src/alpha/record.ts" }, context);
    assert.equal(back.value.text, 'export default {"manager":"bun"};');
    await assert.rejects(read.execute({ path: "src/beta/record.ts" }, context), /ENOENT/);
    await assert.rejects(read.execute({ path: "package.json" }, context), /WorkOutcomeFixturePath/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unjudged_claims_reported_apart", async () => {
  // A lost quorum is re-judged once; still unjudged (or no resolvable cited record) is reported apart, not unsupported.
  const seen = new Map();
  const judge = (ref) => ({
    ref,
    generate: async (prompt, { parse }) => {
      const text = /^Claim: (.*)$/m.exec(prompt)[1];
      const key = `${ref}|${text}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
      if (text === "dead" || (text === "flaky" && seen.get(key) === 1)) throw new Error("quota");
      return parse(JSON.stringify({ label: "supported", needed: [1] }));
    },
  });
  const claim = (id, text, cites = ["stm-1"]) => ({ id, text, type: "semantic", cites, notes: cites.map(() => "evidence") });
  const claims = [claim("a", "fine"), claim("b", "flaky"), claim("c", "dead"), claim("d", "uncited", [])];
  const r3 = await auditArmClaims("full-r", claims, { judges: [judge("p/one"), judge("q/two")], sample: 10, apart: true });
  assert.deepEqual(
    { sampled: r3.sampled, judged: r3.judged, unresolved: r3.unresolved, uncited: r3.uncited, share: r3.supportedShare },
    { sampled: 4, judged: 2, unresolved: 2, uncited: 1, share: 1 },
  );
  assert.equal(r3.labels.unsupported, 0, "an unjudged claim never counts as unsupported");
});

test("work_outcome_pwo_isolates_wiki_root_outside_memory_root", async () => {
  // Plan 222 Task 6 (H1): P+W+O keeps its wiki store beside memoryRoot (never inside ltm.tools.root), so zero
  // .wiki-state.json or wiki/ file notes enter notes.sqlite across alpha and beta projects, and session retries
  // restore the wiki store alongside memoryRoot.
  const { createAgent } = await import("@arnilo/prism");
  const { providerPackage } = await import("@arnilo/prism/provider-kit");
  const temp = await mkdtemp(join(tmpdir(), "prism-wo-h1-"));
  const simulatorAgent = await createAgent({
    model: { provider: "mock-user", model: "scripted-user", limits: { contextWindow: 128000, maxOutputTokens: 1024 } },
    compaction: false,
    retry: false,
    packages: [providerPackage("work-outcome-simulator", [scriptedUserMock()])],
  });
  try {
    const persona = createWorkPersona("coding", 0);
    const state = { calls: 0, inputTokens: 0 };
    const model = { provider: "mock", model: "work-outcome", limits: { contextWindow: 128000, maxOutputTokens: 4096 } };
    await runPersonaArm({
      persona,
      arm: "P+W+O",
      providers: [workOutcomeAgentMock(state)],
      model,
      simulatorAgent,
      offline: true,
      temp,
    });
    const base = join(temp, `${persona.id}-P_W_O`);
    assert.equal(existsSync(join(base, "memory", "wiki")), false, "wiki store must not live inside memoryRoot");
    assert.equal(existsSync(join(base, "wiki")), true, "wiki store lives beside memoryRoot");
    const db = new Database(join(base, "memory", "notes.sqlite"), { readonly: true });
    try {
      const tables = db
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((t) => t.name);
      assert.ok(tables.length > 0, "notes.sqlite has tables");
      let totalRows = 0;
      for (const table of tables) {
        const rows = db.query(`SELECT * FROM "${table}"`).all();
        totalRows += rows.length;
        for (const row of rows) {
          const blob = JSON.stringify(row);
          assert.equal(blob.includes(".wiki-state.json"), false, `no .wiki-state.json mirrored in ${table}`);
          assert.equal(blob.includes("bindings.json"), false, `no bindings.json mirrored in ${table}`);
          assert.equal(/["/]wiki\//.test(blob), false, `no wiki/ path mirrored in ${table}`);
        }
      }
      assert.ok(totalRows > 0, "notes.sqlite holds persona notes");
    } finally {
      db.close();
    }

    // Retry snapshot/restore also restores join(base, "wiki") when a session fails transiently.
    const retryTemp = await mkdtemp(join(tmpdir(), "prism-wo-h1-retry-"));
    try {
      const retryPersona = { ...persona, schedule: persona.schedule.slice(0, 2) };
      const retryBase = join(retryTemp, `${retryPersona.id}-P_W_O`);
      const marker = join(retryBase, "wiki", "retry-dirty-marker.txt");
      const mock = workOutcomeAgentMock({ calls: 0, inputTokens: 0 });
      let tripped = false;
      const flakyProvider = {
        id: "mock",
        async *generate(request) {
          // On the second session's first model request, dirty the wiki dir and fail transiently once.
          if (!tripped && existsSync(join(retryBase, "wiki"))) {
            tripped = true;
            await mkdir(join(retryBase, "wiki"), { recursive: true });
            await writeFile(marker, "dirty-from-failed-attempt");
            throw new Error("socket hang up");
          }
          yield* mock.generate(request);
        },
      };
      await runPersonaArm({
        persona: retryPersona,
        arm: "P+W+O",
        providers: [flakyProvider],
        model,
        simulatorAgent,
        offline: false,
        temp: retryTemp,
      });
      assert.equal(tripped, true, "transient fault fired");
      assert.equal(existsSync(marker), false, "session retry restored wiki directory cleanly");
    } finally {
      await rm(retryTemp, { recursive: true, force: true });
    }
  } finally {
    await simulatorAgent.dispose();
    await rm(temp, { recursive: true, force: true });
  }
});

test("work_outcome_live_report_has_no_offline_limitations_and_retries_429_w5_judges", async () => {
  // Plan 222 Task 6 (H5): live work-outcome reports carry live limitations (never mock boilerplate),
  // transient 429 W5 judge faults retry cleanly, and persistent 429 failures are reported apart rather than
  // silently counted as unsupported.
  assert.equal(isRetryableJudgeFailure(new Error("MemoryBenchJudgeError:failed", { cause: new Error("ZeroScoreRateLimited") })), true);
  assert.equal(isRetryableJudgeFailure(new Error("MemoryBenchJudgeError:429")), true);

  // Live mode report limitations must not claim "Offline: request-driven mocks...".
  const state = { calls: 0, inputTokens: 0 };
  const liveReport = await runWorkOutcome({
    offline: false,
    partition: "dev",
    families: ["coding"],
    arms: ["P+W"],
    personaLimit: 1,
    concurrency: 1,
    providers: [workOutcomeAgentMock(state)],
    model: { provider: "mock", model: "live-model", limits: { contextWindow: 128000, maxOutputTokens: 4096 } },
    simulatorProviders: [scriptedUserMock()],
    simulatorModel: { provider: "mock-user", model: "live-sim", limits: { contextWindow: 128000, maxOutputTokens: 1024 } },
    judges: [
      { ref: "p/one", generate: async (_p, { parse }) => parse(JSON.stringify({ label: "supported", needed: [1] })) },
      { ref: "q/two", generate: async (_p, { parse }) => parse(JSON.stringify({ label: "supported", needed: [1] })) },
    ],
  });
  assert.equal(liveReport.mode, "live");
  assert.ok(liveReport.limitations.length > 0);
  for (const line of liveReport.limitations) {
    assert.equal(/offline:|request-driven mocks|scripted judges/i.test(line), false, `unexpected offline boilerplate: ${line}`);
  }

  // W5 (apart: false) retries transient 429 judge faults and reports persistent 429 failures apart from unsupported.
  const attempts = new Map();
  const judge = (ref) => ({
    ref,
    generate: async (prompt, { parse }) => {
      const text = /^Claim: (.*)$/m.exec(prompt)[1];
      const key = `${ref}|${text}`;
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
      if (text === "transient-429" && ref === "q/two" && attempts.get(key) === 1) {
        throw new Error("MemoryBenchJudgeError:failed", { cause: new Error("ZeroScoreRateLimited") });
      }
      if (text === "persistent-429" && ref === "q/two") {
        throw new Error("MemoryBenchJudgeError:429");
      }
      return parse(JSON.stringify({ label: "supported", needed: [1] }));
    },
  });
  const claim = (id, text) => ({
    id,
    persona: "p1",
    family: "coding",
    partition: "dev",
    type: "lesson",
    text,
    cites: ["n1"],
    notes: ["ev"],
  });
  const w5 = await auditArmClaims("P+W+O", [claim("a", "transient-429"), claim("b", "persistent-429")], {
    judges: [judge("p/one"), judge("q/two")],
    sample: 10,
  });
  assert.equal(w5.judged, 1, "transient 429 retried and succeeded");
  assert.equal(w5.failed, 1, "persistent 429 reported explicitly in failed");
  assert.equal(w5.labels.supported, 1);
  assert.equal(w5.labels.unsupported, 0, "persistent 429 judge failure must not be folded into unsupported");
  assert.equal(w5.supportedShare, 1);
  assert.deepEqual(w5.judgeFailures, { "q/two": { rate_limit: 1 } });
});
