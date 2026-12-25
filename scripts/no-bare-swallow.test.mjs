#!/usr/bin/env node
import { describe, it } from "bun:test";
/**
 * Plan 267 Task 6: every swallowed error is a named decision. A bare `.catch(() => {})`,
 * `.catch(() => undefined)`, `.catch(() => null)`, `.catch(() => void 0)` (any unused parameter
 * included) or an empty `catch {}` drops an error without saying why. Name the decision with
 * `ignore("<reason>")` from `@arnilo/prism/util`, or write a comment in the empty body that says why
 * dropping is correct. A comment of fewer than three words ("ignore", "best effort") is not a reason.
 *
 * Out of scope: tests and `packages/memory/**` (the memory track). `packages/*\/scripts/**` and
 * `apps/*\/scripts/**` are in scope: they are tracked source like any other. String, template and
 * regular-expression literals are skipped, so a `catch{}` inside an injected page script is not a
 * swallow of this process's errors.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { blankLiterals } from "./source-literals.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Words a comment needs before it counts as a reason. */
const MIN_REASON_WORDS = 3;

function inScope(path) {
  if (!/\.(ts|tsx|mts|js|mjs)$/.test(path)) return false;
  if (path.includes("/__tests__/") || /\.test\.[mc]?[jt]sx?$/.test(path)) return false;
  if (path.startsWith("packages/memory/")) return false;
  return path.startsWith("src/") || path.startsWith("packages/") || path.startsWith("apps/");
}

const COMMENTS = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))*`;
const PARAM = String.raw`(?:\(\s*(?:[\w$]+\s*(?::\s*[\w$]+\s*)?)?\)|[\w$]+)`;
const ARROW_CATCH = new RegExp(String.raw`\.catch\(\s*${PARAM}\s*=>\s*(?:\{(${COMMENTS})\}|undefined\b|null\b|void\s+0\b)\s*\)`, "g");
const EMPTY_CATCH = new RegExp(String.raw`(?<![.\w$])catch\s*(?:\(\s*[^)]*\))?\s*\{(${COMMENTS})\}`, "g");

function commentWords(body) {
  const text = body.replace(/\/\*|\*\/|\/\//g, " ").replace(/^\s*\*/gm, " ");
  return text.split(/\s+/).filter((word) => /\w/.test(word)).length;
}

/** Every `path:line` in `source` that swallows an error without a named reason. */
export function findBareSwallows(path, source) {
  const code = blankLiterals(source);
  const found = [];
  for (const pattern of [ARROW_CATCH, EMPTY_CATCH]) {
    for (const match of code.matchAll(pattern)) {
      const body = match[1];
      if (body !== undefined && commentWords(body) >= MIN_REASON_WORDS) continue;
      const line = code.slice(0, match.index).split("\n").length;
      found.push(`${path}:${line}`);
    }
  }
  return found.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

function liveSwallows() {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "src", "packages", "apps"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter(inScope);
  const found = [];
  for (const path of files) {
    let source;
    try {
      source = readFileSync(join(ROOT, path), "utf8");
    } catch (error) {
      // A file git lists but the tree no longer has (deleted, not yet staged) swallows nothing.
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    found.push(...findBareSwallows(path, source));
  }
  return found;
}

const LIST_ONLY = import.meta.main && process.argv.includes("--list");
if (LIST_ONLY) console.log(liveSwallows().join("\n"));

// `bun scripts/no-bare-swallow.test.mjs --list` prints the live sites; `bun test` runs the gate.
if (!LIST_ONLY)
  describe("plan 267 Task 6: every swallowed error is a named decision", () => {
    it("no_bare_swallow_outside_tests", () => {
      assert.deepEqual(liveSwallows(), [], 'name each swallow with ignore("<reason>") from @arnilo/prism/util');
    });

    it("no_bare_swallow_finds_planted_forms", () => {
      const source = [
        "a.catch(() => {});",
        "a.catch(() => undefined);",
        "a.catch((_error) => null);",
        "a.catch(_ => void 0);",
        "a.catch((error: unknown) => {\n});",
        "try { x(); } catch {}",
        "try { x(); } catch (error) {\n}",
        "a.catch(ignore('temp dir cleanup is best effort'));",
        "a.catch((error) => { log(error); });",
        "try { x(); } catch { return; }",
      ].join("\n");
      assert.deepEqual(findBareSwallows("p.ts", source), ["p.ts:1", "p.ts:2", "p.ts:3", "p.ts:4", "p.ts:5", "p.ts:7", "p.ts:8"]);
    });

    it("no_bare_swallow_ignores_string_literals", () => {
      const source = [
        `const script = 'try{Object.defineProperty(self,n,{value:b})}catch{}';`,
        'const other = "p.catch(() => {})";',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture is source text holding a template literal.
        "const t = `x ${a.b} catch {} ${`nested ${c}`}`;",
        "const r = /catch\\s*\\{\\}/;",
        "a.catch(() => {}); // a real one after the literals",
      ].join("\n");
      assert.deepEqual(findBareSwallows("p.ts", source), ["p.ts:5"]);
    });

    it("one_word_comment_catch_is_bare", () => {
      const source = [
        "try { x(); } catch {\n  // ignore\n}",
        "try { x(); } catch {\n  // best effort\n}",
        "a.catch(() => {\n  /* continue */\n});",
        "try { x(); } catch {\n  // the file may already be gone: removal is idempotent\n}",
      ].join("\n");
      assert.deepEqual(findBareSwallows("p.ts", source), ["p.ts:1", "p.ts:4", "p.ts:7"]);
    });
  });
