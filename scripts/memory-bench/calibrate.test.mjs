import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSnapshot, memoryConfigs } from "./ablations.mjs";
import { calibrateConsolidation, calibrateFiles, calibrateInjection, calibrateRetention } from "./calibrate.mjs";
import defaults from "./defaults.json" with { type: "json" };
import { parseArgs, runBench } from "./run.mjs";

test("retention_fit_enforces_regret_constraint_and_rejects_empty_denominators", () => {
  const reports = [
    { policyHash: "a".repeat(64), status: "completed", metrics: { archiveRegret: 0.03, graveyardIndex: 0 } },
    { policyHash: "b".repeat(64), status: "completed", metrics: { archiveRegret: 0.02, graveyardIndex: 0.1 } },
    { policyHash: "c".repeat(64), status: "completed", metrics: { archiveRegret: null, graveyardIndex: 0 } },
    { policyHash: "d".repeat(64), status: "failed", metrics: { archiveRegret: 0, graveyardIndex: 0 } },
  ];
  assert.equal(calibrateRetention(reports).selected.policyHash, "b".repeat(64));
  assert.equal(calibrateRetention([reports[0], reports[2]]).selected, null);
  assert.throws(() => calibrateRetention([{ ...reports[0], metrics: { archiveRegret: 0, graveyardIndex: -1 } }]));
});

test("config_defaults_match_evidence", () => {
  assert.deepEqual(defaultSnapshot(), defaults.defaults);
  assert.match(defaults.status, /provisional/);
});

test("calibration_preserves_field_audit_and_refuses_missing_cosine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prism-calibration-"));
  try {
    const pairs = join(dir, "pairs.jsonl"),
      goldReport = join(dir, "gold.json");
    await writeFile(pairs, `${JSON.stringify({ dice: 0.8, sameNote: true })}\n`);
    await writeFile(
      goldReport,
      JSON.stringify({
        dataset: "a".repeat(64),
        provenance: "synthetic-construction",
        provisional: false,
        duplicateAudit: { fields: { sameNote: { provisional: true, n: 0, kappa: null, errorRate: null, text: "private audit notes" } } },
      }),
    );
    const result = await calibrateFiles({ kind: "consolidation", pairs, goldReport });
    assert.equal(result.provisional, true);
    assert.equal(result.audit.provisional, true);
    assert.ok(!JSON.stringify(result).includes("private audit notes"));
    await assert.rejects(calibrateFiles({ kind: "consolidation", pairs, goldReport, mode: "hybrid" }));
    await assert.rejects(calibrateFiles({ kind: "consolidation", pairs }));
    const replay = {
      suite: "lifecycle-replay",
      status: "completed",
      calls: { extractor: 0 },
      policyHash: "b".repeat(64),
      metrics: { archiveRegret: 0, graveyardIndex: 0.2 },
    };
    const replayPath = join(dir, "replay.json");
    await writeFile(replayPath, JSON.stringify([replay]));
    assert.equal((await calibrateFiles({ kind: "retention", reports: [replayPath] })).selected.graveyardIndex, 0.2);
    await writeFile(replayPath, JSON.stringify({ ...replay, calls: { extractor: 1 } }));
    await assert.rejects(calibrateFiles({ kind: "retention", reports: [replayPath] }), /warm/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("memory_bench_calibrate_picks_lowest_bin_at_half_used_rate", () => {
  const result = calibrateInjection([
    { coverage: 0.05, label: "irrelevant" },
    { coverage: 0.25, label: "used" },
    { coverage: 0.28, label: "irrelevant" },
    { coverage: 1, label: "used" },
    { coverage: null, label: "used" },
  ]);
  assert.equal(result.floor, 0.2);
  assert.equal(result.bins[2].usedRate, 0.5);
  assert.equal(result.bins[9].n, 1);
  assert.equal(result.excluded, 1);
  assert.equal(calibrateInjection([]).floor, null);
  assert.throws(() => calibrateInjection([{ coverage: 1.1, label: "used" }]));
});

test("memory_bench_calibrate_consolidation_threshold_meets_precision_floor", () => {
  const rows = [
    { dice: 0.2, sameNote: false },
    { dice: 0.6, sameNote: false },
    { dice: 0.7, sameNote: true },
    { dice: 0.8, sameNote: true },
    { dice: 0.9, sameNote: true },
  ];
  const result = calibrateConsolidation(rows);
  assert.equal(result.threshold, 0.7);
  assert.equal(result.selected.precision, 1);
  assert.equal(result.selected.f1, 1);
  assert.equal(calibrateConsolidation([{ dice: 1, sameNote: false }]).threshold, null);
  assert.throws(() => calibrateConsolidation([{ dice: 0.5, sameNote: "yes" }]));
  assert.throws(() => calibrateConsolidation(rows, { mode: "hybrid" }));
  assert.equal(
    calibrateConsolidation(
      [
        { cosine: -0.5, sameNote: false },
        { cosine: 0.8, sameNote: true },
      ],
      { mode: "hybrid" },
    ).threshold,
    0.8,
  );
});

test("memory_bench_ablate_flag_toggles_feature", async () => {
  const options = parseArgs(["--offline", "--config", "fabric", "--ablate", "fabric.inject=off", "--ablate", "fabric.directory=off"]);
  const report = await runBench(options);
  // The bench's `fabric.inject` path lands on the product's `delivery.priming.inject` (plan 220 Task 5).
  assert.equal(report.memoryConfig.fabric.delivery.priming.inject, false);
  assert.equal(report.memoryConfig.fabric.delivery.priming.directory, false);
  assert.equal(report.injections.length, 0);
  assert.equal(report.recallCalls, 0);
  assert.deepEqual(report.ablations, options.ablate);
  const on = memoryConfigs({ config: "fabric", ablate: ["fabric.inject.budgetTokens=1200", "fabric.inject.query=user"] });
  assert.equal(on.fabric.delivery.priming.inject.budgetTokens, 1200);
  assert.equal(on.fabric.delivery.priming.inject.query, "user");
  assert.throws(() => memoryConfigs({ config: "full", ablate: ["fabric.inject=off"] }));
  assert.throws(() => memoryConfigs({ config: "fabric", ablate: ["fabric.stem=off"] }));
  assert.throws(() => memoryConfigs({ config: "fabric", ablate: ["fabric.inject.budgetTokens=-1"] }));
  assert.throws(() => memoryConfigs({ config: "fabric", ablate: ["fabric.tools.root=/tmp"] }));
  assert.throws(() => memoryConfigs({ config: "fabric", ablate: ["fabric.inject=off", "fabric.inject.query=user"] }));
  // Plan 210 Task 7 removed `consolidate.decider`: it is no longer an ablation path.
  assert.throws(
    () => memoryConfigs({ config: "fabric", ablate: ["fabric.consolidate.decider=off"] }),
    /unsupported or conflicting setting/,
  );
  assert.throws(() => memoryConfigs({ config: "fabric-hybrid" }), /fabric-hybrid was removed/);
  assert.throws(() => memoryConfigs({ config: "fabric-agentic", ablate: ["fabric.inject=on"] }));
  // Plan 218.4 removed working memory: the reflector's (WM's) paths are no ablation, and Rehearsal's target no longer
  // has a WM trigger to stay above.
  for (const path of ["om.reflector.observationTokens=5000", "session.wm.triggerTokens=5000", "session.wm.policy=model"])
    assert.throws(() => memoryConfigs({ config: "om", ablate: [path] }), /unsupported or conflicting setting/, path);
  // Plan 219 Task 2: Rehearsal's token target is retired; its backstop and ratio are the ablation paths.
  for (const path of ["om.dropper.targetTokens=5000", "session.rehearsal.targetTokens=5000"])
    assert.throws(() => memoryConfigs({ config: "om", ablate: [path] }), /unsupported or conflicting setting/, path);
  const om = memoryConfigs({ config: "om", ablate: ["session.rehearsal.triggerTokens=5000", "om.dropper.policy=lowest-relevance"] });
  assert.equal(om.observational.rehearsal.triggerTokens, 5000);
  assert.equal(om.observational.rehearsal.policy, "lowest-relevance");
  const policy = { inject: { query: "user" } };
  memoryConfigs({ config: "fabric", ablate: ["fabric.inject.query=task"] }, { lifecycle: true, policy });
  assert.equal(policy.inject.query, "user");
  await assert.rejects(runBench({ replay: "ignored", ablate: ["fabric.inject=off"] }), /use --policy/);
  // Plan 219 Task 3 retired session consolidation: `fabric.promote` and its weights are no ablation path.
  for (const path of ["fabric.promote=off", "fabric.promote.minScore=0", "fabric.promote.weights.explicit=0"])
    assert.throws(() => memoryConfigs({ config: "fabric", ablate: [path] }), /unsupported or conflicting setting/, path);
  await assert.rejects(calibrateFiles({ kind: "promotion" }), /retired by plan 219 Task 3/);
  const lifecycle = await runBench({
    suite: "lifecycle",
    config: "om+fabric",
    offline: true,
    projects: 1,
    sessions: 1,
    ablate: ["om.observer.messageTokens=2"],
  });
  assert.equal(Object.hasOwn(lifecycle.memoryConfig.fabric, "promote"), false);
  assert.equal(lifecycle.memoryConfig.observational.stm.triggerTokens, 2);
});

test("calibration_does_not_promote_sparse_or_unaudited_bins_to_defaults", () => {
  const sparse = calibrateInjection([
    { coverage: 0.25, label: "used" },
    { coverage: 0.25, label: "irrelevant" },
  ]);
  assert.equal(sparse.floor, 0.2, "descriptive hint is retained");
  assert.equal(sparse.eligibleFloor, null);
  assert.equal(sparse.defaultEligible, false);
  const dense = calibrateInjection(Array.from({ length: 20 }, (_, i) => ({ coverage: 0.25, label: i < 12 ? "used" : "irrelevant" })));
  assert.equal(dense.eligibleFloor, 0.2);
  assert.equal(dense.defaultEligible, false, "unaudited bins are not a default");
  const audited = calibrateInjection(
    Array.from({ length: 20 }, (_, i) => ({ coverage: 0.25, label: i < 12 ? "used" : "irrelevant" })),
    { auditedGold: true },
  );
  assert.equal(audited.defaultEligible, true);
});

test("bench_fabric_x_tools_is_the_preset", async () => {
  const { resolveMemoryFabricConfig } = await import("@arnilo/prism-memory-system");
  const { BENCH_SCOPES } = await import("./bench-scope.mjs");
  // The 188.10 Task 9 `fabric-x-tools` arm as it was spelled before the preset existed.
  const accepted = {
    retrieval: "lexical",
    delivery: { priming: { inject: { query: "task", kinds: ["exchange"] } } },
    scopes: BENCH_SCOPES,
    exchanges: {},
  };
  for (const config of ["fabric-x", "fabric-x-tools"]) {
    const arm = memoryConfigs({ config }).fabric;
    assert.equal(arm.preset, "conversational", `${config} is expressed as the preset`);
    const { preset, ...resolved } = resolveMemoryFabricConfig(arm);
    assert.equal(preset.name, "conversational");
    assert.deepEqual(resolved, resolveMemoryFabricConfig(accepted), `${config} resolves to the accepted arm`);
  }
  // An ablation of one nested key starts from the preset's field, as the arm did before the preset.
  const ablated = memoryConfigs({ config: "fabric-x-tools", ablate: ["fabric.inject.budgetTokens=1200"] }).fabric;
  assert.deepEqual(ablated.delivery.priming.inject, { query: "task", kinds: ["exchange"], budgetTokens: 1200 });
});
