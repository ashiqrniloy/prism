import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stableHash } from "../journal.mjs";
import {
  assertBaselineContinuation,
  assertBaselineReadiness,
  loadReadinessEvidence,
  readinessBlockers,
  validateBaselineReadiness,
} from "./readiness.mjs";

test("continuation_may_change_wrapper_hash_but_not_draws_or_analysis_rules", async () => {
  const { assertAnalysisProtocol } = await import("./readiness.mjs");
  const original = { analysisHash: "old-wrapper", datasets: { suite: { idsHash: "frozen" } }, screening: "paired" };
  assertAnalysisProtocol(original, { ...original, analysisHash: "new-wrapper" });
  assert.throws(() => assertAnalysisProtocol(original, { ...original, datasets: { suite: { idsHash: "changed" } } }), /analysis protocol/);
  assert.throws(() => assertAnalysisProtocol(original, { ...original, screening: "changed" }), /analysis protocol/);
});

test("retained_cell_bytes_are_pinned_and_old_measurement_protocol_cannot_resume", async () => {
  const manifest = JSON.parse(await readFile("docs/_evidence/memory-bench/202/resume-manifest-before-commandcode-panel.json", "utf8"));
  const original = manifest.jobs.find((j) => j.retainedCompletion && j.arm === "full-truncated");
  assert.ok(original);
  const dir = await mkdtemp(join(tmpdir(), "prism-retained-cell-"));
  const bytes = await readFile(original.retainedCompletion.path);
  await writeFile(join(dir, "retained.json"), bytes);
  const job = { ...original, retainedCompletion: { ...original.retainedCompletion, path: "retained.json" } };
  assert.equal(JSON.parse(bytes).usageComplete, false);
  // Historical evidence stays valid as history; the repaired run path must refuse its reuse.
  await assert.rejects(assertBaselineContinuation(job, dir), /checkpoint does not match/);
  await writeFile(join(dir, "retained.json"), Buffer.concat([bytes, Buffer.from(" ")]));
  await assert.rejects(assertBaselineContinuation(job, dir), /bytes changed/);
});

const evidence = async () => {
  const e = await loadReadinessEvidence();
  for (const [key, file] of Object.entries({
    pilotManifest: "manifest.json",
    pilot: "final-results.json",
    coverage: "evidence-coverage.json",
    budget: "budget-accounting.json",
    roles: "role-totals.json",
  }))
    e[key] = JSON.parse(await readFile(`docs/_evidence/memory-bench/202/pilot-v3/${file}`, "utf8"));
  return e;
};

test("baseline_resume_refuses_missing_or_stale_readiness", async () => {
  await assert.rejects(assertBaselineReadiness({ root: "/tmp/prism-readiness-missing" }), /Readiness/);
  const pins = { productHash: "current" };
  const manifest = { executable: true, baselineComplete: false, jobs: [{ subset: "dev" }] };
  const report = { status: "ready", blockers: [], pins, manifestHash: stableHash(manifest) };
  assert.equal(validateBaselineReadiness(report, manifest, pins, []), manifest);
  assert.throws(() => validateBaselineReadiness(report, manifest, { productHash: "changed" }, []), /stale/);
  assert.throws(() => validateBaselineReadiness(report, { ...manifest, ceiling: 2 }, pins, []), /stale/);
  assert.throws(() => validateBaselineReadiness(report, manifest, pins, ["pilot-cells"]), /incomplete/);
});

test("readiness_cannot_pass_with_ineligible_comparator_or_missing_pilot_cell", async () => {
  const input = await evidence();
  assert.ok(!readinessBlockers(input).includes("pilot-cells"));
  input.pilot.cells.pop();
  assert.ok(readinessBlockers(input).includes("pilot-cells"));
  const other = await evidence();
  other.pilot.cells.find((c) => c.config === "full").contextEligibility.eligible = false;
  assert.ok(readinessBlockers(other).includes("comparator-eligibility"));
});

test("readiness_does_not_mark_broad_baseline_complete", async () => {
  const input = await evidence();
  input.budget.totals.missingUsageExchanges = 1;
  input.budget.totals.reservationCharge = 100_000_000;
  input.budget.totals.elapsedMinutesIncludingEngineeringAndProbe = 1000;
  const blockers = readinessBlockers(input);
  assert.ok(blockers.includes("usage-reconciliation"));
  assert.ok(blockers.includes("reservation-ceiling"));
  assert.ok(blockers.includes("elapsed-wall-ceiling"));
  const plan = await readFile("plans/202-Phase-11-Part-O12-Memory-Robustness-And-Recall-Beyond-Full-Context.md", "utf8");
  assert.match(plan, /- \[ \] Task 4: Baseline/);
});

test("readiness_cannot_pass_without_graded_rubric_registration_or_borderline_controls", async () => {
  const input = await evidence();
  input.graded.registration = {};
  assert.ok(readinessBlockers(input).includes("graded-registration"));
  const other = await evidence();
  other.graded.controls = other.graded.controls.filter((c) => c.variant !== "minusOne");
  assert.ok(readinessBlockers(other).includes("borderline-controls"));
});

test("readiness_requires_current_free_routes_and_unexpired_verified_operations", async () => {
  const { operationalBlockers } = await import("./readiness.mjs");
  const { BASELINE_MODELS, BASELINE_JUDGES } = await import("../baseline.mjs");
  const row = (ref) => ({
    ref,
    free: ref.startsWith("openrouter/"),
    status: "passed",
    inputCap: 100000,
    limits: { contextWindow: 128000 },
    parameters: { maxTokens: 8192 },
  });
  const e = {
    pilot: { kind: "202-readiness-pilot-v6" },
    pilotManifest: { answerModel: "commandcode/meta/muse-spark-1.3-contributor" },
    currentHarnessHash: "current",
    verification: { status: "passed", harnessHash: "current" },
    operations: {
      expiresAt: "2099-01-01T00:00:00Z",
      usage: { usageComplete: true },
      models: BASELINE_MODELS.map((m) => row(`${m.provider}/${m.model}`)),
      judges: BASELINE_JUDGES.map((ref) => ({ ...row(ref), positive: true, negative: false })),
    },
  };
  assert.deepEqual(operationalBlockers(e), []);
  const stale = structuredClone(e);
  stale.operations.expiresAt = "2000-01-01T00:00:00Z";
  assert.ok(operationalBlockers(stale).includes("quota-unavailable-or-unverified"));
  const paid = structuredClone(e);
  paid.operations.models[0].ref = "commandcode/paid";
  assert.ok(operationalBlockers(paid).includes("broad-models-panel-context-unverified"));
  const mislabeled = structuredClone(e);
  mislabeled.operations.models.find((r) => r.ref.includes("muse-spark")).free = true;
  assert.ok(operationalBlockers(mislabeled).includes("broad-models-panel-context-unverified"));
  const wrongPilot = structuredClone(e);
  wrongPilot.pilotManifest.answerModel = "commandcode/stealth/glyph-cluster:free";
  assert.ok(operationalBlockers(wrongPilot).includes("fresh-accounted-pilot-required"));
  const code = structuredClone(e);
  code.currentHarnessHash = "changed";
  assert.ok(operationalBlockers(code).includes("workspace-checks-failed"));
  const refused = structuredClone(e);
  refused.operations.finishedAt = "2026-01-01T00:00:00Z";
  refused.quota = { remaining: 0, observedAt: "2026-01-02T00:00:00Z" };
  assert.ok(operationalBlockers(refused).includes("quota-unavailable-or-unverified"));
  refused.operations.finishedAt = "2026-01-03T00:00:00Z";
  assert.deepEqual(operationalBlockers(refused), []);
  const partial = structuredClone(e);
  partial.operations.usage.usageComplete = false;
  assert.ok(operationalBlockers(partial).includes("probe-usage-reconciliation"));
});

test("stopped_campaign_carryover_preserves_unknown_reservations_without_double_counting", async () => {
  const { continuationCharge } = await import("./readiness.mjs");
  const stopped = {
    status: "stopped-by-owner",
    priorReservation: 12,
    legacy: [],
    attempts: [
      { reservedInputTokens: 100, confirmedInputTokens: 7, usageComplete: true },
      { reservedInputTokens: 20, usageComplete: false },
    ],
  };
  assert.equal(continuationCharge(10, 2, null), 12);
  assert.equal(continuationCharge(10, 2, stopped), 39);
  assert.throws(() => continuationCharge(10, 2, { ...stopped, priorReservation: 99 }), /carryover/);
  assert.throws(() => continuationCharge(10, 2, { ...stopped, status: "active" }), /carryover/);
});

test("owner_closed_screen_cannot_be_reopened_by_refreshing_admission", async () => {
  const { operationalBlockers } = await import("./readiness.mjs");
  const { BASELINE_MODELS, BASELINE_JUDGES } = await import("../baseline.mjs");
  const row = (ref) => ({
    ref,
    free: false,
    status: "passed",
    inputCap: 100000,
    limits: { contextWindow: 128000 },
    parameters: { maxTokens: 8192 },
  });
  const e = {
    pilot: { kind: "202-readiness-pilot-v6" },
    pilotManifest: { answerModel: "commandcode/meta/muse-spark-1.3-contributor" },
    currentHarnessHash: "current",
    verification: { status: "passed", harnessHash: "current" },
    operations: {
      expiresAt: "2099-01-01T00:00:00Z",
      usage: { usageComplete: true },
      models: BASELINE_MODELS.map((m) => row(`${m.provider}/${m.model}`)),
      judges: BASELINE_JUDGES.map((ref) => ({ ...row(ref), positive: true, negative: false })),
    },
  };
  assert.deepEqual(operationalBlockers(e), []);
  e.screenClosure = { status: "closed-by-owner", acceptedCells: 23, originallyPlannedCells: 25 };
  assert.ok(operationalBlockers(e).includes("screen-closed-by-owner"));
});

test("readiness_refuses_product_hash_without_cache_stability_record", async () => {
  const { CACHE_STABILITY, CACHE_STABILITY_TESTS, assertCacheStabilityPin, parseJunit, writeCacheStabilityRecord } = await import(
    "./readiness.mjs"
  );
  const { PREFIX_PRODUCT_PATHS, sourceFingerprint } = await import("../acceptance.mjs");
  const root = await mkdtemp(join(tmpdir(), "prism-cache-pin-"));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(root, PREFIX_PRODUCT_PATHS[0]), { recursive: true });
  await mkdir(join(root, CACHE_STABILITY), { recursive: true });
  const source = join(root, PREFIX_PRODUCT_PATHS[0], "index.ts");
  await writeFile(source, "export const product = 1;\n");
  const productHash = await sourceFingerprint(PREFIX_PRODUCT_PATHS, root);
  const manifest = { productHash };
  await assert.rejects(assertCacheStabilityPin(manifest, { root }), /cache-stability-record-missing/);

  const equivalencePath = join(root, CACHE_STABILITY, "equivalence.json");
  await writeFile(equivalencePath, `${JSON.stringify({ status: "different", post: { productHash }, mergeWithPreChangeCells: false })}\n`);
  const green = { pass: CACHE_STABILITY_TESTS.length, fail: 0, skip: 0, passed: [...CACHE_STABILITY_TESTS] };
  assert.equal((await writeCacheStabilityRecord({ root, run: () => ({ ...green, fail: 1 }) })).status, "failed");
  await assert.rejects(assertCacheStabilityPin(manifest, { root }), /cache-stability-suite-failed/);
  assert.equal((await writeCacheStabilityRecord({ root, run: () => ({ ...green, passed: green.passed.slice(1) }) })).status, "failed");
  assert.equal((await writeCacheStabilityRecord({ root, run: () => green })).status, "passed");
  await assertCacheStabilityPin(manifest, { root });
  // Any manifest hash other than the pinned one is refused, wherever its builder keeps it.
  await assert.rejects(assertCacheStabilityPin({ productHash: "other" }, { root }), /cache-stability-manifest-unpinned/);
  await assert.rejects(assertCacheStabilityPin({ sourceHashes: { product: "other" } }, { root }), /cache-stability-manifest-unpinned/);
  await assert.rejects(assertCacheStabilityPin({ product: { hash: "other" } }, { root }), /cache-stability-manifest-unpinned/);
  // The pre-fix arm of a prefix comparison legitimately has a different product hash.
  await assertCacheStabilityPin({ prefix: { productHash: "pre-fix", postfixProductHash: productHash } }, { root });
  // An edited equivalence file, or an edited product, breaks the pin.
  await writeFile(equivalencePath, `${JSON.stringify({ status: "identical", post: { productHash }, mergeWithPreChangeCells: false })}\n`);
  await assert.rejects(assertCacheStabilityPin(manifest, { root }), /cache-stability-equivalence-missing/);
  await writeCacheStabilityRecord({ root, run: () => green });
  await writeFile(source, "export const product = 2;\n");
  await assert.rejects(
    assertCacheStabilityPin({ productHash: await sourceFingerprint(PREFIX_PRODUCT_PATHS, root) }, { root }),
    /cache-stability-product-changed/,
  );

  const xml = `<testsuite><testcase name="a" /><testcase name="b"><failure message="x" /></testcase><testcase name="c"><skipped /></testcase></testsuite>`;
  assert.deepEqual(parseJunit(xml), { pass: 1, fail: 1, skip: 1, passed: ["a"] });
});

test("slimmed_record_lists_every_removal_and_passes_cache_pin", async () => {
  const { CACHE_STABILITY, REMOVAL_GOLDEN, SLIMMED, SLIMMED_OUTCOMES, cacheStabilityBlockers, slimmedRecordBlockers } = await import(
    "./readiness.mjs"
  );
  const { createHash } = await import("node:crypto");
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const read = (file) => readFile(file, "utf8");
  const record = JSON.parse(await read(`${SLIMMED}/record.json`));
  const decisions = JSON.parse(await read("docs/_evidence/memory-bench/210/decisions.json"));
  // The slimmed record is plan 210's `P` baseline: it is checked against the attestation of its own product, the copy
  // kept beside it. The live 202 pin moved on (plan 216 Task 8 re-attested it to the memory-system LTM product).
  const equivalenceText = await read(`${SLIMMED}/equivalence.json`);
  assert.notEqual(sha(equivalenceText), sha(await read(`${CACHE_STABILITY}/equivalence.json`)));
  const input = {
    record,
    decisions,
    goldenSha256: sha(await read(REMOVAL_GOLDEN)),
    equivalenceSha256: sha(equivalenceText),
  };
  assert.deepEqual(slimmedRecordBlockers(input), []);
  // Every one of the 14 removals is listed once, with its evidence and its effect on the presets.
  assert.equal(record.removals.length, 14);
  assert.deepEqual(Object.keys(SLIMMED_OUTCOMES).sort(), [...decisions.removals].sort());
  // The record pins a product, and the 202 cache-stability pin accepts it: the prefix suite is green and the equivalence
  // attestation names this product hash.
  const equivalence = JSON.parse(equivalenceText);
  assert.equal(equivalence.post.productHash, record.productHash);
  assert.deepEqual(
    cacheStabilityBlockers({
      record: {
        status: record.cacheStability.status,
        suite: record.cacheStability.suite,
        productHash: record.productHash,
        equivalence: record.cacheStability.equivalence,
      },
      equivalence,
      equivalenceSha256: sha(equivalenceText),
      productHash: record.productHash,
    }),
    [],
  );
  // A dropped removal, an edited golden or a failed pin is named.
  assert.ok(
    slimmedRecordBlockers({ ...input, record: { ...record, removals: record.removals.slice(1) } }).includes(
      "slimmed-removals-differ-from-the-decision-record",
    ),
  );
  assert.ok(slimmedRecordBlockers({ ...input, goldenSha256: "other" }).includes("slimmed-golden-changed"));
  assert.ok(
    slimmedRecordBlockers({ ...input, record: { ...record, cacheStability: { ...record.cacheStability, status: "failed" } } }).includes(
      "slimmed-cache-pin-failed",
    ),
  );
  assert.ok(slimmedRecordBlockers({ ...input, equivalenceSha256: "other" }).includes("slimmed-cache-pin-failed"));
  assert.deepEqual(slimmedRecordBlockers({ ...input, record: undefined }), ["slimmed-record-missing"]);
});

/** A small committed tree a freeze accepts: one file per frozen path, one gate, one plan, a passing pin and A-dev report. */
async function freezeFixture() {
  const { execFileSync } = await import("node:child_process");
  const { mkdir } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const readiness = await import("./readiness.mjs");
  const { FROZEN_PRODUCT_PATHS, frozenProductFingerprint } = await import("../product-fingerprint.mjs");
  const { PREFIX_PRODUCT_PATHS, sourceFingerprint } = await import("../acceptance.mjs");
  const root = await mkdtemp(join(tmpdir(), "prism-freeze-"));
  const put = async (path, body) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof body === "string" ? body : `${JSON.stringify(body)}\n`);
  };
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "pipe" });
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture", "--no-verify", "--no-gpg-sign");
  };
  for (const path of FROZEN_PRODUCT_PATHS) await put(`${path}/index.ts`, "export const product = 1;\n");
  await put(`${PREFIX_PRODUCT_PATHS[0]}/index.ts`, "export const ltm = 1;\n");
  await put("scripts/memory-bench/run.mjs", "export {};\n");
  await put("plans/217-Stm.md", "# 217\n");
  await put("verdicts.json", { status: "miss", memoryModelCriteriaHash: "c", rows: [{ row: "S1", status: "miss" }] });
  await put("owner-gate.json", { approved: true });
  const later = { feature: "x", gate: "M-1", plan: "217", arm: "a", verdict: "keep", date: "2026-01-01" };
  await put("docs/_evidence/memory-bench/210/decisions.json", { removals: [], laterGates: [later] });
  // The slimmed record's own checks are covered above; here it only has to pass.
  const green = {
    pass: readiness.FREEZE_PREFIX_TESTS.length,
    fail: 0,
    skip: 0,
    passed: [...readiness.FREEZE_PREFIX_TESTS],
  };
  const { createHash } = await import("node:crypto");
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  await put(readiness.REMOVAL_GOLDEN, "{}");
  const equivalence = { status: "different", mergeWithPreChangeCells: false };
  await put(`${readiness.SLIMMED}/equivalence.json`, JSON.stringify(equivalence));
  await put(`${readiness.SLIMMED}/record.json`, {
    removals: [],
    byteIdenticalTest: { sha256: sha("{}") },
    cacheStability: { status: "passed", suite: green, equivalence: { ...equivalence, sha256: sha(JSON.stringify(equivalence)) } },
  });
  const attest = async () => {
    const productHash = await sourceFingerprint(PREFIX_PRODUCT_PATHS, root);
    await put(`${readiness.CACHE_STABILITY}/equivalence.json`, { ...equivalence, post: { productHash } });
    await readiness.writeCacheStabilityRecord({ root, run: () => green });
  };
  await attest();
  const report = async (over = {}) =>
    put("a-dev.json", { frozenProductHash: await frozenProductFingerprint(root), verdict: "pass", ...over });
  await report();
  const defaults = { observational: { stm: true }, fabric: { on: true } };
  await put("scripts/memory-bench/defaults.json", { defaults });
  git("init", "-q");
  commit();
  const options = {
    root,
    out: "freeze/record.json",
    run: () => green,
    defaults: async () => ({ ...defaults, presets: {} }),
    table: {
      aDevReport: "a-dev.json",
      ownerItems: [{ id: "margin", question: "?", answer: "yes", by: "owner", decidedAt: "2026-01-01" }],
      sources: [{ id: "M-1", group: "gate", plans: ["217"], label: "Gate M-1", path: "verdicts.json", gate: "M-1", verdicts: true }],
    },
    criteria: undefined,
  };
  // The real criteria file is verified; the fixture reads only its first gate's evidence.
  const { MEMORY_MODEL_CRITERIA } = await import("../robustness.mjs");
  for (const [gate, spec] of Object.entries(MEMORY_MODEL_CRITERIA.gates)) {
    if (typeof spec !== "object" || gate === "A") continue;
    await put(spec.record, { gate });
    if (gate !== "M-1") options.table.sources.push({ ...options.table.sources[0], id: gate, gate });
  }
  commit();
  const blockers = async (over = {}) => {
    try {
      await readiness.writeFreezeRecord({ ...options, ...over });
      return [];
    } catch (error) {
      if (!error.blockers) throw error;
      return error.blockers;
    }
  };
  return { root, put, commit, attest, report, options, blockers, green, readiness, later };
}

test("freeze_record_lists_every_plan_change_and_gate_verdict", async () => {
  const { FREEZE_PREFIX_SUITE, freezeSources } = await import("./readiness.mjs");
  const { default: table } = await import("./freeze-sources.json", { with: { type: "json" } });
  const { MEMORY_MODEL_CRITERIA } = await import("../robustness.mjs");
  const { createHash } = await import("node:crypto");
  // The checked-in table against this tree: nothing missing, and every plan and development gate has a row.
  const { sources, gates, plans, problems } = await freezeSources(".");
  assert.deepEqual(problems, []);
  for (const plan of ["202", "209", "210", "216", "217", "218.2", "219.1", "220.1", "222", "223", "223.1"])
    assert.ok(plans.includes(plan) && sources.some((source) => source.plans.includes(plan)), `plan ${plan} is listed`);
  assert.deepEqual(
    Object.keys(gates).sort(),
    Object.keys(MEMORY_MODEL_CRITERIA.gates)
      .filter((gate) => !["A", "rule"].includes(gate))
      .sort(),
  );
  const own = (id) => sources.find((source) => source.id === id);
  assert.equal(own("210-removals").values.removals.length, 14);
  assert.ok(own("202-levers").values.closure.length > 0);
  assert.match(own("209-tuning").note, /none/);
  assert.equal(gates["M-3"].verdicts[0].rows.R6, "miss");
  assert.match(gates["M-2"].disposition, /dropped/);
  assert.equal(gates["K-1"].verdicts[0].outcomeClass, "harmful");
  // Gate M-T has no verdicts file: its verdicts are the later-gate rows, the deferred ones included.
  assert.ok(gates["M-T"].laterGates.some((row) => row.gate === "M-T (deferred rows)"));
  // Both earlier measured products are named, from their own manifests.
  assert.match(own("223-0.5-product").values.productHash, /^26d6f212/);
  // No hash is written by hand: the table holds none, and each one is the file's.
  assert.doesNotMatch(JSON.stringify(table), /[0-9a-f]{40}/);
  for (const source of sources)
    assert.equal(
      source.sha256,
      createHash("sha256")
        .update(await readFile(source.path))
        .digest("hex"),
    );
  // A plan or gate nobody listed, a file that is gone and a value that moved are each named.
  const without = (test) => ({ ...table, sources: table.sources.filter((row) => !test(row)) });
  assert.ok((await freezeSources(".", { table: without((row) => row.gate === "M-5") })).problems.includes("freeze-gate-unlisted:M-5"));
  assert.ok(
    (await freezeSources(".", { table: without((row) => row.plans.includes("217")) })).problems.includes("freeze-plan-unlisted:217"),
  );
  const altered = (over) => ({ ...table, sources: [{ ...table.sources[0], ...over }, ...table.sources.slice(1)] });
  assert.deepEqual((await freezeSources(".", { table: altered({ path: "gone.json" }) })).problems, ["freeze-source-missing:gone.json"]);
  assert.deepEqual((await freezeSources(".", { table: altered({ read: { closure: "gone" } }) })).problems, [
    "freeze-source-value-missing:202-levers.closure",
  ]);

  // One verdict file of a gate that has several, and a verdict row without a status, are named too.
  assert.deepEqual((await freezeSources(".", { table: without((row) => row.id === "M-5-rerun2") })).problems, [
    "freeze-verdicts-unlisted:docs/_evidence/memory-bench/memory-model/M-5/verdicts-rerun2.json",
  ]);
  const holed = await freezeFixture();
  await holed.put("holed.json", { status: "miss", memoryModelCriteriaHash: "c", rows: [{ row: "S1", status: "miss" }, { row: "S2" }] });
  holed.options.table.sources[0].path = "holed.json";
  holed.commit();
  assert.deepEqual(await holed.blockers(), ["freeze-source-value-missing:M-1.rows.S2"]);
  await holed.put("docs/_evidence/memory-bench/210/decisions.json", { removals: [] });
  holed.commit();
  assert.ok((await holed.blockers()).includes("freeze-source-value-missing:laterGates"));

  // A tree that passes writes the record; a second freeze is not refused for the first one's file.
  const f = await freezeFixture();
  assert.deepEqual(await f.blockers(), []);
  assert.deepEqual(await f.blockers(), []);
  const record = JSON.parse(await readFile(join(f.root, "freeze/record.json"), "utf8"));
  const { frozenProductFingerprint } = await import("../product-fingerprint.mjs");
  assert.equal(record.product.frozen.hash, await frozenProductFingerprint(f.root));
  assert.match(record.commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(record.gates["M-1"].verdicts[0].rows, { S1: "miss" });
  assert.deepEqual(record.gates["M-1"].laterGates, [f.later]);
  assert.deepEqual(record.plans, ["217"]);
  assert.equal(record.aDev.verdict, "pass");
  assert.equal(record.defaults.observational.stm, true);
  assert.deepEqual(record.cacheStability.suite.files, FREEZE_PREFIX_SUITE);
  assert.ok(FREEZE_PREFIX_SUITE.includes("packages/memory/system/src/session/__tests__/prefix-stability.test.ts"));
});

test("freeze_refuses_product_without_cache_stability_record", async () => {
  const { CACHE_STABILITY, CACHE_STABILITY_TESTS, assertFreezePin, freezeBlockers } = await import("./readiness.mjs");
  const { frozenProductFingerprint } = await import("../product-fingerprint.mjs");
  const { PREFIX_PRODUCT_PATHS } = await import("../acceptance.mjs");
  const { createHash } = await import("node:crypto");
  const { unlink } = await import("node:fs/promises");
  // Nothing given is nothing proven.
  for (const blocker of [
    "tree-state-unknown",
    "cache-stability-record-missing",
    "freeze-prefix-suite-failed",
    "memory-model-criteria-not-verified",
    "owner-decisions-not-read",
    "a-dev-report-missing",
  ])
    assert.ok(freezeBlockers().includes(blocker));

  const f = await freezeFixture();
  // A red suite, or one that never ran the session tiers' prefix tests, refuses even with a passing record on disk.
  assert.deepEqual(await f.blockers({ run: () => ({ ...f.green, fail: 1 }) }), ["freeze-prefix-suite-failed"]);
  assert.deepEqual(await f.blockers({ run: () => ({ ...f.green, passed: CACHE_STABILITY_TESTS }) }), ["freeze-prefix-suite-failed"]);

  const manifest = async (over = {}) => ({
    frozenProductHash: await frozenProductFingerprint(f.root),
    productHash: "whole product",
    ...over,
  });
  await assertFreezePin(await manifest(), { gate: "A-dev", root: f.root });
  await assert.rejects(
    assertFreezePin(await manifest({ frozenProductHash: "old" }), { gate: "A-dev", root: f.root }),
    /freeze-manifest-unpinned/,
  );
  await assert.rejects(assertFreezePin(await manifest(), { root: f.root }), /gate must be A-dev or A/);
  // Gate A needs the record of this product, named by its bytes.
  const gateA = { gate: "A", root: f.root, record: f.options.out };
  await assert.rejects(assertFreezePin(await manifest(), gateA), /freeze-record-missing/);
  assert.deepEqual(await f.blockers(), []);
  await assert.rejects(assertFreezePin(await manifest(), gateA), /freeze-manifest-record-unpinned/);
  const freezeRecordSha256 = createHash("sha256")
    .update(await readFile(join(f.root, f.options.out)))
    .digest("hex");
  await assertFreezePin(await manifest({ freezeRecordSha256 }), gateA);

  // A product change after the attestation breaks the cache pin and the A-dev report's product, and both gates refuse.
  await f.put(`${PREFIX_PRODUCT_PATHS[0]}/index.ts`, "export const ltm = 2;\n");
  f.commit();
  assert.deepEqual(await f.blockers(), [
    "cache-stability-product-changed",
    "cache-stability-equivalence-missing",
    "a-dev-report-of-another-product",
  ]);
  await assert.rejects(
    assertFreezePin(await manifest({ freezeRecordSha256 }), gateA),
    /cache-stability-product-changed.*freeze-product-changed/,
  );
  await unlink(join(f.root, CACHE_STABILITY, "record.json"));
  f.commit();
  assert.ok((await f.blockers()).includes("cache-stability-record-missing"));
  await assert.rejects(assertFreezePin(await manifest(), { gate: "A-dev", root: f.root }), /cache-stability-record-missing/);
});

test("freeze_refuses_a_dirty_tree_or_an_open_owner_decision", async () => {
  const { existsSync } = await import("node:fs");
  const { openOwnerVerdicts } = await import("./readiness.mjs");
  const f = await freezeFixture();
  await f.put("notes.txt", "untracked\n");
  assert.deepEqual(await f.blockers(), ["tree-dirty:1"]);
  assert.equal(existsSync(join(f.root, "freeze/record.json")), false, "a refused freeze writes nothing");
  f.commit();
  // A git-ignored file inside a frozen path is in the hash and in no commit.
  await f.put(".gitignore", "*.d.ts\n");
  await f.put("src/emitted.d.ts", "export {};\n");
  f.commit();
  assert.deepEqual(await f.blockers(), ["frozen-paths-hold-ignored-files:1", "a-dev-report-of-another-product"]);
  await f.report();
  f.commit();
  assert.deepEqual(await f.blockers(), ["frozen-paths-hold-ignored-files:1"]);

  const g = await freezeFixture();
  const item = g.options.table.ownerItems[0];
  for (const over of [{ answer: null }, { by: null }, { decidedAt: null }])
    assert.deepEqual(await g.blockers({ table: { ...g.options.table, ownerItems: [{ ...item, ...over }] } }), [
      "owner-decision-open:margin",
    ]);
  const handed = { ...g.later, verdict: "to the owner, stays on until then" };
  await g.put("docs/_evidence/memory-bench/210/decisions.json", { removals: [], laterGates: [handed] });
  g.commit();
  assert.deepEqual(await g.blockers(), ["owner-decision-open:x"]);
  // A later verdict closes it only when it is the owner's.
  assert.deepEqual(openOwnerVerdicts([handed, { ...g.later, verdict: "keep at its default" }]), ["x"]);
  assert.deepEqual(openOwnerVerdicts([handed, { ...g.later, verdict: "keep on (owner, 2026-12-27)" }]), []);
  // Naming the owner is not the owner's decision: an older decision quoted in passing, or a reminder, leaves it open.
  for (const verdict of ["LoCoMo not run (owner cut 2025-12-04)", "still waiting for the owner", "the owner has not decided"])
    assert.deepEqual(openOwnerVerdicts([handed, { ...g.later, verdict }]), ["x"], verdict);
  await g.put("docs/_evidence/memory-bench/210/decisions.json", { removals: [], laterGates: [g.later] });
  // An A-dev report short of a pass stands only on the owner's recorded acceptance.
  await g.report({ verdict: "not-decided" });
  g.commit();
  assert.deepEqual(await g.blockers(), ["a-dev-report-not-accepted"]);
  await g.report({ verdict: "not-decided", ownerAcceptance: { by: "owner", at: "2026-12-27", text: "accepted" } });
  g.commit();
  assert.deepEqual(await g.blockers(), []);
  assert.deepEqual(await g.blockers({ table: { ...g.options.table, aDevReport: "gone.json" } }), ["a-dev-report-missing"]);
});

test("freeze_refuses_ignored_evidence_and_an_out_path_that_is_not_its_own", async () => {
  const f = await freezeFixture();
  // `git status` is silent about ignored files: the record would cite evidence that no commit holds.
  await f.put(".gitignore", "hidden.json\n");
  await f.put("hidden.json", { status: "pass", memoryModelCriteriaHash: "c", rows: [{ row: "S1", status: "pass" }] });
  f.commit();
  const [first, ...rest] = f.options.table.sources;
  const table = { ...f.options.table, sources: [{ ...first, path: "hidden.json" }, ...rest] };
  assert.deepEqual(await f.blockers({ table }), ["freeze-source-ignored:hidden.json"]);
  // The dirty-tree check skips the record's own path, so that path may not hide a changed file or overwrite one.
  const product = "packages/memory/core/src/index.ts";
  const bytes = await readFile(join(f.root, product), "utf8");
  assert.deepEqual(await f.blockers({ out: product }), ["freeze-out-inside-a-hashed-path"]);
  assert.equal(await readFile(join(f.root, product), "utf8"), bytes);
  await f.put("verdicts.json", { status: "pass", memoryModelCriteriaHash: "c", rows: [{ row: "S1", status: "pass" }] });
  assert.deepEqual(await f.blockers({ out: "verdicts.json" }), ["freeze-out-is-another-file"]);
  assert.deepEqual(await f.blockers(), ["tree-dirty:1"]);
  f.commit();
  // A tampered record at its own path is replaced, not trusted.
  await f.put(f.options.out, { kind: "223-freeze-record", product: { frozen: { hash: "forged" } } });
  assert.deepEqual(await f.blockers(), []);
  assert.doesNotMatch(await readFile(join(f.root, f.options.out), "utf8"), /forged/);
});

test("a_test_only_change_keeps_the_frozen_hash_and_still_needs_a_new_attestation_inside_ltm", async () => {
  const f = await freezeFixture();
  const { frozenProductFingerprint } = await import("../product-fingerprint.mjs");
  const before = await frozenProductFingerprint(f.root);
  await f.put("packages/memory/system/src/session/__tests__/x.test.ts", "export {};\n");
  f.commit();
  assert.deepEqual(await f.blockers(), []);
  // The 202 pin counts ltm's test files, so it asks for a new attestation; the A-dev report stays valid.
  await f.put("packages/memory/system/src/ltm/__tests__/x.test.ts", "export {};\n");
  f.commit();
  assert.deepEqual(await f.blockers(), ["cache-stability-product-changed", "cache-stability-equivalence-missing"]);
  await f.attest();
  f.commit();
  assert.deepEqual(await f.blockers(), []);
  assert.equal(await frozenProductFingerprint(f.root), before);
});

test("freeze_hash_moves_with_core_session_sleep_and_wiki", async () => {
  const { frozenProductFingerprint, frozenProductParts, productFingerprint, PRODUCT_PATHS } = await import("../product-fingerprint.mjs");
  const { HARNESS_PATHS, MEMORY_PRODUCT_PATHS, PREFIX_PRODUCT_PATHS, sourceFingerprint } = await import("../acceptance.mjs");
  const f = await freezeFixture();
  const seen = new Set([await frozenProductFingerprint(f.root)]);
  for (const path of [
    "packages/memory/core/src/sqlite/store.ts",
    "packages/memory/system/src/session/workers/stm.ts",
    "packages/memory/system/src/sleep/pack.ts",
    "packages/memory/system/src/ltm/recall.ts",
    "packages/knowledge/wiki/src/extension.ts",
    "src/agent.ts",
  ]) {
    await f.put(path, "export const changed = true;\n");
    const hash = await frozenProductFingerprint(f.root);
    assert.ok(!seen.has(hash), `${path} moves the frozen hash`);
    seen.add(hash);
  }
  // A test file moves nothing.
  const before = await frozenProductFingerprint(f.root);
  await f.put("packages/memory/system/src/sleep/__tests__/pack.test.ts", "export {};\n");
  assert.equal(await frozenProductFingerprint(f.root), before);
  // The older hashes keep their paths: a wiki change is invisible to them, and only the wiki part of the frozen hash moves.
  const old = await productFingerprint(f.root);
  const parts = await frozenProductParts(f.root);
  await f.put("packages/knowledge/wiki/src/curate.ts", "export {};\n");
  assert.equal(await productFingerprint(f.root), old);
  const moved = await frozenProductParts(f.root);
  assert.deepEqual(
    Object.keys(parts).filter((path) => parts[path] !== moved[path]),
    ["packages/knowledge/wiki/src"],
  );
  assert.deepEqual(PRODUCT_PATHS, MEMORY_PRODUCT_PATHS);
  assert.deepEqual(PREFIX_PRODUCT_PATHS, ["packages/memory/system/src/ltm"]);
  // The harness hash leaves out run-time scratch, in the bench folder only.
  const harness = await sourceFingerprint(HARNESS_PATHS, f.root);
  await f.put("scripts/memory-bench/.cache/memory-bench/store.sqlite", "scratch\n");
  await f.put("scripts/memory-bench/external/x/__pycache__/y.pyc", "scratch\n");
  assert.equal(await sourceFingerprint(HARNESS_PATHS, f.root), harness);
  await f.put("scripts/memory-bench/external/x/y.py", "pass\n");
  assert.notEqual(await sourceFingerprint(HARNESS_PATHS, f.root), harness);
  const core = await sourceFingerprint(["packages/memory/core/src"], f.root);
  await f.put("packages/memory/core/src/.cache/z.ts", "export {};\n");
  assert.notEqual(await sourceFingerprint(["packages/memory/core/src"], f.root), core);
});
