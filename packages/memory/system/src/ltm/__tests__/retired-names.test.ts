/**
 * Plan 209 Task 3: the pinned core became the standing rules. 0.13.0 is unpublished, so the retired names
 * are removed, not aliased. A repo-wide scan (source, packages, apps, scripts, examples, docs) fails on any.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../../../..");
const SCAN = ["src", "packages", "apps", "scripts", "examples", "docs"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "history", "_evidence", "graft", "coverage"]);
const SKIP_FILES = /(^|\/)(CHANGELOG\.md|migrate-to-[0-9.]+\.md)$/;
// Built from fragments so this file does not contain the names it forbids.
const c = "co" + "re";
const RETIRED: readonly [string, RegExp][] = [
  ["the derived rules file name", new RegExp(`\\b${c}\\.md\\b`)],
  ["createFabric" + "Core", new RegExp(`\\bcreateFabric${c[0]?.toUpperCase()}${c.slice(1)}\\b`)],
  ["resolveFabric" + "CoreOptions", new RegExp(`\\bresolveFabric${c[0]?.toUpperCase()}${c.slice(1)}Options\\b`)],
  ["MemoryFabric" + "CoreConfig", new RegExp(`\\bMemoryFabric${c[0]?.toUpperCase()}${c.slice(1)}Config\\b`)],
  ["the block source", new RegExp(`fabric-${c}\\b`)],
  ["the block heading", new RegExp(`${c[0]?.toUpperCase()}${c.slice(1)} memory \\(`)],
  ["the budget field", new RegExp(`\\b${c}\\.(maxTokens|scopes|kinds)\\b`)],
];

// Plan 219 Task 3: session consolidation and the observational promotion path, retired with no alias.
const k = "Consolid" + "ation";
const CONSOLIDATION_RETIRED: readonly [string, RegExp][] = [
  ["the consolidate command", new RegExp(`memory:${"conso"}lidate\\b`)],
  ["the fabric consolidate method", new RegExp(`\\b(?:fabric|ltm)\\.${"conso"}lidate\\(`)],
  ["the consolidation module", new RegExp(`ltm/${k.toLowerCase()}/`)],
  ["the pass", new RegExp(`\\brun${k}Pass\\b`)],
  ["the gatherer", new RegExp(`\\bgather${k}Candidates\\b`)],
  ["the pattern sets", new RegExp(`\\b${k.toUpperCase()}_PATTERNS\\b`)],
  ["the observational-material check", new RegExp(`\\bhasNewObservational${"Material"}\\b`)],
  ["the promote config types", new RegExp(`\\b(?:MemoryFabric|Resolved)Pro${"mote"}Config\\b`)],
  ["the pass report", new RegExp(`\\bFabric${k}Report\\b`)],
  ["the extractor reason", new RegExp(`\\b${k}ExtractionReason\\b`)],
  ["the promotion weights", new RegExp(`\\bPro${"motion"}Weights\\b`)],
  ["the consolidate types", new RegExp(`\\bMemoryFabric${"Conso"}lidate(?:Options|Result|Source)\\b`)],
  ["the promote root", new RegExp(`\\bpro${"mote"}Root\\b`)],
];
// Migration pages name the removed surface by design.
const CONSOLIDATION_SKIP =
  /(^|\/)(CHANGELOG\.md|migrate-to-[0-9.]+\.md|migration\.md|limits-inventory\.json|limits\.md|retired-names\.json)$/;

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) yield* walk(path);
    else if (/\.(ts|mjs|md|json)$/.test(name) && stat.size < 2_000_000) yield path;
  }
}

describe("retired pinned-core names (plan 209 Task 3)", () => {
  it("retired_core_names_absent_repo_wide", () => {
    const hits: string[] = [];
    for (const top of SCAN) {
      const dir = join(ROOT, top);
      try {
        statSync(dir);
      } catch {
        continue;
      }
      for (const path of walk(dir)) {
        const rel = relative(ROOT, path).split("\\").join("/");
        if (SKIP_FILES.test(rel) || rel.endsWith("retired-names.test.ts")) continue;
        const text = readFileSync(path, "utf8");
        for (const [label, pattern] of RETIRED) if (pattern.test(text)) hits.push(`${rel}: ${label}`);
      }
    }
    assert.deepEqual(hits, []);
  });

  it("consolidation_names_absent_repo_wide", () => {
    const hits: string[] = [];
    for (const top of SCAN) {
      const dir = join(ROOT, top);
      try {
        statSync(dir);
      } catch {
        continue;
      }
      for (const path of walk(dir)) {
        const rel = relative(ROOT, path).split("\\").join("/");
        if (CONSOLIDATION_SKIP.test(rel) || rel.endsWith("retired-names.test.ts")) continue;
        const text = readFileSync(path, "utf8");
        for (const [label, pattern] of CONSOLIDATION_RETIRED) if (pattern.test(text)) hits.push(`${rel}: ${label}`);
      }
    }
    assert.deepEqual(hits, []);
  });
});
