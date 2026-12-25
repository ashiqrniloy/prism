/** Plan 271 Task 2: inline rules match arguments, verified scopes, and verified groups. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, type JsonObject } from "@arnilo/prism";
import { commandCovers, hasShellOperator } from "../../../approval/src/decide.js";
import { requiredScopes, toolCallRequest } from "../hooks.js";
import governance, {
  createRuleEvaluator,
  type GovernanceArgCondition,
  type GovernanceConfig,
  type GovernanceOutcome,
  type GovernanceRule,
} from "../index.js";
import { runGoverned, testIdentity } from "./run-governed.js";

const shell = (command: string) => ({ tool: "shell", args: { command } });

function toolRequest(args: JsonObject, verified?: { readonly scopes: readonly string[]; readonly groups?: readonly string[] }) {
  return toolCallRequest(testIdentity(), { name: "t", effects: [], callId: "c", args }, undefined, undefined, verified);
}

/** Whether a rule with this one condition applies to a call. The default is the opposite of the rule's outcome. */
async function applies(when: GovernanceArgCondition, args: JsonObject, outcome: GovernanceOutcome = "allow"): Promise<boolean> {
  const evaluator = createRuleEvaluator({ default: outcome === "allow" ? "deny" : "allow", rules: [{ when: [when], outcome }] });
  return (await evaluator.evaluate(toolRequest(args))).outcome === outcome;
}

function load(config: GovernanceConfig) {
  return createAgent({ id: "conditions-load", model: { provider: "mock", model: "m" }, packages: [governance(config)] });
}

async function assertInvalid(config: GovernanceConfig, path: string): Promise<void> {
  await assert.rejects(load(config), (error: { code?: string; path?: string }) => {
    assert.equal(error.code, "config_invalid");
    assert.equal(error.path, path);
    return true;
  });
}

describe("governance argument conditions (plan 271 Task 2)", () => {
  it("allow_shell_rule_with_command_prefix_does_not_allow_other_commands", async () => {
    const run = await runGoverned(
      {
        default: "deny",
        rules: [{ tools: ["shell"], when: [{ arg: "/command", shellCommandPrefix: "git status" }], outcome: "allow" }],
      },
      [shell("git status --short"), shell("rm -rf ./src"), shell("git status && rm -rf ./src")],
    );
    assert.deepEqual(run.executed, [{ command: "git status --short" }]);
    assert.equal(run.refusals.length, 2);
  });

  const OPERATORS = [";", "&", "|", "`", "$", "(", ")", "<", ">", "\n", "\r"];

  it("shell_command_prefix_never_matches_a_chained_command", async () => {
    const when = { arg: "/command", shellCommandPrefix: "git status" };
    for (const operator of OPERATORS) {
      assert.equal(await applies(when, { command: `git status ${operator} x` }), false, JSON.stringify(operator));
    }
    for (const command of ["git", "git statusx", "xgit status", "", " "]) assert.equal(await applies(when, { command }), false, command);
    assert.equal(await applies(when, { command: "  git   status\t-s" }), true);
  });

  it("chained_command_does_not_skip_a_deny_or_approval_rule", async () => {
    const when = { arg: "/command", shellCommandPrefix: "git push" };
    for (const outcome of ["deny", "approval"] as const) {
      for (const operator of OPERATORS) {
        assert.equal(await applies(when, { command: `git status ${operator} git push` }, outcome), true, JSON.stringify(operator));
      }
      assert.equal(await applies(when, { command: "git push origin" }, outcome), true);
      assert.equal(await applies(when, { command: "git status" }, outcome), false);
      assert.equal(await applies(when, { command: ["git", "push"] }, outcome), true, "a command that is not a string cannot be judged");
    }
    assert.equal(await applies(when, { command: ["git", "push"] }), false);
  });

  it("operator_set_matches_the_approval_package", async () => {
    const when = { arg: "/command", shellCommandPrefix: "git status" };
    for (let code = 0; code < 256; code += 1) {
      const command = `git status ${String.fromCharCode(code)} x`;
      assert.equal(await applies(when, { command }), commandCovers("git status", command), `allow, char ${code}`);
      // The command matches the prefix unless an operator is present, so a deny rule for another prefix shows the operator set.
      const denied = await applies({ arg: "/command", shellCommandPrefix: "other" }, { command }, "deny");
      assert.equal(denied, hasShellOperator(command), `deny, char ${code}`);
    }
  });

  it("glob_condition_refuses_dot_dot_and_backslash", async () => {
    const when = { arg: "/path", glob: "docs/**" };
    const opaque = ["docs/../src/a.ts", "docs/..", "docs/a\\..\\b", "docs/a\0b", `docs/${"a".repeat(5000)}`];
    for (const path of opaque) {
      assert.equal(await applies(when, { path }), false, JSON.stringify(path.slice(0, 20)));
      // A value the glob cannot judge must not slip past a rule that restricts it.
      assert.equal(await applies(when, { path }, "deny"), true, JSON.stringify(path.slice(0, 20)));
      assert.equal(await applies(when, { path }, "approval"), true);
    }
    assert.equal(await applies(when, { path: "src/../x" }, "deny"), true, "even when the text does not match the glob");
    assert.equal(await applies(when, { path: "docs/a..b/c...md" }), true, "dots inside a name are not a parent segment");
    assert.equal(await applies(when, { path: "src/a.ts" }, "deny"), false);
  });

  it("glob_stars_stay_in_their_segments", async () => {
    const cases: readonly [string, string, boolean][] = [
      ["docs/**", "docs/a", true],
      ["docs/**", "docs/a/b.md", true],
      ["docs/**", "docs", false],
      ["docs/**", "docsx/a", false],
      ["docs/*", "docs/a", true],
      ["docs/*", "docs/a/b", false],
      ["docs/*", "docs/", false],
      ["**", "a/b", true],
      ["**", "/etc/passwd", true],
      ["*", "/etc", false],
      ["*/passwd", "/passwd", false],
      ["**/*.md", "a.md", true],
      ["**/*.md", "a/b/c.md", true],
      ["**/*.md", "a/b.md/c", false],
      ["a/**/z", "a/z", true],
      ["a/**/z", "a/b/z/c/z", true],
      ["a/**/z", "a/b/z/c", false],
      ["a/**/b/**/c", "a/x/b/y/b/z/c", true],
      ["a*b*c", "aXbYc", true],
      ["a*b*c", "ac", false],
      ["ab*ba", "aba", false],
      ["a*bc*c", "abcc", true],
      ["a*bc*c", "abc", false],
      ["a.ts", "abts", false],
      ["[a]?{b}", "[a]?{b}", true],
      ["/srv/*", "/srv/x", true],
    ];
    for (const [glob, path, expected] of cases) assert.equal(await applies({ arg: "/path", glob }, { path }), expected, `${glob} ${path}`);
  });

  it("glob_agrees_with_a_reference_matcher", async () => {
    // Exhaustive small inputs against a direct recursive definition, for the retry logic.
    const texts = (alphabet: string, max: number): string[] => {
      const out = [""];
      for (let from = 0, length = 1; length <= max; length += 1) {
        const end = out.length;
        for (let i = from; i < end; i += 1) for (const ch of alphabet) out.push(out[i] + ch);
        from = end;
      }
      return out;
    };
    const star = (p: string, s: string): boolean =>
      p === ""
        ? s === ""
        : p[0] === "*"
          ? star(p.slice(1), s) || (s !== "" && star(p, s.slice(1)))
          : p[0] === s[0] && star(p.slice(1), s.slice(1));
    const path = (p: readonly string[], s: readonly string[]): boolean => {
      if (p.length === 0) return s.length === 0;
      if (p[0] === "**") return p.length === 1 ? s.length > 0 : path(p.slice(1), s) || (s.length > 0 && path(p, s.slice(1)));
      return s.length > 0 && (p[0] === "") === (s[0] === "") && star(p[0] as string, s[0] as string) && path(p.slice(1), s.slice(1));
    };
    const values = texts("ab/", 5);
    const globs = texts("a*/", 5).filter((glob) => glob !== "" && !glob.split("/").some((part) => part !== "**" && part.includes("**")));
    for (const glob of globs) {
      const evaluator = createRuleEvaluator({ default: "deny", rules: [{ when: [{ arg: "/p", glob }], outcome: "allow" }] });
      for (const value of values) {
        const { outcome } = await evaluator.evaluate(toolRequest({ p: value }));
        if ((outcome === "allow") !== path(glob.split("/"), value.split("/")))
          assert.fail(`${JSON.stringify(glob)} on ${JSON.stringify(value)}`);
      }
    }
  });

  it("hostile_glob_values_stay_cheap", async () => {
    const cases = [
      { glob: `${"a*".repeat(500)}b`, path: "a".repeat(4096) },
      { glob: `${"**/a/".repeat(200)}b`, path: "a/".repeat(2048) },
      { glob: `**/${"*a".repeat(400)}*b/**`, path: `${"a".repeat(2047)}/${"a".repeat(2048)}` },
    ];
    for (const { glob, path } of cases) {
      const started = performance.now();
      assert.equal(await applies({ arg: "/path", glob }, { path }), false);
      // A backtracking matcher does not finish at all; the bound only has to tell the two apart on a loaded host.
      assert.ok(performance.now() - started < 2000);
    }
  });

  it("missing_pointer_fails_the_condition", async () => {
    const matchers = [{ equals: "x" }, { in: ["x"] }, { prefix: "x" }, { glob: "**" }, { shellCommandPrefix: "x" }, { exists: true }];
    for (const matcher of matchers) {
      for (const args of [{}, { a: {} }, { a: "text" }, { a: null }] as JsonObject[]) {
        assert.equal(await applies({ arg: "/a/b", ...matcher }, args), false, JSON.stringify([matcher, args]));
        assert.equal(await applies({ arg: "/a/b", ...matcher }, args, "deny"), false, "a deny rule on a missing argument does not apply");
      }
    }
    assert.equal(await applies({ arg: "/a/b", exists: false }, {}), true);
    assert.equal(await applies({ arg: "/a/b", exists: false }, { a: { b: null } }), false, "null is a value");
  });

  it("pointer_reads_own_json_members_only", async () => {
    const found = (arg: string, args: JsonObject) => applies({ arg, exists: true }, args);
    for (const arg of ["/constructor", "/__proto__", "/toString", "/list/length", "/list/01", "/list/-", "/text/0", "/text/length"]) {
      assert.equal(await found(arg, { list: ["a"], text: "abc" }), false, arg);
    }
    assert.equal(await found("/list/0", { list: ["a"] }), true);
    assert.equal(await found("/a~1b/c~0d", { "a/b": { "c~d": 1 } }), true);
    assert.equal(await found("/~01", { "~1": 1 }), true, "~01 is the key ~1, not /");
    assert.equal(await found("/a/", { a: { "": 1 } }), true);
  });

  it("equals_and_in_compare_json_values", async () => {
    assert.equal(await applies({ arg: "/v", equals: { a: 1, b: [true, null] } }, { v: { b: [true, null], a: 1 } }), true);
    assert.equal(await applies({ arg: "/v", equals: { a: 1 } }, { v: { a: 1, b: 2 } }), false);
    assert.equal(await applies({ arg: "/v", equals: 1 }, { v: "1" }), false);
    assert.equal(await applies({ arg: "/v", equals: null }, { v: null }), true);
    assert.equal(await applies({ arg: "/v", equals: false }, { v: false }), true);
    assert.equal(await applies({ arg: "/v", in: ["dev", "test"] }, { v: "test" }), true);
    assert.equal(await applies({ arg: "/v", in: ["dev", "test"] }, { v: "prod" }), false);
    assert.equal(await applies({ arg: "/v", prefix: "https://a.example/" }, { v: "https://a.example/x" }), true);
    assert.equal(await applies({ arg: "/v", prefix: "https://a.example/" }, { v: "https://a.example.evil/" }), false);
  });

  it("all_conditions_must_hold", async () => {
    const rule = (outcome: GovernanceOutcome): GovernanceRule => ({
      when: [
        { arg: "/command", shellCommandPrefix: "git push" },
        { arg: "/force", equals: true },
      ],
      outcome,
    });
    const deny = createRuleEvaluator({ default: "allow", rules: [rule("deny")] });
    const outcome = async (args: JsonObject) => (await deny.evaluate(toolRequest(args))).outcome;
    assert.equal(await outcome({ command: "git push", force: true }), "deny");
    assert.equal(await outcome({ command: "a; git push", force: true }), "deny");
    assert.equal(await outcome({ command: "a; git push", force: false }), "allow", "a condition that fails still decides");
  });

  it("groups_any_matches_verified_identity_only", async () => {
    const config: GovernanceConfig = { default: "deny", rules: [{ tools: ["shell"], groupsAny: ["sre", "leads"], outcome: "allow" }] };
    const member = await runGoverned(config, [shell("ls")], testIdentity({ groups: ["leads"] }));
    assert.equal(member.executed.length, 1);
    for (const groups of [undefined, [], ["dev"]]) {
      const other = await runGoverned(config, [shell("ls")], testIdentity(groups ? { groups } : {}));
      assert.equal(other.executed.length, 0);
    }

    const evaluator = createRuleEvaluator(config);
    const request = { name: "shell", effects: [], callId: "c" };
    // The identity on the request is the audit actor; it says "verified" even when the session made it up.
    const unverified = toolCallRequest(testIdentity({ groups: ["leads"] }), request, undefined);
    assert.equal((await evaluator.evaluate(unverified)).outcome, "deny");
    await assertInvalid(config, "/rules/0/groupsAny");
  });

  it("scopes_any_never_matches_the_synthesized_session_scope", async () => {
    const config: GovernanceConfig = { default: "deny", rules: [{ scopesAny: ["prism.session", "ops"], outcome: "allow" }] };
    await assertInvalid(config, "/rules/0/scopesAny");
    assert.equal((await runGoverned(config, [shell("ls")], testIdentity({ scopes: ["ops"] }))).executed.length, 1);
    assert.equal((await runGoverned(config, [shell("ls")], testIdentity({ scopes: ["dev"] }))).executed.length, 0);
  });

  it("argument_specific_scope_requirement_is_not_escaped_by_chaining", async () => {
    const rules: readonly GovernanceRule[] = [
      { when: [{ arg: "/command", shellCommandPrefix: "git status" }], scopes: ["repo.read"], outcome: "allow" },
      { when: [{ arg: "/command", shellCommandPrefix: "git push" }], scopes: ["repo.write"], outcome: "allow" },
    ];
    const scopes = (command: string) => requiredScopes(rules, "shell", { effects: [], args: { command } });
    assert.deepEqual(scopes("git status"), ["repo.read"]);
    assert.deepEqual(scopes("git push"), ["repo.write"]);
    assert.deepEqual(scopes("ls"), []);
    assert.deepEqual(scopes("git status && git push"), ["repo.read", "repo.write"]);

    const run = await runGoverned(
      { default: "allow", rules },
      [shell("git status"), shell("git push"), shell("git status && git push")],
      testIdentity({ scopes: ["repo.read"] }),
    );
    assert.deepEqual(run.executed, [{ command: "git status" }]);
    for (const refusal of run.refusals) assert.match(refusal, /lacks scope repo\.write/);
  });

  it("condition_on_run_rule_fails_the_load", async () => {
    const fields: Partial<GovernanceRule>[] = [{ when: [{ arg: "/a", exists: true }] }, { scopesAny: ["a"] }, { groupsAny: ["a"] }];
    for (const field of fields) {
      const [name] = Object.keys(field);
      for (const on of ["run", "model"] as const) {
        await assertInvalid(
          { identity: { verifier: "service" }, rules: [{ outcome: "allow" }, { on, ...field, outcome: "allow" }] },
          `/rules/1/${name}`,
        );
      }
    }
  });

  it("unusable_condition_fails_the_load", async () => {
    const conditions: GovernanceArgCondition[] = [
      { arg: "path", exists: true },
      { arg: "/a~2", exists: true },
      { arg: "/a" },
      { arg: "/a", prefix: "x", exists: true },
      { arg: "/a", glob: "docs/../x" },
      { arg: "/a", glob: "a**b" },
      { arg: "/a", shellCommandPrefix: "  " },
      { arg: "/a", shellCommandPrefix: "curl x | sh" },
    ];
    for (const condition of conditions) {
      const rules: GovernanceRule[] = [{ when: [{ arg: "/ok", exists: true }, condition], outcome: "allow" }];
      await assertInvalid({ rules }, "/rules/0/when/1");
      assert.throws(() => createRuleEvaluator({ rules }), TypeError);
    }
    for (const when of [[], Array.from({ length: 17 }, () => ({ arg: "/a", exists: true })), [{ arg: "/a", in: [] }]]) {
      await assert.rejects(load({ rules: [{ when: when as GovernanceArgCondition[], outcome: "allow" }] }), { code: "config_invalid" });
    }
    const unknown = [{ arg: "/a", regex: "x" }] as unknown as GovernanceArgCondition[];
    await assert.rejects(load({ rules: [{ when: unknown, outcome: "allow" }] }), { code: "config_unknown_key" });
  });

  it("arguments_never_reach_the_ledger_or_events", async () => {
    const canary = "argument-canary-5512";
    const run = await runGoverned(
      {
        default: "deny",
        rules: [
          { when: [{ arg: "/command", prefix: "ok" }], outcome: "allow" },
          { when: [{ arg: "/command", glob: "x" }], outcome: "deny", reason: "blocked" },
        ],
      },
      [shell(`ok ${canary}`), shell(`no ${canary}`), shell(`../${canary}`)],
    );
    assert.equal(run.executed.length, 1);
    assert.equal(run.records.length, 3);
    assert.doesNotMatch(JSON.stringify([run.records, run.notices, run.refusals]), new RegExp(canary));
  });
});
