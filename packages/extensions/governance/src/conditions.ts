/**
 * Argument conditions of inline rules (plan 271 Task 2): compiled once per rule, then matched in
 * process against the call's arguments. No regular expression is built from config or arguments.
 *
 * A match has three answers. `unsure` means the value is there but the matcher cannot judge it, such as
 * a chained shell command. The caller decides what that means: an `allow` rule must not apply, and a
 * rule that restricts a call must.
 */
import type { GovernanceArgCondition, GovernanceConfig, GovernanceRule } from "./config.js";
import { canonicalJson } from "./policy/canonical.js";
import { parsePointer, pointerProblem, readPointer } from "./policy/input.js";

export type ConditionMatch = "yes" | "no" | "unsure";

const MATCHERS = ["equals", "in", "prefix", "glob", "shellCommandPrefix", "exists"] as const;

/** Longest value a `glob` is matched against, in characters; bounds pattern length times value length. */
const MAX_GLOB_VALUE_CHARS = 4096;

/**
 * Shell operators and substitutions, the same set as the approval package's `hasShellOperator` (a test
 * compares both). Restated because a rule here must not depend on another package being installed.
 */
const SHELL_OPERATOR = /[;&|`$()<>\n\r]/;

type Test = (value: unknown) => ConditionMatch;

function answer(matches: boolean): ConditionMatch {
  return matches ? "yes" : "no";
}

function shellTokens(text: string): readonly string[] {
  return text
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/** Token-wise prefix: `git status` covers `git status --short`, not `git statusx`. */
function shellPrefixTest(prefix: string): Test {
  const want = shellTokens(prefix);
  return (value) => {
    if (typeof value !== "string" || SHELL_OPERATOR.test(value)) return "unsure";
    const have = shellTokens(value);
    return answer(have.length >= want.length && want.every((token, index) => have[index] === token));
  };
}

/** A path the glob matcher refuses to judge: the tool may resolve it to somewhere the text does not show. */
function isOpaquePath(path: string): boolean {
  return path.includes("\0") || path.includes("\\") || path.split("/").includes("..");
}

/** One pattern segment; `*` matches any run of characters. Greedy leftmost pieces, so no backtracking. */
function segmentTest(pattern: string): (segment: string) => boolean {
  const pieces = pattern.split("*");
  if (pieces.length === 1) return (segment) => segment === pattern;
  const first = pieces[0] as string;
  const last = pieces[pieces.length - 1] as string;
  const middle = pieces.slice(1, -1);
  return (segment) => {
    // An empty segment is a leading or doubled "/", so `*/x` must not match the absolute path `/x`.
    if (segment.length === 0 || segment.length < first.length + last.length) return false;
    if (!segment.startsWith(first) || !segment.endsWith(last)) return false;
    let from = first.length;
    const end = segment.length - last.length;
    for (const piece of middle) {
      const at = segment.indexOf(piece, from);
      if (at < 0 || at + piece.length > end) return false;
      from = at + piece.length;
    }
    return true;
  };
}

/** `*` stays inside a `/` segment; a `**` segment spans segments (at least one when it ends the pattern). */
function globTest(glob: string): Test {
  const parts = glob.split("/");
  const endsOpen = parts[parts.length - 1] === "**";
  // `null` is "any number of segments". A final `**` is compiled as one segment of any text, then `null`.
  const pattern = parts.map((part) => (part === "**" ? null : segmentTest(part)));
  if (endsOpen) pattern.splice(-1, 1, () => true, null);
  return (value) => {
    if (typeof value !== "string" || value.length > MAX_GLOB_VALUE_CHARS || isOpaquePath(value)) return "unsure";
    const segments = value.split("/");
    let p = 0;
    let s = 0;
    // Only the last `**` is ever retried, so the cost is at most pattern length times value length.
    let open = -1;
    let mark = 0;
    while (s < segments.length) {
      const test = pattern[p];
      if (test === null) {
        open = p;
        p += 1;
        mark = s;
      } else if (test?.(segments[s] as string)) {
        p += 1;
        s += 1;
      } else if (open >= 0) {
        mark += 1;
        s = mark;
        p = open + 1;
      } else return "no";
    }
    while (pattern[p] === null) p += 1;
    return answer(p === pattern.length);
  };
}

/** Equality of JSON values, independent of object key order. */
function equalsTest(options: readonly unknown[]): Test {
  const wanted = new Set(options.map(canonicalJson));
  return (value) => {
    try {
      return answer(wanted.has(canonicalJson(value)));
    } catch {
      return "unsure"; // not plain JSON, or nested too deeply to walk
    }
  };
}

function valueTest(condition: GovernanceArgCondition): Test {
  if (condition.prefix !== undefined) {
    const { prefix } = condition;
    return (value) => (typeof value === "string" ? answer(value.startsWith(prefix)) : "unsure");
  }
  if (condition.glob !== undefined) return globTest(condition.glob);
  if (condition.shellCommandPrefix !== undefined) return shellPrefixTest(condition.shellCommandPrefix);
  if (condition.in !== undefined) return equalsTest(condition.in);
  return equalsTest([condition.equals]);
}

/** Why a condition is not usable, or `undefined`. The config schema cannot express these checks. */
function conditionProblem(condition: GovernanceArgCondition): string | undefined {
  const pointer = pointerProblem(condition.arg);
  if (pointer) return `"arg" ${pointer}`;
  if (MATCHERS.filter((matcher) => condition[matcher] !== undefined).length !== 1) return `needs exactly one of ${MATCHERS.join(", ")}`;
  const { shellCommandPrefix, glob } = condition;
  if (shellCommandPrefix !== undefined) {
    if (shellTokens(shellCommandPrefix).length === 0) return '"shellCommandPrefix" must name a command';
    if (SHELL_OPERATOR.test(shellCommandPrefix)) return '"shellCommandPrefix" must not contain a shell operator';
  }
  if (glob !== undefined) {
    if (isOpaquePath(glob)) return '"glob" must not contain "..", a backslash, or a NUL';
    if (glob.split("/").some((part) => part !== "**" && part.includes("**"))) return '"glob" allows "**" only as a whole path segment';
  }
  return undefined;
}

/** The first unusable rule condition as a config path and message, for `config_invalid` at load. */
export function invalidRuleCondition(config: GovernanceConfig): { readonly path: string; readonly problem: string } | undefined {
  for (const [index, rule] of (config.rules ?? []).entries()) {
    for (const [at, condition] of (rule.when ?? []).entries()) {
      const problem = conditionProblem(condition);
      if (problem) return { path: `/rules/${index}/when/${at}`, problem };
    }
    // Without a verified identity these never match, so a deny rule that uses them would never apply.
    const field = config.identity ? undefined : (["scopesAny", "groupsAny"] as const).find((name) => rule[name] !== undefined);
    if (field) return { path: `/rules/${index}/${field}`, problem: 'needs "identity": only a verified identity has scopes and groups' };
  }
  return undefined;
}

type Compiled = (args: unknown) => ConditionMatch;

function compile(condition: GovernanceArgCondition): Compiled {
  const problem = conditionProblem(condition);
  if (problem) throw new TypeError(`governance rule condition: ${problem}`);
  const tokens = parsePointer(condition.arg);
  if (condition.exists !== undefined) {
    const { exists } = condition;
    return (args) => answer((readPointer(args, tokens) !== undefined) === exists);
  }
  const test = valueTest(condition);
  return (args) => {
    const value = readPointer(args, tokens);
    return value === undefined ? "no" : test(value);
  };
}

/** Keyed by the rule, so the outcome and the scope requirement of one rule share one compile. */
const compiled = new WeakMap<GovernanceRule, readonly Compiled[]>();

/** Compiles a rule's conditions, once. Throws on a condition `invalidRuleCondition` reports. */
export function compileConditions(rule: GovernanceRule): readonly Compiled[] {
  let tests = compiled.get(rule);
  if (!tests) {
    tests = (rule.when ?? []).map(compile);
    compiled.set(rule, tests);
  }
  return tests;
}

/** All conditions together: `no` when one fails, else `unsure` when one is, else `yes`. */
export function matchConditions(rule: GovernanceRule, args: unknown): ConditionMatch {
  let match: ConditionMatch = "yes";
  if (rule.when === undefined) return match;
  for (const test of compileConditions(rule)) {
    const result = test(args);
    if (result === "no") return "no";
    if (result === "unsure") match = "unsure";
  }
  return match;
}
