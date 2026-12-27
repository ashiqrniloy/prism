/**
 * Plan 208 Task 5: the development screen's manifest and gate. No network, no model call.
 */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { assertCampaignArgv, ontologyJobArgs } from "./campaign.mjs";
import { judgeFamily, resolveJudgePanel } from "./judge.mjs";
import { isCuratorRequest } from "./ontology-arm.mjs";
import {
  assertScreen208Gate,
  assertScreen208Jobs,
  assertScreen208Partition,
  assertScreen222Gate,
  assertScreen222Jobs,
  assertScreen222Partition,
  buildScreen208Manifest,
  buildScreen222Manifest,
  preflightScreen208,
  readScreen222Calibration,
  SCREEN208_JUDGES,
  SCREEN208_MODELS,
  SCREEN208_PAIRED_MODELS,
  SCREEN208_QUICK_QUESTIONS,
  SCREEN208_SERIES_MODEL,
  SCREEN208_SMOKE_MAX_QUESTIONS,
  SCREEN208_SUITES,
  SCREEN222_ARMS,
  SCREEN222_DENSE,
  SCREEN222_JUDGES,
  SCREEN222_MODELS,
  SCREEN222_NOT_APPLICABLE,
  SCREEN222_RERUN_ARMS,
  SCREEN222_RERUN_CLAIMS,
  SCREEN222_SUITES,
  SCREEN222_WORK_ARMS,
  screen208Job,
  screen208Jobs,
  screen208QuickJobs,
  screen208RouteJobs,
  screen208SmokeJobs,
  screen208WorkerJobs,
  screen208WorkerPaths,
  screen222Jobs,
  screen222ManifestHash,
} from "./ontology-screen.mjs";
import { mockCuratorEdits, replay } from "./replay.mjs";
import { threeTierCriteriaHash, verifyThreeTierCriteria } from "./robustness.mjs";
import { parseArgs } from "./run.mjs";

test("plan_208_profile_refuses_heldout_partitions", () => {
  assert.equal(assertScreen208Partition("dev"), "dev");
  for (const partition of ["heldout-a", "heldout-b", "all", undefined])
    assert.throws(() => assertScreen208Partition(partition), /dev partition only/);
  const [job] = screen208Jobs();
  for (const subset of ["heldout-a", "heldout-b"])
    assert.throws(() => assertScreen208Jobs([{ ...job, subset }]), /plan 208 reads dev only/);
  assert.throws(() => assertScreen208Jobs([{ ...job, provider: "openrouter" }]), /not a free Kilo or OpenCode Go job/);
  assert.throws(() => assertScreen208Jobs([{ ...job, freeOnly: false }]), /not a free Kilo or OpenCode Go job/);
  // OpenCode Go runs free only on its `-free` rows.
  assert.throws(() => assertScreen208Jobs([{ ...job, provider: "opencode-go", model: "glm-5" }]), /not a free Kilo or OpenCode Go job/);
});

test("screen_jobs_pair_every_ontology_arm_with_its_base_on_the_same_cohort", () => {
  const jobs = screen208Jobs();
  assert.equal(new Set(jobs.map((job) => job.id)).size, jobs.length, "unique ids");
  // Large runs on Kilo free-only, the third model on OpenCode Go free-only; the paid small slot runs on Command Code.
  assert.ok(jobs.every((job) => job.subset === "dev"));
  const of = (key) => jobs.filter((job) => job.id.startsWith(`208-screen.${key}.`));
  assert.ok(of("large").every((job) => job.provider === "kilo" && job.freeOnly));
  // The small slot runs on Qwen, except MemoryAgentBench-CR, which runs on Muse after Qwen's route refused some of its
  // questions (gate amendment 16); both arms of a pair share the model.
  assert.ok(of("small").every((job) => job.provider === "commandcode" && !job.freeOnly));
  for (const job of of("small"))
    assert.equal(job.model, job.suite === "memoryagentbench-cr" ? "meta/muse-spark-1.2-contributor" : "Qwen/Qwen3.7-Flash", job.id);
  assert.ok(of("beamfree").every((job) => job.provider === "opencode-go" && job.model === "beam-free" && job.freeOnly));
  assert.equal(of("small").length, 6);
  assert.equal(of("beamfree").length, 6, "the third model reads P against P+O on three suites");
  assert.equal(of("large").length, 6, "the large model reads P against P+O only; its trigger-policy arms moved to the series model");
  // The series model (Muse 1.2 Contributor, paid, gate amendment 11) runs the six trigger-policy arms and nothing else.
  assert.ok(
    of("muse").every((job) => job.provider === "commandcode" && job.model === SCREEN208_SERIES_MODEL.model && !job.freeOnly && job.warmup),
  );
  assert.equal(of("muse").length, 6);
  assert.equal(jobs.length, 24);
  assert.ok(
    jobs.filter((job) => !job.warmup).every((job) => job.interleaveAbilities),
    "any prefix is a balanced slice",
  );
  for (const model of SCREEN208_PAIRED_MODELS)
    for (const suite of SCREEN208_SUITES) {
      const base = jobs.find((job) => job.id === `208-screen.${model.key}.P.${suite}`);
      const twin = jobs.find((job) => job.id === `208-screen.${model.key}.P+O.${suite}`);
      assert.ok(base && twin, `${model.key} ${suite} has P and P+O`);
      for (const field of ["suite", "subset", "config", "provider", "model", "judges"]) assert.equal(twin[field], base[field], field);
      assert.equal(base.ontology, undefined);
      assert.equal(twin.ontology, true);
      assert.notEqual(twin.answersDir, base.answersDir, "a pair never shares answer checkpoints");
      assert.notEqual(twin.judgeCacheDir, base.judgeCacheDir);
    }
  // The trigger-policy comparison is the series model's; both series arms see the same warm-up and scored sets.
  const series = jobs.filter((job) => job.warmup);
  assert.deepEqual([...new Set(series.map((job) => job.model))], [SCREEN208_SERIES_MODEL.model]);
  const readTime = series.filter((job) => job.ablate?.length);
  assert.equal(readTime.length, SCREEN208_SUITES.length);
  assert.deepEqual(readTime[0].ablate, ['wiki.consolidate.triggers=["co-read","repair"]']);
  assert.equal(new Set(series.map((job) => job.warmup)).size, 1);
  // The judges are neither answer models nor each other's family.
  const refs = new Set(SCREEN208_MODELS.map((model) => `${model.provider}/${model.model}`));
  assert.ok(jobs[0].judges.split(",").every((judge) => !refs.has(judge)));
});

test("screen_job_flags_reach_run_mjs", () => {
  const job = screen208Job({
    model: SCREEN208_SERIES_MODEL,
    arm: { id: "P+O.series-readtime", ontology: true, series: true, readTimeOnly: true },
    suite: "locomo",
  });
  const options = parseArgs(ontologyJobArgs(job));
  assert.equal(options.ontology, true);
  assert.equal(options.warmup, 2);
  assert.match(options.ontologyArm, /^P\+O\.series-readtime\.muse$/);
});

test("gate_is_bound_to_the_manifest_hash_and_free_kilo_or_an_owner_capped_paid_model", async () => {
  const manifest = await buildScreen208Manifest();
  assert.equal(manifest.executable, false);
  assert.deepEqual(manifest.billing.paidAnswers, ["commandcode/Qwen/Qwen3.7-Flash", "commandcode/meta/muse-spark-1.2-contributor"]);
  assert.deepEqual(manifest.billing.paidFallbacks, []);
  assert.match(manifest.manifestHash, /^[a-f0-9]{64}$/);
  const gate = {
    plan: 208,
    gate: "O-1",
    approved: true,
    approvedBy: "owner",
    text: "Kilo free models only",
    manifestHash: manifest.manifestHash,
    billing: { totalUsd: 0, paidFallbacks: [] },
    amendments: [
      { by: "owner", paidAnswer: { ref: "commandcode/Qwen/Qwen3.7-Flash", usdCap: 25 } },
      { by: "owner", freeAnswers: ["opencode-go/beam-free"] },
      { by: "owner", paidAnswer: { ref: "commandcode/meta/muse-spark-1.2-contributor", uncapped: true } },
    ],
  };
  assert.equal(assertScreen208Gate(gate, manifest), gate);
  // The paid model runs only under an owner amendment with a positive USD cap; a non-Kilo free model only when named.
  assert.throws(() => assertScreen208Gate({ ...gate, amendments: [gate.amendments[1]] }, manifest), /owner-capped paid model/);
  assert.throws(
    () => assertScreen208Gate({ ...gate, amendments: [gate.amendments[0], gate.amendments[2]] }, manifest),
    /beamfree.*owner-named free model/,
  );
  assert.throws(
    () =>
      assertScreen208Gate(
        { ...gate, amendments: [{ by: "owner", paidAnswer: { ref: "commandcode/Qwen/Qwen3.7-Flash", usdCap: 0 } }, gate.amendments[1]] },
        manifest,
      ),
    /owner-capped paid model/,
  );
  // "No cap" must be stated outright: a Muse amendment with neither a USD cap nor `uncapped: true` refuses.
  assert.throws(
    () =>
      assertScreen208Gate(
        {
          ...gate,
          amendments: [
            gate.amendments[0],
            gate.amendments[1],
            { by: "owner", paidAnswer: { ref: "commandcode/meta/muse-spark-1.2-contributor" } },
          ],
        },
        manifest,
      ),
    /(small|muse)\..*owner-capped paid model/,
  );
  assert.throws(
    () => assertScreen208Gate({ ...gate, amendments: [gate.amendments[0], gate.amendments[1]] }, manifest),
    /(small|muse)\..*owner-capped paid model/,
  );
  assert.throws(() => assertScreen208Gate(undefined, manifest), /no gate record/);
  assert.throws(() => assertScreen208Gate({ ...gate, approved: false }, manifest), /not approved/);
  assert.throws(() => assertScreen208Gate({ ...gate, approvedBy: "agent" }, manifest), /not approved by the owner/);
  assert.throws(() => assertScreen208Gate({ ...gate, manifestHash: "0".repeat(64) }, manifest), /changed manifest is a refusal/);
  assert.throws(() => assertScreen208Gate({ ...gate, billing: { totalUsd: 0, paidFallbacks: ["x"] } }, manifest), /no paid fallback/);
  assert.throws(
    () => assertScreen208Gate(gate, { ...manifest, jobs: [{ ...manifest.jobs[0], provider: "hyper" }] }),
    /not a free Kilo job/,
  );
  assert.throws(
    () =>
      assertScreen208Gate(gate, {
        ...manifest,
        jobs: [{ ...manifest.jobs[0], provider: "commandcode", model: "Qwen/Qwen3.8-Max", freeOnly: false }],
      }),
    /owner-capped paid model/,
    "only the named paid model may run paid",
  );
});

test("smoke_is_a_question_filter_on_approved_jobs", async () => {
  const manifest = await buildScreen208Manifest();
  const jobs = screen208SmokeJobs(manifest, "muse.P+O.series-readtime.memoryagentbench-cr");
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].maxQuestions, SCREEN208_SMOKE_MAX_QUESTIONS);
  assert.equal(jobs[0].warmup, 2);
  assert.throws(() => screen208SmokeJobs(manifest, "no-such-job"), /no approved job/);
  assert.throws(() => screen208SmokeJobs(manifest, ""), /name the jobs/);
});

test("worker_runs_an_exact_ordered_subset_with_its_own_journal_and_summary", async () => {
  const manifest = await buildScreen208Manifest();
  const ids = [manifest.jobs[5].id, manifest.jobs[0].id].join(",");
  const jobs = screen208WorkerJobs(manifest, ids);
  assert.deepEqual(
    jobs.map((job) => job.id),
    [manifest.jobs[5].id, manifest.jobs[0].id],
  );
  assert.deepEqual(jobs[0], manifest.jobs[5], "a worker keeps the approved job as it is");
  const paths = screen208WorkerPaths(ids);
  assert.notEqual(paths.journalPath, ".cache/memory-bench/208/journal.json");
  assert.notEqual(paths.summaryPath, manifest.summaryPath);
  assert.match(paths.executionManifestPath, /execution-manifest-worker-/);
  assert.notEqual(screen208WorkerPaths(manifest.jobs[0].id).tag, paths.tag);
  assert.throws(() => screen208WorkerJobs(manifest, "no-such-job"), /no approved job/);
  assert.throws(() => screen208WorkerJobs(manifest, `${ids},${manifest.jobs[0].id}`), /listed twice/);
  assert.throws(() => screen208WorkerJobs(manifest, ""), /name the jobs/);
});

test("preflight_checks_each_provider_catalog_for_the_models_a_worker_runs", async () => {
  const manifest = await buildScreen208Manifest();
  const large = manifest.jobs.filter((job) => job.model === SCREEN208_MODELS[0].model);
  const free = (id) => ({ id, pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"] });
  const commandcode = {
    catalog: ["stealth/glyph-cluster:free", "stealth/crouton-alpha", "Qwen/Qwen3.7-Flash", "meta/muse-spark-1.2-contributor"].map((id) => ({
      id,
      supported_endpoints: ["/chat/completions"],
    })),
  };
  // A worker is checked for its own models only: a large-only worker never reads the other catalogs.
  const ok = await preflightScreen208({ ...manifest, jobs: large }, { catalog: [free(SCREEN208_MODELS[0].model)], commandcode });
  assert.deepEqual(
    ok.panel.map((row) => row.ref),
    [`kilo/${SCREEN208_MODELS[0].model}`],
  );
  assert.deepEqual(
    ok.commandcode.map((row) => row.ref),
    manifest.models.judges,
    "the judges are checked in Command Code's catalog",
  );
  await assert.rejects(preflightScreen208({ ...manifest, jobs: large }, { catalog: [], commandcode }), /not in the Kilo catalog/);
  await assert.rejects(
    preflightScreen208(manifest, { catalog: [free(SCREEN208_MODELS[0].model)], commandcode, opencodeGo: { catalog: [] } }),
    /not in the OpenCode Go catalog/,
  );
  // The paid small model passes only as a named paid answer model; a missing judge is refused.
  const qwen = manifest.jobs.filter((job) => job.provider === "commandcode");
  const paid = await preflightScreen208({ ...manifest, jobs: qwen }, { commandcode });
  assert.ok(paid.commandcode.find((row) => row.ref === "commandcode/Qwen/Qwen3.7-Flash")?.paid);
  await assert.rejects(
    preflightScreen208({ ...manifest, jobs: qwen, billing: { ...manifest.billing, paidAnswers: [] } }, { commandcode }),
    /neither free nor a named paid answer model/,
  );
  await assert.rejects(
    preflightScreen208(
      { ...manifest, jobs: large },
      { catalog: [free(SCREEN208_MODELS[0].model)], commandcode: { catalog: commandcode.catalog.slice(1) } },
    ),
    /glyph-cluster:free is not in the Command Code catalog/,
  );
  // OpenCode Go: the row must exist, be priced at zero and take tools.
  const goRow = (price, tools = true) => ({
    id: "beam-free",
    canonical_id: "reflection/beam-1.0-501b-a23b",
    cost: { text: { input: { price }, output: { price } } },
    capabilities: { tools: { supported: tools } },
    limit: { context: 1048576 },
  });
  const go = manifest.jobs.filter((job) => job.provider === "opencode-go");
  const goOk = await preflightScreen208({ ...manifest, jobs: go }, { commandcode, opencodeGo: { catalog: [goRow(0)] } });
  assert.deepEqual(goOk.opencodeGo, [{ ref: "opencode-go/beam-free", contextWindow: 1048576, canonical: "reflection/beam-1.0-501b-a23b" }]);
  await assert.rejects(
    preflightScreen208({ ...manifest, jobs: go }, { commandcode, opencodeGo: { catalog: [goRow(0.2)] } }),
    /not priced at zero/,
  );
  await assert.rejects(
    preflightScreen208({ ...manifest, jobs: go }, { commandcode, opencodeGo: { catalog: [goRow(0, false)] } }),
    /takes no tools/,
  );
  await assert.rejects(
    preflightScreen208({ ...manifest, jobs: go }, { commandcode, opencodeGo: { catalog: [] } }),
    /not in the OpenCode Go catalog/,
  );
});

test("route_override_moves_only_the_jobs_an_owner_amendment_names", async () => {
  const manifest = await buildScreen208Manifest();
  const gate = JSON.parse(await Bun.file("docs/_evidence/memory-bench/208/gates/owner-gate-1.json").text());
  const pair = screen208WorkerJobs(manifest, "208-screen.large.P.beam-100k,208-screen.large.P+O.beam-100k");
  const moved = screen208RouteJobs(pair, gate, "openrouter");
  assert.deepEqual(
    moved.map((job) => [job.id, job.provider, job.model, job.freeOnly]),
    [
      ["208-screen.large.P.beam-100k", "openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free", true],
      ["208-screen.large.P+O.beam-100k", "openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free", true],
    ],
  );
  assert.ok(moved.every((job) => job.answersDir.includes("/208/openrouter/") && job.judgeCacheDir.includes("/208/openrouter/")));
  assert.ok(
    moved.every((job) => job.judges.startsWith("commandcode/")),
    "the judge panel stays on Command Code",
  );
  assert.throws(() => screen208RouteJobs(screen208WorkerJobs(manifest, "208-screen.large.P.locomo"), gate, "openrouter"), /does not move/);
  assert.throws(() => screen208RouteJobs(pair, { ...gate, amendments: [] }, "openrouter"), /no owner amendment/);
  assert.throws(() => screen208RouteJobs(pair, gate, "hyper"), /not an approved route/);
  const paid = structuredClone(gate);
  paid.amendments.find((item) => item.routeOverride).routeOverride.billing.totalUsd = 1;
  assert.throws(() => screen208RouteJobs(pair, paid, "openrouter"), /free models only/);
  // Amendment 4 still names the small jobs, but the small slot is now a paid model, so no free route can move it.
  const small = screen208WorkerJobs(manifest, "208-screen.small.P.locomo");
  assert.throws(() => screen208RouteJobs(small, gate, "openrouter"), /not a :free model/);
  assert.notEqual(screen208WorkerPaths("a", "openrouter").tag, screen208WorkerPaths("a").tag);
});

test("quick_read_runs_a_balanced_prefix_of_each_job_in_its_own_journal", async () => {
  const manifest = await buildScreen208Manifest();
  const ids = ["208-screen.large.P.locomo", "208-screen.muse.P+O.series-default.locomo", "208-screen.beamfree.P+O.beam-100k"].join(",");
  const jobs = screen208QuickJobs(screen208WorkerJobs(manifest, ids));
  // Series arms need whole clusters, so the quick read leaves them to the full run.
  assert.deepEqual(
    jobs.map((job) => [job.id, job.maxQuestions, job.interleaveAbilities]),
    [
      ["208-screen.large.P.locomo", SCREEN208_QUICK_QUESTIONS.locomo, true],
      ["208-screen.beamfree.P+O.beam-100k", SCREEN208_QUICK_QUESTIONS["beam-100k"], true],
    ],
  );
  // Same job and caches as the full run; only the journal differs, so the full run replays the prefix from cache.
  const [full] = screen208WorkerJobs(manifest, "208-screen.large.P.locomo");
  assert.equal(jobs[0].answersDir, full.answersDir);
  assert.notEqual(screen208WorkerPaths(ids, undefined, { quick: true }).journalPath, screen208WorkerPaths(ids).journalPath);
  assert.throws(() => screen208QuickJobs(screen208WorkerJobs(manifest, "208-screen.muse.P+O.series-default.locomo")), /only series arms/);
});

test("the command_code_judge_panel_passes_the_family_rule_for_every_answer_model", () => {
  assert.deepEqual([...SCREEN208_JUDGES].map(judgeFamily), ["glyph", "crouton"]);
  for (const model of SCREEN208_MODELS)
    assert.deepEqual(resolveJudgePanel({ judges: [...SCREEN208_JUDGES], answerModel: `${model.provider}/${model.model}` }).refs, [
      ...SCREEN208_JUDGES,
    ]);
});

test("a_slow_model_gets_its_own_ontology_settle_bound_on_its_p_plus_o_jobs_only", () => {
  const jobs = screen208Jobs();
  const bound = (job) => job.ontologySettleMs;
  assert.ok(jobs.filter((job) => job.id.startsWith("208-screen.beamfree.") && job.ontology).every((job) => bound(job) === 600_000));
  assert.ok(
    jobs.filter((job) => !(job.id.startsWith("208-screen.beamfree.") && job.ontology)).every((job) => bound(job) === undefined),
    "every other job keeps the default",
  );
  const job = jobs.find((item) => item.id === "208-screen.beamfree.P+O.locomo");
  const options = parseArgs(ontologyJobArgs(job));
  assert.equal(options.ontologySettleMs, 600_000);
  assert.equal(parseArgs(ontologyJobArgs(jobs.find((item) => item.id === "208-screen.small.P+O.locomo"))).ontologySettleMs, undefined);
});

test("a_slot_can_run_one_suite_on_another_model_without_changing_its_ids_or_pairing", () => {
  const jobs = screen208Jobs().filter((job) => job.id.startsWith("208-screen.small.") && job.suite === "memoryagentbench-cr");
  assert.deepEqual(jobs.map((job) => job.id).sort(), [
    "208-screen.small.P+O.memoryagentbench-cr",
    "208-screen.small.P.memoryagentbench-cr",
  ]);
  assert.ok(jobs.every((job) => job.model === "meta/muse-spark-1.2-contributor" && job.provider === "commandcode" && !job.freeOnly));
  assert.equal(jobs[0].answersDir.includes("/small/"), true, "caches stay the slot's");
  assert.equal(new Set(jobs.map((job) => `${job.provider}/${job.model}`)).size, 1, "both arms of the pair share the model");
});

test("gate_k1_arms_paired_on_identical_items", async () => {
  assert.equal(assertScreen222Partition("dev"), "dev");
  assert.throws(() => assertScreen222Partition("heldout-a"), /dev partition only/);
  const jobs = assertScreen222Jobs(screen222Jobs());
  // One answer model from one provider on the two adopted suites; five arms per suite, two work-outcome arms.
  assert.equal(jobs.filter((job) => job.kind !== "work-outcome").length, SCREEN222_ARMS.length * SCREEN222_SUITES.length);
  assert.equal(jobs.filter((job) => job.kind === "work-outcome").length, SCREEN222_WORK_ARMS.length);
  for (const suite of SCREEN222_SUITES) {
    const base = jobs.find((job) => job.id === `222-screen.ltm.${suite}`);
    const twin = jobs.find((job) => job.id === `222-screen.ltm+wiki.${suite}`);
    assert.ok(base && twin, `${suite} has ltm and ltm+wiki`);
    for (const field of ["suite", "subset", "config", "provider", "model", "judges", "maxOutputTokens"])
      assert.equal(twin[field], base[field], field);
    assert.equal(base.ontology, undefined);
    assert.equal(twin.ontology, true);
    assert.notEqual(twin.answersDir, base.answersDir);
    assert.notEqual(twin.judgeCacheDir, base.judgeCacheDir);
    for (const arm of SCREEN222_ARMS.filter((item) => item.role === "loo")) {
      const loo = jobs.find((job) => job.id === `222-screen.${arm.id}.${suite}`);
      assert.ok(loo, `${suite} has ${arm.id}`);
      assert.equal(loo.subset, base.subset);
      assert.equal(loo.config, base.config);
      assert.equal(loo.judges, base.judges);
      assert.deepEqual(loo.ablate, arm.ablate);
    }
  }
  assert.deepEqual(jobs.find((job) => job.id === "222-screen.trigger-co-read-loo.locomo").ablate, [
    'wiki.consolidate.triggers=["accumulation","repair"]',
  ]);
  assert.deepEqual(jobs.find((job) => job.id === "222-screen.trigger-accumulation-loo.locomo").ablate, [
    'wiki.consolidate.triggers=["co-read","repair"]',
  ]);
  assert.deepEqual(jobs.find((job) => job.id === "222-screen.concept-pointer-loo.locomo").ablate, ["ontology.pointer=off"]);
  // The work-outcome pair shares its 14-persona cap and O8 arms (P+W+O against P+W).
  const work = jobs.filter((job) => job.kind === "work-outcome");
  assert.deepEqual(work.map((job) => job.arm).sort(), ["P+W", "P+W+O"]);
  for (const job of work) {
    assert.equal(job.personaLimit, 7);
    assert.equal(job.concurrency, 4);
    assert.equal(job.gate, "K-1");
    assert.equal(job.provider, SCREEN222_MODELS[0].provider);
    assert.equal(job.judges, SCREEN222_JUDGES.join(","));
  }
  // Dense switches are off; no arm names one.
  assert.deepEqual(SCREEN222_DENSE.switches, []);
  assert.ok(!jobs.some((job) => (job.ablate ?? []).some((spec) => /dense/.test(spec))));
  assert.throws(() => assertScreen222Jobs([{ ...jobs[0], subset: "heldout-a" }]), /reads dev only/);
  const wiki = jobs.find((job) => job.id === "222-screen.ltm+wiki.locomo");
  assert.throws(() => assertScreen222Jobs([{ ...wiki, ablate: ["ltm.retrieval.dense.enabled=on"] }]), /names a dense switch/);
});

test("screen222_gate_is_bound_to_the_manifest_hash_and_owner_approval", async () => {
  const manifest = await buildScreen222Manifest();
  assert.equal(manifest.kind, "222-k1-manifest");
  assert.equal(manifest.plan, 222);
  assert.equal(manifest.gateId, "K-1");
  assert.equal(manifest.dense.policy, SCREEN222_DENSE.policy);
  const gate = {
    kind: "memory-model-owner-gate",
    plan: "222",
    gate: "K-1",
    approved: true,
    approvedBy: "owner",
    budget: { cashCapUsd: 75 },
    models: { answer: `${SCREEN222_MODELS[0].provider}/${SCREEN222_MODELS[0].model}`, judges: [...SCREEN222_JUDGES] },
    task3: {
      approved: true,
      approvedBy: "owner",
      approvedAt: "2026-12-22",
      text: "Complete plan 222 Task 3",
      manifestHash: manifest.manifestHash,
      shareUsd: 60,
      models: {
        answers: SCREEN222_MODELS.map((model) => `${model.provider}/${model.model}`),
        judges: [...SCREEN222_JUDGES],
      },
      arms: SCREEN222_ARMS.map((arm) => arm.id),
      suites: [...SCREEN222_SUITES],
      dense: SCREEN222_DENSE.policy,
      partitions: "dev",
      billing: { paidFallbacks: [] },
    },
  };
  assert.equal(assertScreen222Gate(gate, manifest), gate);
  assert.throws(() => assertScreen222Gate({ ...gate, task3: undefined }, manifest), /not approved by the owner/);
  assert.throws(
    () => assertScreen222Gate({ ...gate, task3: { ...gate.task3, manifestHash: "0".repeat(64) } }, manifest),
    /changed manifest/,
  );
  assert.throws(() => assertScreen222Gate({ ...gate, task3: { ...gate.task3, arms: ["ltm"] } }, manifest), /arms differ/);
  assert.throws(() => assertScreen222Gate({ ...gate, task3: { ...gate.task3, dense: "off" } }, manifest), /dense policy/);
  assert.throws(
    () => assertScreen222Gate({ ...gate, task3: { ...gate.task3, approvedBy: "assistant" } }, manifest),
    /not approved by the owner/,
  );
});

test("three_tier_criteria_hash_pinned_and_repointing_recorded", async () => {
  const manifest = await buildScreen222Manifest();
  assert.equal(verifyThreeTierCriteria(), threeTierCriteriaHash());
  assert.equal(manifest.threeTierCriteriaHash, threeTierCriteriaHash());
  assert.equal(manifest.threeTierCriteriaHash, "3d5a5c10fddda0931d00003aad8f2fccf5bdef2a829fa0b09bfac004b2bd263f");
  // The re-pointing is recorded by reference in memory-model-criteria.json, never copied into it.
  const fs = await import("node:fs/promises");
  const criteria = JSON.parse(await fs.readFile("scripts/memory-bench/memory-model-criteria.json", "utf8"));
  assert.equal(criteria.wiki.criteriaHash, manifest.threeTierCriteriaHash);
  assert.equal(criteria.wiki.armMapping["P+O"], "ltm+wiki");
  assert.equal(criteria.gates["K-1"].report, "acceptance-report.mjs --plan 208 --gate K-1");
  assert.ok(!Object.keys(criteria.rows ?? {}).some((id) => id.startsWith("O")), "the wiki rows are referenced, not copied");
});

test("concept_prior_row_recorded_not_applicable", async () => {
  const manifest = await buildScreen222Manifest();
  assert.deepEqual(
    manifest.notApplicable.map(({ id, feature }) => ({ id, feature })),
    SCREEN222_NOT_APPLICABLE.map(({ id, feature }) => ({ id, feature })),
  );
  const row = manifest.notApplicable.find((item) => item.feature === "ontology.concept-prior");
  assert.equal(row.id, "concept-prior-loo");
  assert.match(row.reason, /no concept prior after plan 216 Task 3/);
  assert.ok(!manifest.jobs.some((job) => job.id.includes("concept-prior-loo")));
  assert.deepEqual(manifest.workArms, [
    { id: "P+W", workArm: "P+W", mapsTo: "ltm" },
    { id: "P+W+O", workArm: "P+W+O", mapsTo: "ltm+wiki" },
  ]);
  assert.ok(manifest.missingSuites.some((item) => item.suite === "memoryarena"));
});

test("k1_rerun_manifest_runs_series_warmup_for_trigger_loos_and_full_dev_locomo", async () => {
  // Plan 222 Task 6 (H2, H4, H5): K-1 rerun runs full dev LoCoMo, 300 s settle bound, isolated rerun claims dir,
  // series warm-up trigger LOOs paired against ltm+wiki-series, and binds gate approval to task3_rerun.
  assert.deepEqual(assertCampaignArgv(["--plan", "222", "--gate", "K-1", "--rerun", "--manifest", "--partition", "dev"]), [
    "--plan",
    "222",
    "--gate",
    "K-1",
    "--rerun",
    "--manifest",
    "--partition",
    "dev",
  ]);
  const manifest = await buildScreen222Manifest({ rerun: true });
  assert.equal(manifest.task, 7);
  assert.equal(manifest.claimsDir, SCREEN222_RERUN_CLAIMS);
  assert.equal(manifest.claimsDir, ".cache/memory-bench/222/k1-rerun/ontology-claims");
  assert.deepEqual(
    manifest.arms,
    SCREEN222_RERUN_ARMS.map((arm) => arm.id),
  );
  assert.ok(manifest.arms.includes("ltm+wiki-series"));
  for (const suite of SCREEN222_SUITES) {
    const ltm = manifest.jobs.find((job) => job.id === `222-screen.ltm.${suite}`);
    const wiki = manifest.jobs.find((job) => job.id === `222-screen.ltm+wiki.${suite}`);
    const pointer = manifest.jobs.find((job) => job.id === `222-screen.concept-pointer-loo.${suite}`);
    const seriesRef = manifest.jobs.find((job) => job.id === `222-screen.ltm+wiki-series.${suite}`);
    const coReadLoo = manifest.jobs.find((job) => job.id === `222-screen.trigger-co-read-loo.${suite}`);
    const accLoo = manifest.jobs.find((job) => job.id === `222-screen.trigger-accumulation-loo.${suite}`);
    assert.ok(ltm && wiki && pointer && seriesRef && coReadLoo && accLoo, `${suite} has all 6 rerun arms`);
    // Full dev LoCoMo (no 4-question prefix cap).
    assert.equal(ltm.maxQuestions, undefined, `${suite} ltm runs full dev cohort`);
    assert.equal(wiki.maxQuestions, undefined, `${suite} ltm+wiki runs full dev cohort`);
    // Non-series arms stay non-series; series trigger LOOs pair against ltm+wiki-series with warmup >= 2 (matching minCoReads = 2).
    assert.equal(wiki.warmup, undefined);
    assert.equal(pointer.warmup, undefined);
    assert.ok(seriesRef.warmup >= 2 && coReadLoo.warmup === seriesRef.warmup && accLoo.warmup === seriesRef.warmup);
    assert.equal(seriesRef.interleaveAbilities, undefined);
    assert.equal(coReadLoo.interleaveAbilities, undefined);
    assert.equal(accLoo.interleaveAbilities, undefined);
    // 300 s settle bound and isolated rerun claims dir on every ontology job.
    for (const job of [wiki, pointer, seriesRef, coReadLoo, accLoo]) {
      assert.equal(job.ontologySettleMs, 300_000);
      assert.equal(job.ontologyClaimsDir, SCREEN222_RERUN_CLAIMS);
    }
  }
  // Old Task 3 approval cannot authorize a post-fix rerun; task3_rerun is required.
  const oldGate = {
    kind: "memory-model-owner-gate",
    plan: "222",
    gate: "K-1",
    approved: true,
    approvedBy: "owner",
    budget: { cashCapUsd: 75 },
    models: { answer: `${SCREEN222_MODELS[0].provider}/${SCREEN222_MODELS[0].model}`, judges: [...SCREEN222_JUDGES] },
    task3: {
      approved: true,
      approvedBy: "owner",
      approvedAt: "2026-12-22",
      text: "old approval",
      manifestHash: manifest.manifestHash,
      shareUsd: 60,
      models: {
        answers: SCREEN222_MODELS.map((model) => `${model.provider}/${model.model}`),
        judges: [...SCREEN222_JUDGES],
      },
      arms: manifest.arms,
      suites: [...SCREEN222_SUITES],
      dense: SCREEN222_DENSE.policy,
      partitions: "dev",
      billing: { paidFallbacks: [] },
    },
  };
  assert.throws(() => assertScreen222Gate(oldGate, manifest, { rerun: true }), /not approved by the owner/);
  const rerunGate = { ...oldGate, task3_rerun: { ...oldGate.task3, text: "rerun approved" } };
  assert.equal(assertScreen222Gate(rerunGate, manifest, { rerun: true }), rerunGate);

  // Offline proof: trigger-accumulation-loo (["co-read","repair"]) with series warm-up (warmup: 2) executes non-zero
  // co-read consolidation on warm-up clusters when answering turns cite shown notes.
  const fixture = JSON.parse(await Bun.file(new URL("./fixtures/synthetic.json", import.meta.url)).text());
  const baseDate = fixture.sessions.at(-1).date;
  const question = {
    ...fixture.questions[2],
    sessions: fixture.sessions,
    date: baseDate,
    warmup: fixture.questions.slice(0, 2).map((q) => ({ id: q.id, question: q.question, date: baseDate })),
  };
  const citingProvider = {
    id: "mock",
    async *generate(request) {
      const hasTool = request.messages.some((m) => m.role === "tool");
      if (isCuratorRequest(request)) {
        if (!hasTool) yield providerToolCall(toolCallContent("cur-ser", "edit_concept", { edits: mockCuratorEdits(request) }));
        yield providerDone({ inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 0 });
        return;
      }
      const text = JSON.stringify({ context: request.context ?? [], messages: request.messages });
      const ids = [...new Set([...text.matchAll(/\[([a-f0-9]{12})\]/g)].map((m) => m[1]))].slice(0, 3);
      yield providerTextDelta(`cobalt ${ids.map((id) => `[${id}]`).join(" ")}`.trim());
      yield providerDone({ inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 0 });
    },
  };
  const state = {
    phase: "ingest",
    calls: { product: 0, consolidate: 0, ontology: 0 },
    ceilingReached: () => false,
    injections: [],
    injectionText: new Map(),
    turns: 0,
    injectedContextTokens: 0,
    phaseTiming: {},
    mockInputTokens: 0,
  };
  const res = await replay(
    question,
    {
      offline: true,
      config: "fabric-x-tools",
      suite: "locomo",
      ontology: true,
      ablate: ['wiki.consolidate.triggers=["co-read","repair"]'],
      ontologySettleMs: 5_000,
      inputCap: 32_000,
      modelConfig: { provider: "mock", model: "test", limits: { contextWindow: 128_000, maxOutputTokens: 4096 } },
    },
    [citingProvider],
    state,
  );
  assert.equal(res.ontology.ontologyWarmupAsked, 2);
  assert.ok(res.ontology.ontologyPassesInWarmup > 0, "co-read consolidation ran during warm-up");
  assert.ok(res.ontology.concepts > 0, "co-read consolidation created concepts without accumulation trigger");
});

test("k1_rerun_gate_binds_post_fix_manifest_and_calibrated_panel", async () => {
  const evidence = (path) => JSON.parse(readFileSync(new URL(`../../docs/_evidence/memory-bench/222/${path}`, import.meta.url), "utf8"));
  const gate = evidence("gates/owner-gate-k1.json");
  // The rerun is done and its gate closed: the approval binds the manifest that ran, which names the product it ran on.
  const manifest = evidence("screen-rerun/development-screen-manifest.json");
  assert.equal(screen222ManifestHash(manifest), manifest.manifestHash, "the recorded manifest still hashes to its own hash");
  assert.equal(manifest.productHash, gate.task3_rerun.outcome.productHash);
  assert.equal(assertScreen222Gate(gate, manifest, { rerun: true }), gate);
  // Nothing but the product may have moved since: this checkout's manifest with the recorded product is the approved one,
  // and on another product the approval refuses a new paid run.
  const live = await buildScreen222Manifest({ rerun: true });
  assert.equal(screen222ManifestHash({ ...live, productHash: manifest.productHash }), gate.task3_rerun.manifestHash);
  if (live.productHash !== manifest.productHash)
    assert.throws(() => assertScreen222Gate(gate, live, { rerun: true }), /changed manifest is a refusal/);
  assert.equal(gate.task3_rerun.manifestHash, manifest.manifestHash);
  const withoutRerun = structuredClone(gate);
  delete withoutRerun.task3_rerun;
  assert.throws(() => assertScreen222Gate(withoutRerun, manifest, { rerun: true }), /not approved by the owner/);
  assert.throws(
    () => assertScreen222Gate({ ...gate, task3_rerun: { ...gate.task3_rerun, manifestHash: "0".repeat(64) } }, manifest, { rerun: true }),
    /changed manifest/,
  );
  const calibration = await readScreen222Calibration();
  assert.deepEqual(calibration.judges, [...SCREEN222_JUDGES]);
  assert.ok(calibration.kappa >= 0.8, "the flagged panel passed calibration (Task 2 round 3)");
});
