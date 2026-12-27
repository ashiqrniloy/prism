#!/usr/bin/env bun
// Plan 070 Task 15: aggregate the root `bun test` chain.
//
// The chain used to be a single `&&` list, so the first failing stage hid every
// later one (VENT 26-08-15/26-08-20/26-09-01: hidden failures and the count drift
// they caused). This runner executes the same stages in the same order, always
// runs all of them, prints one summary table, and exits non-zero if any stage
// failed. Stage output is inherited unchanged, so each stage's own reporter summary —
// including its skip lines (release skip-manifest evidence) — still streams.
//
//   bun run test
//   bun scripts/run-all-tests.mjs
//
// Import-safe (no writes, no exit at module scope) so chain-integrity gate tests
// can assert the effective chain: `effectiveTestChain()`, `STAGES`, `runStages()`.
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expandWorkspaceDirs, readManifest } from "./package-truth.mjs";

const ROOT = join(import.meta.dirname, "..");

// The gate segment, unchanged from the pre-runner chain (plan 070 Task 15) plus
// this runner's own regression test. The timing-sensitive performance budget runs
// alone below. Every gate is named for what it guards: plan 267 Task 8 deleted the
// retired `phase<N>-(freeze|release)` gates and renamed the live phase-numbered ones
// (scripts/truth-current.test.mjs `no_phase_numbered_gate_files`). The gate stage runs
// with `--timeout=0`, so a slow live scan (no-bare-swallow, ~3 s) cannot time out at load.
export const GATE_FILES = [
  "scripts/release-gate.test.mjs",
  "scripts/registry-deprecate.test.mjs",
  "scripts/registry-cleanup.test.mjs",
  "scripts/tooling-gate.test.mjs",
  "scripts/postgres-evidence.test.mjs",
  "scripts/run-all-tests.test.mjs",
  "scripts/durable-run-conformance.test.mjs",
  "scripts/coding-tools-conformance.test.mjs",
  "scripts/benchmark-0.1.0.test.mjs",
  "scripts/benchmark-multi-agent.test.mjs",
  "scripts/benchmark-tool-search.test.mjs",
  "scripts/benchmark-workflow-loop.test.mjs",
  "scripts/benchmark-redaction.test.mjs",
  "scripts/benchmark-session-turn.test.mjs",
  "scripts/benchmark-long-job.test.mjs",
  "scripts/sweep-unused.test.mjs",
  "scripts/dead-export-verify.test.mjs",
  "scripts/e2e-coding-journey.test.mjs",
  "scripts/e2e-full-surface.test.mjs",
  "scripts/host-completeness-evidence.test.mjs",
  "scripts/attention-measurements.test.mjs",
  "scripts/plan-review-gate.test.mjs",
  "scripts/quality-gates.test.mjs",
  "scripts/package-truth.test.mjs",
  "scripts/bounded-accumulation.test.mjs",
  "scripts/bundles.test.mjs",
  "scripts/bundles-packed.test.mjs",
  "scripts/post-publish-smoke.test.mjs",
  "scripts/extensions-bundle.test.mjs",
  "scripts/provider-matrix.test.mjs",
  // Plan 152 Task 8: cross-vendor conformance walks moved out of the retired
  // provider-family workspace into the gate stage.
  "scripts/provider-thinking-conformance.test.mjs",
  "scripts/provider-toolcall-conformance.test.mjs",
  "scripts/provider-tool-result-wire.test.mjs",
  "scripts/provider-discovery-gate.test.mjs",
  "scripts/retired-providers.test.mjs",
  // Plan 215 Task 35: the standing retired-name sweep.
  "scripts/retired-names.test.mjs",
  // Plan 239 Task 3: the limit inventory gate and docs/limits.md freshness.
  "scripts/limits-inventory.test.mjs",
  "scripts/index-benchmark.test.mjs",
  "scripts/obscura-host-conformance.test.mjs",
  "scripts/package-map.test.mjs",
  "scripts/legacy-registry-dry-run.test.mjs",
  "scripts/legacy-registry-apply.test.mjs",
  "scripts/legacy-registry-fail-closed.test.mjs",
  "scripts/truth-current.test.mjs",
  "scripts/scan-secrets.test.mjs",
  "scripts/packaging-current.test.mjs",
  "scripts/host-templates.test.mjs",
  "scripts/deploy-recipes.test.mjs",
  "scripts/import-hygiene.test.mjs",
  // Plan 267 Task 5: dead and duplicate exports stay gone.
  "scripts/export-hygiene.test.mjs",
  // Plan 267 Task 6: every swallowed error is a named decision.
  "scripts/no-bare-swallow.test.mjs",
  "scripts/config-keys-read.test.mjs",
  "scripts/live-matrix.test.mjs",
  "scripts/live-preflight.test.mjs",
  "scripts/cache-parity/run.test.mjs",
  "scripts/cache-parity/live.test.mjs",
  "scripts/memory-bench/run.test.mjs",
  "scripts/litellm/free-models.test.mjs",
  "scripts/litellm/reconcile.test.mjs",
  "scripts/litellm/render.test.mjs",
  "scripts/e2e-coverage.test.mjs",
  "scripts/live-doc-check.test.mjs",
  "scripts/version-literal-gate.test.mjs",
  "scripts/host-builder-index.test.mjs",
  "scripts/hosts-bundle.test.mjs",
  "scripts/host-builder-evals/run.test.mjs",
  "scripts/workflow-liveness.test.mjs",
  "scripts/blocked-gate.test.mjs",
  "scripts/branch-coverage.test.mjs",
  // Plan 215 Task 36: three live tests nothing reached. `document-ingestion-packed` also
  // shelled out to `npm pack`, which plan 124/175 retired — it now uses `bun pm pack`.
  "scripts/document-ingestion-packed.test.mjs",
  "scripts/provider-login.test.mjs",
  "scripts/wire-proxy.test.mjs",
  "scripts/bun-sqlite-mapping.test.mjs",
  "scripts/__tests__/decision-bench-metrics.test.mjs",
];

// Workspace files with fixed timing ceilings: each runs once in the serial timing stage and is
// excluded from its leaf, where concurrent leaves would measure host contention instead.
export const SERIAL_LEAF_FILES = {
  "packages/extensions": [
    "governance/src/__tests__/field-policy.test.ts",
    "governance/src/__tests__/claim-grounding.test.ts",
    "guardrail-packs/src/__tests__/detectors.test.ts",
    "guardrail-packs/src/__tests__/linear-time.test.ts",
    "store-sqlite/src/__tests__/sqlite-persistence.test.ts",
  ],
  "packages/tools": [
    "coding/src/__tests__/hard-deny.test.ts",
    "work/src/sheets/__tests__/decimal.test.ts",
    "work/src/documents/__tests__/model.test.ts",
    "work/src/documents/__tests__/zip-bounds.test.ts",
  ],
  "packages/hosts": ["evals/src/__tests__/split-leak-scale.test.ts", "host-builder/src/__tests__/lookup.test.ts"],
  "packages/memory": ["system/src/ltm/__tests__/candidate-enrichment.test.ts", "system/src/ltm/__tests__/triggers.test.ts"],
  "packages/knowledge": ["rag/src/__tests__/access-recheck.test.ts"],
};

// Root (`src/`) files with wall-clock ratio budgets: they run once in the serial timing stage and are ignored by the
// parallel root pool, for the same reason. Plan 255 Task 11: the per-run cost growth ratio; plan 256 Task 9: manifest load.
export const SERIAL_ROOT_FILES = ["src/__tests__/run-cost-growth.test.ts", "src/__tests__/manifest-load-timing.test.ts"];

const TIMING_FILES = [
  ...SERIAL_ROOT_FILES,
  ...GATE_FILES.filter((file) => file.startsWith("scripts/benchmark-") || file === "scripts/memory-bench/run.test.mjs"),
  ...Object.entries(SERIAL_LEAF_FILES).flatMap(([leaf, files]) => files.map((file) => `${leaf}/${file}`)),
];

// The old chain left the compiled `dist/__tests__/*.test.js` set to the shell. There is no
// shell here, and `node --test <dir>`/glob args are only understood from Node 22, so this
// stays inside the shell-free runner (which also names a missing build clearly)
// even though the declared floor is now >=22 (plan 071 Task 2).
// Plan 174 Task 8: the kernel publishes TypeScript source, so the root stage runs the
// `src/__tests__` set directly (Bun strips types) and there is no build step to wait for.
function expandGlob(arg) {
  if (arg.startsWith("--")) return [arg]; // flags and --flag=value args (e.g. --path-ignore-patterns=…) are not globs
  const star = arg.indexOf("*");
  if (star === -1) return [arg];
  const dir = arg.slice(0, star).replace(/\/$/, "") || ".";
  const suffix = arg.slice(star + 1);
  let files;
  try {
    files = readdirSync(dir).filter((file) => file.endsWith(suffix));
  } catch (error) {
    throw new Error(`cannot read ${dir}: ${error.message} (build first)`);
  }
  if (files.length === 0) throw new Error(`no files match ${arg} (build first)`);
  return files.sort().map((file) => join(dir, file));
}

// Plan 124 Task 2: every stage runs the Bun binary. Task 1's inventory (docs/_evidence/
// phase124-bun-only-inventory.md) measured the flip stage by stage; `bun test --timeout=0` replaces
// every `node --test`, and `--parallel=4` replaces `--test-concurrency=4` as the worker bound (Task 1
// §6.1–§6.4: root 20.0 s vs Node 18.5 s at equal file counts, gate 32.1 s vs 32.5 s, sqlite 438 ms vs
// 470 ms, examples 3.5 s vs 10.0 s). Children spawn `bun` by name: under the Bun parent
// `process.execPath` is Bun, and `bun --test` is a script run, not a test runner (Task 1 §1.2).
// Plan 153 Task 4: the SQLite separate stage is gone — the store moved to @arnilo/prism-extensions/store-sqlite,
// whose own `test` script runs those files in the workspace stage.

// Plan 115 Task 2: the workspace stage runs one npm process per package behind a bounded
// pool instead of npm's serial `--workspaces` loop. Task 1 measured the lock as the real
// bound (a concurrent executor alone recovered nothing because every leaf took the
// exclusive lock), so each package's `test` script takes the shared reader mode and the
// pool below overlaps them. `--if-present` keeps npm's skip-a-package-without-test rule.
// `expandWorkspaceDirs` resolves every workspace entry form, including the grouped
// `packages/providers/*` base (plan 147/152), so a glob never reaches `--cwd`.
const WORKSPACE_LEAVES = expandWorkspaceDirs(ROOT, readManifest(join(ROOT, "package.json")).workspaces).map((dir) => ({
  name: relative(ROOT, dir),
  command: "bun",
  args: [
    "run",
    "--cwd",
    relative(ROOT, dir),
    "test",
    ...(SERIAL_LEAF_FILES[relative(ROOT, dir)] ?? []).map((file) => `--path-ignore-patterns=${file}`),
  ],
}));

// The source-consuming suites run behind the build lock (they import the root kernel via
// the @arnilo/prism self-symlink); the build-race gate runs UNWRAPPED on purpose —
// its children acquire the real lock, which a parent holding it would deadlock.
export const STAGES = [
  { name: "build", command: "bun", args: ["run", "build"] },
  // Plan 266 Task 9: the host-builder example copies are git-ignored and generated; the timing stage runs
  // lookup.test.ts before the workspace stage's `test` script would write them.
  { name: "host-builder example sources", command: "bun", args: ["scripts/host-builder-index.mjs", "--sources-only"] },
  {
    // The cold-import check cannot share the parallel test worker pool:
    // its absolute ceiling measures host contention, not Prism import work.
    name: "performance budget",
    command: "bun",
    args: ["scripts/with-build-lock.mjs", "bun", "test", "--timeout=0", "scripts/budget-gate.test.mjs"],
  },
  {
    // Fixed timing ceilings measure the scenario without competing gate workers.
    name: "timing benchmarks",
    command: "bun",
    args: ["scripts/with-build-lock.mjs", "bun", "scripts/run-timing-files.mjs", "--timeout=0", ...TIMING_FILES],
  },
  {
    // Plan 124 Task 2. The worker bound replaces plan 123's `--test-concurrency=4`: Task 1 §6.1
    // measured the same 2120 tests at 20.0 s bounded vs 27.4 s at the default pool on a loaded
    // host, and Task 2's same-load A/B measured 27.1 s vs Node's 29.7 s at this bound.
    // ponytail: fixed 4 workers — the root suites carry soft real-time budget assertions
    // (field-policy overhead < 10 %, run-bundle 100-tool snapshot < 5 ms) that flake at the
    // default worker count under host load. Raise only after Task 4 recalibrates those ceilings.
    name: "root suites",
    command: "bun",
    args: [
      "scripts/with-build-lock.mjs",
      "bun",
      "test",
      "--parallel=4",
      "--timeout=0",
      // Plan 174 Task 8: the kernel's own tests are TypeScript sources now, so the stage
      // names the `src` directory (Bun discovers the nested `src/**/__tests__` sets too).
      // Bun matches a positional arg as a path *substring*, not a path prefix, so `src` also
      // collects `apps/prism-agent/src/__tests__/**` — the private app host, which the
      // workspace stage already owns. `--path-ignore-patterns=apps/**` keeps that exactly once.
      // The only other test files are the workspace twins, which the workspace stage owns —
      // `--path-ignore-patterns=packages/**` keeps the partition exactly-once. Each pattern is
      // its own flag: a comma-joined value matches nothing (verified against bun 1.4.2).
      "--path-ignore-patterns=packages/**",
      "--path-ignore-patterns=apps/**",
      ...SERIAL_ROOT_FILES.map((file) => `--path-ignore-patterns=${file}`),
      "src",
    ],
  },
  {
    // Bounded for the same reason as the root suites: the tool-search benchmark
    // `index+score` frozen 50 ms ceiling and the redaction benchmark carry absolute-time
    // assertions that the default worker pool starves under host load (Task 1 §6.3/§6.7).
    name: "gate suites",
    command: "bun",
    args: [
      "scripts/with-build-lock.mjs",
      "bun",
      "test",
      "--parallel=4",
      "--timeout=0",
      ...GATE_FILES.filter((file) => !TIMING_FILES.includes(file)),
    ],
  },
  { name: "build race", command: "bun", args: ["test", "--timeout=0", "scripts/build-race.test.mjs"] },
  {
    // packages are independent readers (shared lock), so run them concurrently;
    // a bounded pool keeps package suites from thrashing a small host.
    // ponytail: fixed 2 workers, not 4 — measured 2026-09-23, the workspace suites carry
    // soft real-time budget assertions (prism-work document extract < 2000 ms, memory
    // source-scan < 5 ms) that flaked at 3–4 concurrent leaves (3 leaf failures in 9 pool runs)
    // but stayed green at 2 (2/2). Raise the bound only on a host with idle cores, or bound
    // each package's own `bun test` worker count first.
    name: "workspace suites",
    parallel: WORKSPACE_LEAVES,
    concurrency: 2,
  },
  {
    // Plan 120 Task 7. Sequential .ts spawns, one child at a time. Task 1 §6.5 measured the
    // Bun flip at 3.5 s vs Node's 10.0 s (children are `process.execPath`, which is now Bun and
    // strips types natively), so the type-stripper rationale is obsolete but the sequential
    // shape still bounds host contention.
    // ponytail: sequential; Promise.allSettled chunks if this stage exceeds 5 min.
    name: "examples execution",
    command: "bun",
    args: ["scripts/with-build-lock.mjs", "bun", "test", "--timeout=0", "scripts/examples-execution.test.mjs"],
  },
  {
    // Plan 120 Task 6. Kernel source only, after the build. The audit keeps the Node coverage
    // instrument until its BRDA probe says Bun emits branch records; the wrapper runs under Bun.
    name: "branch coverage",
    command: "bun",
    args: ["scripts/with-build-lock.mjs", "bun", "scripts/branch-coverage-audit.mjs"],
  },
];

// Glob expansion happens at run time only: importing this module never reads the tree.
function stageArgs(stage) {
  return stage.args.flatMap(expandGlob);
}

function renderStage(stage) {
  if (stage.parallel) {
    return `parallel(${stage.concurrency}): ${stage.parallel.map((leaf) => [leaf.command, ...leaf.args].join(" ")).join(" | ")}`;
  }
  return [stage.command, ...stage.args].join(" ");
}

/** `package.json` `test` plus every stage command — the effective `bun run test` chain. */
export function effectiveTestChain(rootDir = ROOT) {
  const { scripts } = readManifest(join(rootDir, "package.json"));
  return [scripts.test, ...STAGES.map(renderStage)].join(" && ");
}

function spawnStage(leaf) {
  return new Promise((resolve) => {
    const child = spawn(leaf.command, stageArgs(leaf), { cwd: ROOT, env: process.env, stdio: "inherit" });
    child.on("error", (error) => {
      process.stderr.write(`${leaf.name ?? leaf.command}: ${error.message}\n`);
      resolve(1);
    });
    child.on("close", (code) => resolve(code ?? 1)); // signal-killed stages have a null code
  });
}

/**
 * Run every leaf through a fixed-size worker pool. Every leaf still runs and streams its
 * own output after a failure, and the caller fails the stage if any leaf failed — the
 * guarantee npm's serial workspace loop gave, now without serializing the stage.
 * Exported so the runner's test can assert the bound and the failure path with fake leaves.
 */
export async function runParallelLeaves(leaves, concurrency, execute = spawnStage) {
  const queue = [...leaves];
  const results = [];
  const size = Math.max(1, Math.min(concurrency, queue.length));
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (let leaf = queue.shift(); leaf; leaf = queue.shift()) {
        results.push({ name: leaf.name, status: await execute(leaf) });
      }
    }),
  );
  return { results, failed: results.filter((result) => result.status !== 0) };
}

async function executeStage(stage) {
  if (!stage.parallel) return spawnStage(stage);
  const { failed } = await runParallelLeaves(stage.parallel, stage.concurrency ?? 4);
  if (failed.length) {
    process.stderr.write(`${stage.name}: ${failed.length} leaf(s) failed: ${failed.map((leaf) => leaf.name).join(", ")}\n`);
  }
  return failed.length === 0 ? 0 : 1;
}

/** Run every stage, report one table, never short-circuit. Returns `{ results, failed }`. */
export async function runStages(stages = STAGES, { execute = executeStage, write = (line) => process.stdout.write(`${line}\n`) } = {}) {
  const results = [];
  for (const stage of stages) {
    write(`\n▶ ${stage.name}`);
    const startedAt = Date.now();
    let status;
    try {
      status = await execute(stage);
    } catch (error) {
      process.stderr.write(`${stage.name}: ${error.message}\n`);
      status = 1;
    }
    results.push({ name: stage.name, status, ms: Date.now() - startedAt });
  }
  write("");
  write("bun run test summary:");
  for (const result of results) {
    write(`  ${result.status === 0 ? "pass" : "FAIL"}  ${String(result.ms).padStart(7)}ms  ${result.name}`);
  }
  const failed = results.filter((result) => result.status !== 0);
  write(
    failed.length
      ? `\n${failed.length} of ${results.length} stages failed: ${failed.map((result) => result.name).join(", ")}`
      : `\nall ${results.length} stages passed`,
  );
  return { results, failed };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { failed } = await runStages();
  if (failed.length) process.exitCode = 1;
}
