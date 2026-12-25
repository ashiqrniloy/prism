#!/usr/bin/env node
/**
 * Plan 267 Task 7: synchronous filesystem and process calls, counted per directory.
 *
 * A sync `fs` call (`readFileSync`, `statSync`, …, every `*Sync` export of `node:fs`) or a sync
 * process call (`execSync`, `execFileSync`, `spawnSync`) blocks the event loop. None may sit on a
 * per-run, per-tool-call or per-request path; the ones left are CLI one-shots, start-time reads and
 * test kits, and `budgets.json#syncCalls` keeps their count from growing.
 *
 * Scope: `src/`, `packages/` and `apps/` files git tracks or would track, outside tests
 * (`__tests__/`, `*.test.*`), `scripts/` directories and `packages/memory/**` (the memory track).
 * Literals and comments are blanked first, so a call named in a string or a comment is not counted;
 * a function *definition* with a sync name is not a call either.
 *
 *   bun scripts/sync-calls.mjs           # byPath counts and every site
 *   bun scripts/sync-calls.mjs --json    # { total, byPath } for budgets.json
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { blankComments } from "./source-literals.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const PROCESS_SYNC = ["execSync", "execFileSync", "spawnSync"];
/** Every sync call this gate counts: the `node:fs` `*Sync` exports plus the three process calls. */
export const SYNC_CALL_NAMES = Object.freeze([...Object.keys(fs).filter((name) => /^[a-z]\w*Sync$/.test(name)), ...PROCESS_SYNC].sort());

const CALL = new RegExp(String.raw`(?<![\w$])(${SYNC_CALL_NAMES.join("|")})\s*(?:<[^>()]*>)?\s*\(`, "g");
const FUNCTION_KEYWORD = /\bfunction\s*\*?\s*$/;

/** Index just past the `)` that closes the `(` at `open`, in literal-free code. */
function closingParen(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")" && --depth === 0) return i + 1;
  }
  return code.length;
}

/** A `function name(` or a method definition `name(…) {` / `name(…): T {`, not a call. */
function isDefinition(code, match) {
  if (FUNCTION_KEYWORD.test(code.slice(Math.max(0, match.index - 40), match.index))) return true;
  const after = code.slice(closingParen(code, match.index + match[0].length - 1)).trimStart();
  return after.startsWith("{") || (after.startsWith(":") && !after.startsWith("::"));
}

/** Is `path` (repo-relative, `/`-separated) in the gate's scope? */
export function inSyncScope(path) {
  if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(path)) return false;
  if (path.endsWith(".d.ts")) return false;
  if (path.includes("/__tests__/") || /\.test\.[mc]?[jt]sx?$/.test(path)) return false;
  if (path.startsWith("packages/memory/")) return false;
  if (path.split("/").includes("scripts")) return false;
  return path.startsWith("src/") || path.startsWith("packages/") || path.startsWith("apps/");
}

/** The budget's directory key, as the complexity ratchet's: `src`, `apps/<name>`, `packages/<group>/<name>`. */
export function syncCallPathKey(path) {
  const parts = path.split("/");
  if (parts[0] === "packages") return parts.slice(0, 3).join("/");
  if (parts[0] === "apps") return parts.slice(0, 2).join("/");
  return parts[0];
}

/** Every sync call in `source` as `{ line, name }`. */
export function findSyncCalls(source) {
  const code = blankComments(source);
  const found = [];
  for (const match of code.matchAll(CALL)) {
    if (isDefinition(code, match)) continue;
    found.push({ line: code.slice(0, match.index).split("\n").length, name: match[1] });
  }
  return found;
}

/** `{ total, byPath, sites }` over the live tree. */
export function measureSyncCalls(rootDir = ROOT) {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "src", "packages", "apps"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(inSyncScope);
  const byPath = {};
  const sites = [];
  for (const path of [...new Set(files)].sort()) {
    let source;
    try {
      source = fs.readFileSync(join(rootDir, path), "utf8");
    } catch (error) {
      // A file git lists but the tree no longer has (deleted, not yet staged) calls nothing.
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const call of findSyncCalls(source)) {
      sites.push(`${path}:${call.line} ${call.name}`);
      const key = syncCallPathKey(path);
      byPath[key] = (byPath[key] ?? 0) + 1;
    }
  }
  return { total: sites.length, byPath: Object.fromEntries(Object.entries(byPath).sort(([a], [b]) => a.localeCompare(b))), sites };
}

/**
 * The ratchet, as a pure comparison: each directory at or under its recorded count, a directory
 * with no row has none, a row whose directory reached zero is dropped, and the total holds.
 */
export function evaluateSyncCallBudget({ budget, measured }) {
  const checks = [];
  const recorded = budget.byPath ?? {};
  for (const [dir, count] of Object.entries(measured.byPath)) {
    const ceiling = recorded[dir];
    if (ceiling === undefined) {
      checks.push({
        ok: false,
        message: `${dir}: ${count} sync fs/process call(s) in a directory with no budgets.json syncCalls row (use the async form)`,
      });
      continue;
    }
    checks.push({ ok: count <= ceiling, message: `${dir}: measured ${count} sync fs/process call(s) vs recorded ${ceiling}` });
  }
  for (const [dir, ceiling] of Object.entries(recorded)) {
    if (!(dir in measured.byPath)) {
      checks.push({ ok: false, message: `${dir}: no sync call left (recorded ${ceiling}) — drop the budget row` });
    }
  }
  checks.push({
    ok: measured.total <= budget.total,
    message: `total: measured ${measured.total} sync call(s) vs recorded ${budget.total}`,
  });
  return checks;
}

if (import.meta.main) {
  const measured = measureSyncCalls();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ total: measured.total, byPath: measured.byPath }, null, 2));
  } else {
    for (const site of measured.sites) console.log(site);
    console.log(`\n${measured.total} sync calls`);
    for (const [dir, count] of Object.entries(measured.byPath)) console.log(`${String(count).padStart(5)}  ${dir}`);
  }
}
