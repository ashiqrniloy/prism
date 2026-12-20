/**
 * Plan 258 Task 9: the ripgrep engine maps `rg --json` to the JS scan's result shape, falls back to
 * the JS scan for a pattern `rg` rejects, and filters protected paths. Skipped where `rg` is absent.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createGrepTool } from "../grep.js";
import { findRipgrep, searchWithRipgrep } from "../repository/ripgrep.js";
import { createLocalRepositoryOperations, literalMatcher, resolveRepositoryLimits } from "../repository.js";

const rg = findRipgrep();
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "prism-rg-"));
  dirs.push(root);
  await mkdir(join(root, "src", "deep"), { recursive: true });
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(root, ".hidden"), { recursive: true });
  await writeFile(join(root, "src", "a.ts"), "const Alpha = 1;\nfunction alpha() {}\n// TODO alpha\nlast\n");
  await writeFile(join(root, "src", "deep", "b.ts"), "x\ny\nalpha beta alpha\nz\n");
  await writeFile(join(root, "src", "ünï.txt"), "héllo alpha\r\nwörld\n");
  await writeFile(join(root, "src", "c.md"), "ALPHA in caps\nno newline alpha");
  await writeFile(join(root, "node_modules", "pkg", "i.js"), "alpha\n");
  await writeFile(join(root, ".hidden", "h.txt"), "alpha\n");
  await writeFile(join(root, "bin.dat"), Buffer.from([0x61, 0x6c, 0x70, 0x68, 0x61, 0, 1, 2]));
  return root;
}

function ctx(): ToolExecutionContext {
  return { toolCallId: "t1", sessionId: "s1", runId: "r1" } as ToolExecutionContext;
}

function text(result: { content?: readonly { type: string; text?: string }[] }): string {
  return (result.content ?? []).map((part) => part.text ?? "").join("");
}

describe("findRipgrep", () => {
  it("skips relative PATH entries", () => {
    assert.equal(findRipgrep({ PATH: "relative/bin:./bin" }), undefined);
  });
});

describe.skipIf(rg === undefined)("ripgrep engine", () => {
  const limits = resolveRepositoryLimits();

  it("ripgrep_and_js_results_agree", async () => {
    const root = await fixture();
    const cases = [
      { query: "alpha", caseSensitive: true, context: 0 },
      { query: "alpha", caseSensitive: false, context: 1 },
      { query: "alpha", caseSensitive: true, context: 2, glob: "src/**/*.ts" },
      { query: "alpha", caseSensitive: false, context: 0, includeHidden: true },
      { query: "wörld", caseSensitive: true, context: 1 },
    ];
    for (const item of cases) {
      const viaRg = await searchWithRipgrep(
        rg as string,
        {
          root,
          query: item.query,
          regex: false,
          caseSensitive: item.caseSensitive,
          includeHidden: item.includeHidden === true,
          exclude: limits.exclude,
          ...(item.glob !== undefined ? { glob: item.glob } : {}),
          context: item.context,
          maxMatches: limits.maxMatches,
          deadlineMs: 10_000,
        },
        limits,
      );
      assert.equal(viaRg.kind, "result");
      const viaJs = await createLocalRepositoryOperations().search({
        root,
        query: item.query,
        caseSensitive: item.caseSensitive,
        includeHidden: item.includeHidden === true,
        context: item.context,
        ...(item.glob !== undefined ? { glob: item.glob } : {}),
        matcher: literalMatcher(item.query, item.caseSensitive, limits.maxPatternBytes, limits.maxLineBytes),
      });
      if (viaRg.kind !== "result") continue;
      assert.deepEqual(viaRg.result.matches, viaJs.matches, JSON.stringify(item));
      assert.equal(viaRg.result.truncated, false);
      assert.equal(viaRg.result.filesSkippedProtected, 0);
    }
  });

  it("match_cap_stops_the_process", async () => {
    const root = await fixture();
    const outcome = await searchWithRipgrep(
      rg as string,
      {
        root,
        query: "alpha",
        regex: false,
        caseSensitive: false,
        includeHidden: false,
        exclude: [],
        context: 0,
        maxMatches: 2,
        deadlineMs: 10_000,
      },
      limits,
    );
    assert.equal(outcome.kind, "result");
    if (outcome.kind !== "result") return;
    assert.equal(outcome.result.matches.length, 2);
    assert.equal(outcome.result.truncatedBy, "matches");
  });

  it("grep_tool_reports_the_rg_engine", async () => {
    const root = await fixture();
    const result = await createGrepTool(root, { ripgrepPath: rg }).execute({ pattern: "alp\\w+ beta" }, ctx());
    assert.equal(result.error, undefined, text(result));
    assert.equal(result.metadata?.engine, "rg");
    assert.equal(text(result), "src/deep/b.ts:3:alpha beta alpha");
  });

  it("rg_rejected_pattern_falls_back_to_js", async () => {
    const root = await fixture();
    const result = await createGrepTool(root, { ripgrepPath: rg }).execute({ pattern: "(?<=Al)pha" }, ctx());
    assert.equal(result.error, undefined, text(result));
    assert.equal(result.metadata?.engine, "js");
    assert.equal(text(result), "src/a.ts:1:const Alpha = 1;");
  });

  it("a_pattern_invalid_for_both_engines_is_an_error", async () => {
    const root = await fixture();
    const result = await createGrepTool(root, { ripgrepPath: rg }).execute({ pattern: "(unclosed" }, ctx());
    assert.ok(result.error !== undefined);
  });

  it("protected_paths_filtered_from_rg_results", async () => {
    const root = await fixture();
    const result = await createGrepTool(root, { ripgrepPath: rg, skipPath: (path) => path === "src/a.ts" }).execute(
      { pattern: "alpha", literal: true, outputMode: "files_with_matches" },
      ctx(),
    );
    assert.equal(result.metadata?.engine, "rg");
    assert.equal(text(result), "src/c.md\nsrc/deep/b.ts\nsrc/ünï.txt");
    assert.equal(result.metadata?.filesSkippedProtected, 1);
  });

  it("a_file_start_path_uses_the_js_scan", async () => {
    const root = await fixture();
    const result = await createGrepTool(root, { ripgrepPath: rg }).execute({ pattern: "beta", path: "src/deep/b.ts" }, ctx());
    assert.equal(result.metadata?.engine, "js");
    assert.equal(text(result), "src/deep/b.ts:3:alpha beta alpha");
  });
});
