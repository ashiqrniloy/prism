import { test } from "bun:test";
import assert from "node:assert/strict";
import { matchGlobPattern } from "../glob-match.js";

// The backtracking matcher this module used before plan 258 Task 8, kept here
// only as the reference the linear matcher must agree with.
function previousMatchGlob(pattern: string, path: string): boolean {
  const split = (text: string): string[] => {
    const normalized = text.replace(/\\/g, "/");
    if (normalized === "") return [];
    const parts = normalized.split("/");
    if (parts.length > 0 && parts[0] === "") parts.shift();
    if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
    return parts;
  };
  const segment = (p: string, s: string): boolean => {
    const go = (pi: number, si: number): boolean => {
      if (pi === p.length) return si === s.length;
      const pc = p[pi];
      if (pc === "*") {
        if (pi === p.length - 1) return true;
        for (let k = si; k <= s.length; k++) if (go(pi + 1, k)) return true;
        return false;
      }
      if (pc === "?") return si < s.length && go(pi + 1, si + 1);
      return si < s.length && pc === s[si] && go(pi + 1, si + 1);
    };
    return go(0, 0);
  };
  const segments = (pp: readonly string[], sp: readonly string[], pi: number, pj: number): boolean => {
    while (pi < pp.length) {
      if (pp[pi] === "**") {
        pi++;
        if (pi === pp.length) return true;
        for (let k = pj; k <= sp.length; k++) if (segments(pp, sp, pi, k)) return true;
        return false;
      }
      if (pj >= sp.length || !segment(pp[pi], sp[pj])) return false;
      pi++;
      pj++;
    }
    return pj === sp.length;
  };
  const pp = split(pattern);
  const sp = split(path);
  if (pp.length === 0) return sp.length === 0;
  return segments(pp, sp, 0, 0);
}

function elapsedMs(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

test("star_heavy_pattern_is_linear", () => {
  const name = "a".repeat(30);
  let matched = true;
  const ms = elapsedMs(() => {
    matched = matchGlobPattern("*a*a*a*a*a*a*a*a*b", name);
  });
  assert.equal(matched, false);
  assert.ok(ms < 10, `star-heavy pattern took ${ms.toFixed(2)} ms`);
  // A long name with many stars stays fast too.
  const long = "a".repeat(4_000);
  const longMs = elapsedMs(() => assert.equal(matchGlobPattern(`${"*a".repeat(200)}*b`, long), false));
  assert.ok(longMs < 200, `long star-heavy pattern took ${longMs.toFixed(2)} ms`);
});

test("repeated_globstar_is_linear", () => {
  const deep = `${Array.from({ length: 25 }, (_, i) => `d${i}`).join("/")}/y.ts`;
  const pattern = `${"**/".repeat(10)}x.ts`;
  let matched = true;
  const ms = elapsedMs(() => {
    matched = matchGlobPattern(pattern, deep);
  });
  assert.equal(matched, false);
  assert.ok(ms < 10, `repeated globstar took ${ms.toFixed(2)} ms`);
  // Globstars separated by literal segments cannot be collapsed; memoisation bounds them.
  const spaced = `${"**/d/".repeat(12)}x.ts`;
  const deepD = `${Array.from({ length: 40 }, () => "d").join("/")}/y.ts`;
  const spacedMs = elapsedMs(() => assert.equal(matchGlobPattern(spaced, deepD), false));
  assert.ok(spacedMs < 50, `spaced globstars took ${spacedMs.toFixed(2)} ms`);
  assert.equal(matchGlobPattern(`${"**/".repeat(10)}y.ts`, deep), true);
});

test("matches_equal_the_previous_matcher", () => {
  const fixed: Array<[string, string]> = [
    ["**/*.ts", "src/a.ts"],
    ["**/*.ts", "a.ts"],
    ["src/*.ts", "src/util/a.ts"],
    ["src/**/a.ts", "src/a.ts"],
    ["src/**/a.ts", "src/x/y/a.ts"],
    ["?.md", "a.md"],
    ["?.md", "ab.md"],
    ["*", ""],
    ["", ""],
    ["", "a"],
    ["**", ""],
    ["**", "a/b/c"],
    ["a/**", "a"],
    ["a/**/**/b", "a/b"],
    ["/src/*.ts/", "src/a.ts"],
    ["src\\*.ts", "src/a.ts"],
    ["*.*", "README"],
    ["*a*", "bab"],
    ["a*b*c", "abxbyc"],
    ["a*b*c", "abxbycd"],
    ["**/node_modules/**", "x/node_modules/y/z.js"],
    ["*.test.ts", ".test.ts"],
    ["***", "abc"],
    ["a**b", "ab"],
  ];
  for (const [pattern, path] of fixed) {
    assert.equal(matchGlobPattern(pattern, path), previousMatchGlob(pattern, path), `${pattern} vs ${path}`);
  }

  // Seeded random corpus over a small alphabet, so wildcards hit often.
  let seed = 0x2580;
  const rand = (n: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return seed % n;
  };
  const patternTokens = ["a", "b", "*", "?", "/", "**/", "/**"];
  const pathTokens = ["a", "b", "/"];
  let agreeTrue = 0;
  for (let i = 0; i < 20_000; i++) {
    let pattern = "";
    for (let j = rand(9); j >= 0; j--) pattern += patternTokens[rand(patternTokens.length)];
    let path = "";
    for (let j = rand(10); j >= 0; j--) path += pathTokens[rand(pathTokens.length)];
    const expected = previousMatchGlob(pattern, path);
    assert.equal(matchGlobPattern(pattern, path), expected, `${pattern} vs ${path}`);
    if (expected) agreeTrue++;
  }
  assert.ok(agreeTrue > 1_000, `corpus too sparse: ${agreeTrue} matches`);
});
