import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";

import { activeBundles } from "./bundles.mjs";
import { publishableWorkspaceDirs } from "./package-truth.mjs";

// Shared performance-budget helpers (plan 079, Task 8). Used by
// scripts/budget-gate.test.mjs (fast gate) and scripts/benchmark.mjs
// (release evidence). Mirrors the scripts/release-gates.mjs pattern.

export function loadBudgets(file = new URL("./budgets.json", import.meta.url)) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * Wall-clock ceilings are recorded on a developer machine, while a shared CI runner is several times
 * slower; a same-process *ratio* (see `redaction.minSpeedup`) travels and must never be relaxed.
 * Use this for every millisecond budget, and keep ratios compared as-is.
 */
export function wallClockBudget(ms) {
  return process.env.CI ? Math.round(ms * 8) : ms;
}

// Bigger-is-worse (pack bytes, file count, latency): fail above baseline*(1+tolerance).
export function checkUpperBound(label, measured, baseline, tolerance) {
  const limit = baseline * (1 + tolerance);
  const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toPrecision(4));
  return {
    ok: measured <= limit,
    message: `${label}: measured ${fmt(measured)} vs baseline ${fmt(baseline)} (limit ${fmt(limit)}, +${(tolerance * 100).toFixed(0)}%)`,
  };
}

// Throughput: lower-is-worse, fail below baseline*(1-tolerance).
export function checkThroughput(label, measured, baseline, tolerance) {
  const floor = baseline * (1 - tolerance);
  return {
    ok: measured >= floor,
    message: `${label}: measured ${measured}/s vs baseline ${baseline}/s (floor ${floor.toFixed(1)}, -${(tolerance * 100).toFixed(0)}%)`,
  };
}

export function checkCeiling(label, measured, ceiling) {
  return { ok: measured <= ceiling, message: `${label}: measured ${measured.toFixed(1)} vs ceiling ${ceiling}` };
}

export function measureRootPack(cwd = process.cwd()) {
  // Bun-only (plan 164 Task 8.4): the budget measures the tarball the release publishes,
  // so pack for real and read the bytes back instead of npm's `--dry-run --json`.
  const destination = mkdtempSync(join(tmpdir(), "prism-root-pack-"));
  try {
    const pack = spawnSync("bun", ["pm", "pack", "--destination", destination], { cwd, encoding: "utf8" });
    if (pack.status !== 0) throw new Error(`bun pm pack failed: ${pack.stderr || pack.stdout}`);
    const tarballs = readdirSync(destination).filter((name) => name.endsWith(".tgz"));
    if (tarballs.length !== 1) throw new Error(`bun pm pack produced ${tarballs.length} tarballs`);
    const tarball = join(destination, tarballs[0]);
    const listing = spawnSync("tar", ["-tvzf", tarball], { encoding: "utf8" });
    if (listing.status !== 0) throw new Error(`tar listing failed: ${listing.stderr}`);
    let unpackedBytes = 0;
    let fileCount = 0;
    for (const line of listing.stdout.split("\n")) {
      if (!line.trim()) continue;
      const size = Number(line.split(/\s+/)[2]);
      if (Number.isFinite(size)) {
        unpackedBytes += size;
        fileCount += 1;
      }
    }
    return { packedBytes: statSync(tarball).size, unpackedBytes, fileCount };
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
}

// Trimmed mean (min and max dropped) of the finite samples; 1–2 samples average
// as-is since there is nothing to trim. Plan 071 Task 3: the startup gate needs a
// statistic that ignores a single straggler sample without the variance of a
// median over an odd, small sample.
export function trimmedMean(samples) {
  const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b);
  const kept = sorted.length > 2 ? sorted.slice(1, -1) : sorted;
  return kept.length ? kept.reduce((sum, value) => sum + value, 0) / kept.length : Number.NaN;
}

// One cold-process import of `./src/index.ts` per run; each spawned process
// prints its own import wall time. Plan 174 Task 8: the kernel publishes TypeScript
// source, so the measured entry is the source file (Bun strips the types).
// `spawn` is injectable so the trimming logic is unit-testable without timing real
// processes.
export function sampleStartupMs(cwd = process.cwd(), runs = 5, spawn = spawnSync) {
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const result = spawn(
      process.execPath,
      ["-e", "const t=process.hrtime.bigint();import('./src/index.ts').then(()=>{console.log(Number(process.hrtime.bigint()-t)/1e6)})"],
      { cwd, stdio: ["pipe", "pipe", "pipe"] },
    );
    samples.push(Number(String(result.stdout).trim()));
  }
  return samples;
}

// Trimmed-mean cold-process import wall time over `runs` spawns.
export function measureStartupMs(cwd = process.cwd(), runs = 5, spawn = spawnSync) {
  return trimmedMean(sampleStartupMs(cwd, runs, spawn));
}

// Median wall time of an empty `node -e ""` process start: the same-machine,
// same-run denominator for the startup ratio (plan 071 Task 3). Machine load and
// CPU generation scale both numbers, so import/process-start cancels most of the
// machine out of the measurement while a genuinely slower import still stands out.
export function measureProcessStartupMs(runs = 3, spawn = spawnSync) {
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const started = process.hrtime.bigint();
    spawn(process.execPath, ["-e", ""], { stdio: ["pipe", "pipe", "pipe"] });
    samples.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  samples.sort((a, b) => a - b);
  return samples.length ? samples[Math.floor(samples.length / 2)] : Number.NaN;
}

// Plan 071 Task 3: a 1-minute load average per CPU at or above this means the
// machine is busy with something else, so the absolute startup ceiling becomes
// evidence-of-record (scripts/benchmark.mjs) instead of an in-chain assertion. The
// machine-relative ratio gate is always on. loadavg() reports zeros on Windows,
// which reads as "unloaded" and keeps the absolute check active there.
// Plan 124 Task 4 lowered it from 1.5 for the Bun instrument: Bun's cold import is
// more contention-sensitive than its empty process start (measured 2026-09-25 on 16
// CPUs: import 43ms -> 122-196ms at load/cpu 0.66 and 326ms at 0.93, while the empty
// start stayed at 2.8-7.2ms), so the ratio reaches 38 at load/cpu 1.27 — inside the
// band the Node-calibrated 1.5 called "not loaded". Half a core per core is where
// "something else is eating the machine" starts for this instrument.
export const LOADED_LOADAVG_PER_CPU = 0.5;

export function loadPerCpu() {
  const [oneMinute] = loadavg();
  return oneMinute / Math.max(cpus().length, 1);
}

export function isMachineLoaded(threshold = LOADED_LOADAVG_PER_CPU) {
  return loadPerCpu() >= threshold;
}

// Plan 071 Task 3: which ratio ceiling applies. Off-load the tight ceiling catches
// a startup regression; under load a wider ceiling tolerates the observed contention
// spikes (plan 070 recorded a 1104.8ms import under load) while still catching a >3x
// regression. The absolute importMs ceiling in budgets.json is the tight bound off
// load and evidence-of-record in scripts/benchmark.mjs. Plan 124 Task 4 re-measured
// both ceilings on Bun 1.4.2 (idle 6.04-15.22 over 35 runs, max 38.27 at load/cpu
// 1.27) — see the budgets.json $comment for the full table.
export function selectStartupRatioCeiling(startup, loaded = isMachineLoaded()) {
  return loaded ? startup.importRatioCeilingUnderLoad : startup.importRatioCeiling;
}

export function assertAll(checks) {
  const failures = checks.filter((c) => !c.ok);
  if (failures.length) throw new Error(`budget regression:\n${failures.map((f) => `  - ${f.message}`).join("\n")}`);
}

// Per-package public-surface count (plan 058 Task 4). Same export-name classes
// as scripts/dead-exports.mjs — declaration exports plus named re-exports,
// deduped per package by name; `export *` barrels are excluded (names not
// attributable). Reads each package's src/ directly (no build needed).
function countDirExports(dir) {
  const walk = (d) => {
    let out = [];
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) out = out.concat(walk(p));
      else if (/\.tsx?$/.test(e.name)) out.push(p);
    }
    return out;
  };
  const names = new Set();
  for (const file of walk(dir)) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|class|interface|type)\s+([A-Za-z_$][\w$]*)/g))
      names.add(m[1]);
    for (const m of src.matchAll(/export\s*\{([^}]+)\}/g))
      for (const tok of m[1].split(",")) {
        const t = tok.trim();
        if (!t) continue;
        const alias = t.match(/as\s+([A-Za-z_$][\w$]*)\s*$/);
        const sym = (alias ? alias[1] : t.split(/\s+/)[0]).trim();
        if (/^[A-Za-z_$][\w$]*$/.test(sym)) names.add(sym);
      }
  }
  return names.size;
}

export function measureExportCounts(cwd = process.cwd()) {
  const counts = {};
  const rootManifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  counts[rootManifest.name] = countDirExports(join(cwd, "src"));
  // The root `workspaces` globs are the authority, so a package nested inside a family directory
  // (`packages/extensions/compaction`) is measured like any other. A glob matching nothing throws.
  // Private apps have no export ceiling (plan 172 Task 3).
  for (const dir of publishableWorkspaceDirs(cwd, rootManifest.workspaces ?? [])) {
    const name = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
    const bundle = activeBundles(cwd).find((bundle) => join(cwd, bundle.dir) === dir);
    counts[name] = bundle
      ? [...new Set(bundle.subpaths.map((row) => row.dir))].reduce((sum, child) => sum + countDirExports(join(dir, child, "src")), 0)
      : countDirExports(join(dir, "src"));
  }
  return counts;
}

// Ceiling check that names the package and the exact delta on growth.
export function checkExportBudget(name, measured, ceiling) {
  const delta = measured - ceiling;
  return {
    ok: delta <= 0,
    message:
      delta > 0
        ? `${name} export surface grew: measured ${measured} vs ceiling ${ceiling} (+${delta}) — remove exports or rebaseline budgets.json with a reason entry`
        : `${name} export surface within ceiling: measured ${measured} vs ceiling ${ceiling}`,
  };
}

export const budgetFile = join(new URL(".", import.meta.url).pathname, "budgets.json");

// --- non-null assertion allowance (plan 071 Task 9, plan 070 FA 2) ------------
//
// `style/noNonNullAssertion` is an error repo-wide in biome.json and switched back
// off per directory through `overrides`; the directories that still carry sites are
// recorded in budgets.json under `nonNullAssertions`. One biome pass measures
// everything — `--only` reports the rule inside allowlisted directories too
// (verified against Biome 2.5.13) and the JSON summary is the true total regardless
// of `--max-diagnostics`, while the diagnostics array is what gets grouped.

const NON_NULL_DIAGNOSTIC_LIMIT = 10000;

function runBiomeJson(rootDir, args) {
  const bin = join(rootDir, "node_modules", ".bin", "biome");
  const options = { cwd: rootDir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] };
  let stdout;
  try {
    stdout = execFileSync(bin, args, options);
  } catch (error) {
    // Non-zero is expected while sites remain outside the allowlist (the rule is an
    // error there); the JSON report is still on stdout.
    stdout = typeof error.stdout === "string" ? error.stdout : (error.stdout ?? "").toString();
    if (!stdout.trim()) throw new Error(`biome ${args.join(" ")} failed without a report: ${error.message}`);
  }
  return JSON.parse(stdout);
}

/** biome.json `overrides` that switch `style/noNonNullAssertion` off / back on. */
export function loadNonNullPolicy(rootDir = process.cwd()) {
  const config = JSON.parse(readFileSync(join(rootDir, "biome.json"), "utf8"));
  const allowlisted = [];
  const enforced = [];
  for (const override of config.overrides ?? []) {
    const rule = override.linter?.rules?.style?.noNonNullAssertion;
    if (rule === "off") allowlisted.push(...(override.includes ?? []));
    else if (rule === "error") enforced.push(...(override.includes ?? []));
  }
  return { allowlisted, enforced };
}

/** 1 for an existing path, else the number of files matching a single-`*` glob. */
function matchingFileCount(rootDir, pattern) {
  if (!pattern.includes("*")) return existsSync(join(rootDir, pattern)) ? 1 : 0;
  const dir = join(rootDir, dirname(pattern));
  if (!existsSync(dir)) return 0;
  const escaped = basename(pattern)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\\\*/g, "[^/]*");
  const matcher = new RegExp(`^${escaped}$`);
  return readdirSync(dir).filter((name) => matcher.test(name)).length;
}

/** Sites per allowlisted directory, sites outside the allowlist, enforced-file counts. */
export function measureNonNullAssertions(rootDir = process.cwd()) {
  const report = runBiomeJson(rootDir, [
    "lint",
    "--only=style/noNonNullAssertion",
    `--max-diagnostics=${NON_NULL_DIAGNOSTIC_LIMIT}`,
    "--reporter=json",
    ".",
  ]);
  const { allowlisted, enforced } = loadNonNullPolicy(rootDir);
  // `--only` still emits non-lint diagnostics (e.g. a biome.json schema-version info), which are
  // neither assertion sites nor comparable with the error/warning summary.
  const diagnostics = report.diagnostics.filter((diagnostic) => diagnostic.category.startsWith("lint/"));
  const expected = report.summary.errors + report.summary.warnings;
  if (diagnostics.length !== expected) {
    throw new Error(
      `non-null assertion measurement truncated: ${diagnostics.length} of ${expected} diagnostics reported — raise NON_NULL_DIAGNOSTIC_LIMIT`,
    );
  }
  // An allowlist entry may carry a `*` segment (`packages/providers/*/src/**`), so match with a regex.
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dirs = allowlisted
    .map((glob) => {
      const base = glob.replace(/\/\*\*$/, "");
      const pattern = base.split("*").map(escape).join("[^/]+");
      return { key: base, pattern: new RegExp(`^${pattern}/`) };
    })
    .sort((a, b) => b.key.length - a.key.length);
  const byPath = Object.fromEntries(dirs.map((dir) => [dir.key, 0]));
  const outside = [];
  for (const diagnostic of diagnostics) {
    const path = diagnostic.location.path;
    const match = dirs.find((dir) => dir.pattern.test(path));
    if (match) byPath[match.key] += 1;
    else outside.push(path);
  }
  return {
    total: expected,
    byPath,
    outside,
    enforced: enforced.map((pattern) => ({
      pattern,
      files: matchingFileCount(rootDir, pattern),
      sites: diagnostics.filter((diagnostic) => diagnostic.location.path === pattern).length,
    })),
  };
}

/** Pure comparison so every failure mode is unit-testable without re-running biome. */
export function evaluateNonNullBudget({ budget, measured }) {
  const checks = [];
  const recorded = budget.byPath ?? {};
  for (const [dir, sites] of Object.entries(measured.byPath)) {
    const ceiling = recorded[dir];
    if (ceiling === undefined) {
      checks.push({ ok: false, message: `${dir}: allowlisted in biome.json but missing from budgets.json nonNullAssertions.byPath` });
      continue;
    }
    checks.push({ ok: sites <= ceiling, message: `${dir}: measured ${sites} non-null assertion(s) vs recorded ${ceiling}` });
    checks.push({ ok: sites > 0, message: `${dir}: no sites left — drop the biome.json allowlist entry and the budget row` });
  }
  for (const dir of Object.keys(recorded)) {
    checks.push({ ok: dir in measured.byPath, message: `budgets.json records ${dir} but biome.json does not allowlist it` });
  }
  checks.push({ ok: measured.total <= budget.ceiling, message: `total: measured ${measured.total} vs ceiling ${budget.ceiling}` });
  checks.push({
    ok: measured.outside.length === 0,
    message: `${measured.outside.length} non-null assertion site(s) outside the allowlist: ${[...new Set(measured.outside)].slice(0, 5).join(", ")}`,
  });
  for (const entry of measured.enforced) {
    checks.push({ ok: entry.files > 0, message: `${entry.pattern}: no file matches this enforced path — fix the biome.json override` });
    checks.push({
      ok: entry.sites === 0,
      message: `${entry.pattern}: ${entry.sites} non-null assertion(s) in a path that must stay clean`,
    });
  }
  return checks;
}

// --- cognitive complexity ceiling and ratchet (plan 267 Task 3) --------------
//
// biome.json turns `complexity/noExcessiveCognitiveComplexity` on at a root ceiling, with
// an override that gives the memory track (`packages/memory/**`, `scripts/memory-bench/**`)
// its own. budgets.json `cognitiveComplexity` records both ceilings and, per directory, how
// many functions still score over 40; every number only goes down.
//
// The count is measured with the rule at 40 from a config written to a temp directory
// outside the repository: a second root biome.json inside the tree makes `biome lint .` fail
// ("Found a nested root configuration"), and `--config-path` accepts only a root config. With
// VCS off, the files are listed explicitly — the ones git tracks or would track, as
// `bun run lint` sees them.

/** Biome rejects nothing above its maximum: a ceiling of 255 is accepted and then passes every function. */
export const BIOME_MAX_COMPLEXITY = 254;
export const COMPLEXITY_RATCHET_SCORE = 40;
const LINTED_SOURCE = /\.(?:[cm]?[jt]sx?|[cm]ts)$/;

/** The ratchet's directory key: `src`, `scripts`, `examples`, `apps/<name>`, `packages/<group>/<name>`. */
export function complexityPathKey(path) {
  const parts = path.split("/");
  if (parts[0] === "packages") return parts.slice(0, 3).join("/");
  if (parts[0] === "apps") return parts.slice(0, 2).join("/");
  return parts[0];
}

/** The root ceiling and each override ceiling of `noExcessiveCognitiveComplexity` in biome.json. */
export function loadComplexityPolicy(rootDir = process.cwd()) {
  const config = JSON.parse(readFileSync(join(rootDir, "biome.json"), "utf8"));
  const ceilingOf = (rule) => (typeof rule === "object" && rule?.level === "error" ? rule.options?.maxAllowedComplexity : undefined);
  const overrides = [];
  for (const override of config.overrides ?? []) {
    const rule = override.linter?.rules?.complexity?.noExcessiveCognitiveComplexity;
    if (rule !== undefined) overrides.push({ includes: override.includes ?? [], ceiling: ceilingOf(rule) });
  }
  return { ceiling: ceilingOf(config.linter?.rules?.complexity?.noExcessiveCognitiveComplexity), overrides, files: config.files };
}

/** Functions scoring over 40, per ratchet directory, with the worst few for the failure message. */
export function measureCognitiveComplexity(rootDir = process.cwd()) {
  const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = [...new Set(listed.split("\0"))].filter((file) => LINTED_SOURCE.test(file) && existsSync(join(rootDir, file)));
  const configDir = mkdtempSync(join(tmpdir(), "prism-complexity-"));
  try {
    const { files: filesConfig } = loadComplexityPolicy(rootDir);
    const config = {
      vcs: { enabled: false },
      files: filesConfig,
      linter: {
        enabled: true,
        rules: {
          complexity: {
            noExcessiveCognitiveComplexity: { level: "error", options: { maxAllowedComplexity: COMPLEXITY_RATCHET_SCORE } },
          },
        },
      },
    };
    writeFileSync(join(configDir, "biome.json"), JSON.stringify(config));
    const report = runBiomeJson(rootDir, [
      "lint",
      `--config-path=${configDir}`,
      "--only=complexity/noExcessiveCognitiveComplexity",
      `--max-diagnostics=${NON_NULL_DIAGNOSTIC_LIMIT}`,
      "--reporter=json",
      ...files,
    ]);
    const diagnostics = report.diagnostics.filter((diagnostic) => diagnostic.category === "lint/complexity/noExcessiveCognitiveComplexity");
    if (diagnostics.length !== report.summary.errors) {
      throw new Error(`complexity measurement truncated: ${diagnostics.length} of ${report.summary.errors} diagnostics reported`);
    }
    const functions = diagnostics.map((diagnostic) => ({
      path: diagnostic.location.path,
      line: diagnostic.location.start?.line,
      score: Number(/complexity of (\d+)/.exec(diagnostic.message ?? JSON.stringify(diagnostic))?.[1]),
    }));
    const byPath = {};
    for (const fn of functions) byPath[complexityPathKey(fn.path)] = (byPath[complexityPathKey(fn.path)] ?? 0) + 1;
    return { total: functions.length, byPath, files: files.length, functions: functions.sort((a, b) => b.score - a.score) };
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

/** Pure comparison so every failure mode is unit-testable without re-running biome. */
export function evaluateComplexityBudget({ budget, measured, policy }) {
  const checks = [];
  const recorded = budget.over40?.byPath ?? {};
  for (const [dir, count] of Object.entries(measured.byPath)) {
    const ceiling = recorded[dir];
    if (ceiling === undefined) {
      checks.push({
        ok: false,
        message: `${dir}: ${count} function(s) over ${COMPLEXITY_RATCHET_SCORE} in a directory with no budgets.json row (split them)`,
      });
      continue;
    }
    checks.push({
      ok: count <= ceiling,
      message: `${dir}: measured ${count} function(s) over ${COMPLEXITY_RATCHET_SCORE} vs recorded ${ceiling}`,
    });
  }
  for (const [dir, ceiling] of Object.entries(recorded)) {
    if (!(dir in measured.byPath)) {
      checks.push({
        ok: false,
        message: `${dir}: no function over ${COMPLEXITY_RATCHET_SCORE} left (recorded ${ceiling}) — drop the budget row`,
      });
    }
  }
  checks.push({
    ok: measured.total <= budget.over40.total,
    message: `total: measured ${measured.total} function(s) over ${COMPLEXITY_RATCHET_SCORE} vs recorded ${budget.over40.total}`,
  });
  checks.push({
    ok: policy.ceiling === budget.ceiling,
    message: `biome.json root ceiling ${policy.ceiling} vs budgets.json ceiling ${budget.ceiling}`,
  });
  const memory = policy.overrides.find((override) => override.includes.includes("packages/memory/**"));
  checks.push({
    ok: memory !== undefined && memory.ceiling === budget.memoryCeiling,
    message: `biome.json memory override ceiling ${memory?.ceiling} vs budgets.json memoryCeiling ${budget.memoryCeiling}`,
  });
  checks.push({
    ok: policy.overrides.every((override) => override === memory),
    message: "biome.json may set the complexity rule in one override only (the memory track)",
  });
  for (const [name, value] of [
    ["ceiling", budget.ceiling],
    ["memoryCeiling", budget.memoryCeiling],
  ]) {
    checks.push({
      ok: Number.isInteger(value) && value >= COMPLEXITY_RATCHET_SCORE && value <= BIOME_MAX_COMPLEXITY,
      message: `cognitiveComplexity.${name} ${value} must be an integer in ${COMPLEXITY_RATCHET_SCORE}..${BIOME_MAX_COMPLEXITY} (Biome accepts 255 silently and then fails nothing)`,
    });
  }
  return checks;
}

// --- kernel size budget (plan 174 Task 10) -----------------------------------
//
// The kernel is the one package whose size is a product decision, so its ceilings are
// strict — a breach names the metric and the delta, and rebaselining means editing
// `budgets.json` `kernel.<metric>` with a recorded reason (the `exportCounts`
// convention). The tarball metrics are measured from the pack `scripts/release-gates.mjs`
// already makes for the deny list, so this adds no second pack.

/** Non-test lines under `<cwd>/src`, counting only newline-terminated content lines. */
export function measureKernelSourceLines(cwd = process.cwd()) {
  const walk = (dir) => {
    let out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) out = out.concat(walk(path));
      else if (entry.isFile() && path.endsWith(".ts") && !path.includes(`${sep}__tests__${sep}`)) out.push(path);
    }
    return out;
  };
  let lines = 0;
  for (const file of walk(join(cwd, "src"))) {
    const text = readFileSync(file, "utf8");
    if (text !== "") lines += text.replace(/\n$/, "").split("\n").length;
  }
  return lines;
}

/** Pure comparison so a breach is unit-testable without packing a tarball. */
export function checkKernelBudget(budget, measured) {
  const checks = [];
  for (const metric of ["packedBytes", "unpackedBytes", "fileCount", "rootExports", "sourceLines"]) {
    const ceiling = budget?.[metric]?.ceiling;
    if (typeof ceiling !== "number") {
      checks.push({ ok: false, message: `kernel ${metric}: budgets.json kernel.${metric}.ceiling is missing` });
      continue;
    }
    const delta = measured[metric] - ceiling;
    checks.push({
      ok: delta <= 0,
      message:
        delta > 0
          ? `kernel ${metric} grew: measured ${measured[metric]} vs ceiling ${ceiling} (+${delta}) — shrink it or rebaseline budgets.json kernel.${metric} with a reason`
          : `kernel ${metric}: measured ${measured[metric]} vs ceiling ${ceiling}`,
    });
  }
  return checks;
}

// --- host-builder size budget (plan 215 Task 14) ------------------------------
//
// `@arnilo/prism-hosts/host-builder` ships generated indexes and example sources, so the hosts tarball grows with the
// public surface. The baseline is measured from the same pack the deny list inspects.

/** Pure comparison so a breach is unit-testable without packing a tarball. */
export function checkHostBuilderBudget(budget, measured) {
  const checks = [];
  for (const metric of ["packedBytes", "unpackedBytes"]) {
    const baseline = budget?.[metric]?.baseline;
    const tolerance = budget?.[metric]?.tolerance;
    if (typeof baseline !== "number" || typeof tolerance !== "number") {
      checks.push({ ok: false, message: `host-builder ${metric}: budgets.json hosts.${metric} needs a baseline and a tolerance` });
      continue;
    }
    const check = checkUpperBound(`host-builder ${metric}`, measured[metric], baseline, tolerance);
    checks.push(
      check.ok ? check : { ok: false, message: `${check.message} — regenerate or rebaseline budgets.json hosts.${metric} with a reason` },
    );
  }
  return checks;
}
