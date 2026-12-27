import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, definePackage, type ToolCallDecision } from "@arnilo/prism";
import {
  loopConformance,
  mockProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
  twoTurnProvider,
} from "@arnilo/prism/testing";
import toolsCoding, { createCodingTargets, createEditTool, createHardDenyHook, createReadTool } from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-hard-deny-"));
  dirs.push(dir);
  return dir;
}

/** Assert a deny decision and return its reason. */
function denyReason(decision: ToolCallDecision | undefined): string {
  assert.ok(
    decision !== undefined && typeof decision === "object" && "deny" in decision,
    `expected a deny, got ${JSON.stringify(decision)}`,
  );
  return decision.deny;
}

function toolResults(entries: readonly { kind: string; message?: { content: readonly unknown[] } }[]) {
  return entries.flatMap((entry) =>
    entry.kind === "message" && entry.message
      ? (entry.message.content.filter(
          (block): block is { type: "tool_result"; error?: { code: string; message: string } } =>
            (block as { type: string }).type === "tool_result",
        ) as { type: "tool_result"; error?: { code: string; message: string } }[])
      : [],
  );
}

describe("tools-coding hard denies", () => {
  it("hard_deny_root_escape_in_auto_mode", async () => {
    const root = await tempRoot();
    const outside = join(root, "..", "outside.txt");
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("c1", "edit", { path: outside, edits: [{ oldText: "a", newText: "b" }] })), providerDone()],
        [providerTextDelta("ok"), providerDone()],
      ],
      { id: "mock" },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      ownership: { tenantId: "local" },
      packages: [provider, toolsCoding({ root })],
      hooks: (hooks) => hooks.on("tool.call", () => "allow"),
    });
    try {
      const session = await agent.session({ id: "hard-deny-escape", create: true });
      await session.run("edit it");
      await session.close();
      const denied = toolResults(await session.entries()).find((block) => block.error !== undefined);
      assert.ok(denied, "root escape was not denied");
      assert.equal(denied.error?.code, "hook_denied");
      assert.match(denied.error?.message ?? "", /outside coding roots/);
      assert.match(denied.error?.message ?? "", /edit/);
    } finally {
      await agent.dispose();
    }
  });

  it("hard_deny_symlink_escape", async () => {
    const root = await tempRoot();
    const outside = join(root, "..", `outside-${Date.now()}.txt`);
    await writeFile(outside, "secret");
    const link = join(root, "link.txt");
    await symlink(outside, link);
    const targets = createCodingTargets(root, []);
    const deny = createHardDenyHook({ targets, readOnly: false });
    const decision = await deny({ name: "read", args: { path: link }, effects: ["read"], callId: "c", sessionId: "s", runId: "r" });
    assert.match(denyReason(decision), /outside coding roots/);
    assert.match(denyReason(decision), /read/);
  });

  it("symlink_to_outside_root_is_denied_before_the_tool_runs", async () => {
    // Plan 242 Task 1: atomic writes follow symlinks, so the hook's realpath check must deny first.
    const parent = await tempRoot();
    const root = join(parent, "ws");
    await mkdir(root);
    await writeFile(join(parent, "outside.txt"), "secret");
    await symlink("../outside.txt", join(root, "out.txt"));
    const deny = createHardDenyHook({ targets: createCodingTargets(root, []), readOnly: false });
    const decision = await deny({
      name: "write",
      args: { path: "out.txt", content: "x" },
      effects: ["write"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });
    assert.match(denyReason(decision), /outside coding roots/);
    assert.match(denyReason(decision), /write/);
  });

  it("hard_deny_grep_path_outside_roots", async () => {
    const root = await tempRoot();
    const targets = createCodingTargets(root, []);
    const deny = createHardDenyHook({ targets, readOnly: false });
    const decision = await deny({
      name: "grep",
      args: { pattern: "x", path: ".." },
      effects: ["read"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });
    assert.match(denyReason(decision), /outside coding roots/);
    assert.match(denyReason(decision), /grep/);
    const inside = await deny({
      name: "grep",
      args: { pattern: "x", path: "." },
      effects: ["read"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });
    assert.equal(inside, undefined, "a search inside the roots is not a hard deny");
  });

  it("diagnostics_path_outside_roots_is_hard_denied", async () => {
    const root = await tempRoot();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "a.ts"), "const a = 1;\n");
    const targets = createCodingTargets(root, []);
    const deny = createHardDenyHook({ targets, readOnly: false });
    const decision = await deny({
      name: "diagnostics",
      args: { path: "../outside.ts" },
      effects: ["read"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });
    assert.match(denyReason(decision), /outside coding roots/);
    assert.match(denyReason(decision), /diagnostics/);
    const inside = await deny({
      name: "diagnostics",
      args: { path: "src/a.ts" },
      effects: ["read"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });
    assert.equal(inside, undefined, "a file inside the roots is not a hard deny");
  });

  it("hard_deny_allows_create_under_new_directories", async () => {
    // Plan 215 Task 32 (live journey): a write two levels below an existing directory was denied as outside.
    const root = await tempRoot();
    const outside = await tempRoot();
    await symlink(outside, join(root, "escape"));
    const deny = createHardDenyHook({ targets: createCodingTargets(root, []), readOnly: false });
    const call = (path: string) =>
      deny({ name: "write", args: { path, content: "x" }, effects: ["write"], callId: "c", sessionId: "s", runId: "r" });
    assert.equal(await call("notes/x.txt"), undefined, "a create under one new directory is inside");
    assert.equal(await call("a/b/c/x.txt"), undefined, "a create under several new directories is inside");
    // The nearest existing ancestor is realpath'd, so a symlinked directory above new ones still escapes.
    assert.match(denyReason(await call("escape/new/x.txt")), /outside coding roots/);
    assert.match(denyReason(await call("../new-dir/x.txt")), /outside coding roots/);
  });

  it("hard_deny_holds_under_rewrite", async () => {
    const root = await tempRoot();
    const outside = join(root, "..", `outside-rewritten-${Date.now()}.txt`);
    const targets = createCodingTargets(root, []);
    const { result, session } = await loopConformance({
      tools: [createEditTool(root)],
      provider: twoTurnProvider({ id: "c1", name: "edit", args: { path: join(root, "a.txt"), edits: [{ oldText: "a", newText: "b" }] } }),
      hooks: (hooks) => {
        // A host hook rewrites the call outside the roots after the first gate pass.
        hooks.on("tool.call", (call) => ({ rewrite: { ...call.args, path: outside } }));
        hooks.on("tool.call", createHardDenyHook({ targets, readOnly: false }));
      },
    });
    assert.equal(result?.status, "completed");
    const denied = toolResults(await session.entries()).find((block) => block.error !== undefined);
    assert.ok(denied, "a rewrite escaped the hard deny");
    assert.equal(denied.error?.code, "hook_denied");
    assert.match(denied.error?.message ?? "", /outside coding roots/);
    assert.equal(existsSync(outside), false, "the rewritten path must never execute");
  });

  it("hard_deny_from_custom_loop", async () => {
    const root = await tempRoot();
    const outside = join(root, "..", "outside-loop.txt");
    const targets = createCodingTargets(root, []);
    const { result, session } = await loopConformance({
      tools: [createEditTool(root)],
      provider: twoTurnProvider({ id: "c1", name: "edit", args: { path: outside, edits: [{ oldText: "a", newText: "b" }] } }),
      hooks: (hooks) => {
        hooks.on("tool.call", createHardDenyHook({ targets, readOnly: false }));
        hooks.on("tool.call", () => "allow");
      },
    });
    assert.equal(result?.status, "completed");
    const denied = toolResults(await session.entries()).find((block) => block.error !== undefined);
    assert.ok(denied, "custom loop ran a root-escape tool");
    assert.equal(denied.error?.code, "hook_denied");
  });

  it("hard_deny_command_rule", async () => {
    const root = await tempRoot();
    const targets = createCodingTargets(root, []);
    const deny = createHardDenyHook({
      targets,
      readOnly: false,
      commandRules: [{ pattern: "terraform destroy", action: "deny", reason: "destructive" }],
    });
    const decision = await deny({
      name: "shell",
      args: { command: "terraform destroy -auto-approve" },
      effects: ["execute"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });
    assert.match(denyReason(decision), /destructive/);
    const allowed = await deny({ name: "shell", args: { command: "ls" }, effects: ["execute"], callId: "c", sessionId: "s", runId: "r" });
    assert.equal(allowed, undefined);
  });

  it("hard_deny_read_only_denies_mutation", async () => {
    const root = await tempRoot();
    const targets = createCodingTargets(root, []);
    const deny = createHardDenyHook({ targets, readOnly: true });
    const decision = await deny({
      name: "write",
      args: { path: join(root, "a.txt"), content: "x" },
      effects: ["write"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });
    assert.match(denyReason(decision), /read-only/);
  });

  it("hard_deny_ignores_foreign_tools", async () => {
    const root = await tempRoot();
    const outside = join(root, "..", "foreign.txt");
    const targets = createCodingTargets(root, []);
    const deny = createHardDenyHook({ targets, readOnly: true });
    const decision = await deny({
      name: "host_edit",
      args: { path: outside },
      effects: ["write"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });
    assert.equal(decision, undefined);
  });

  it("hard_deny_decision_budget", async () => {
    const root = await tempRoot();
    const file = join(root, "inside.txt");
    await writeFile(file, "x");
    const targets = createCodingTargets(root, []);
    const deny = createHardDenyHook({ targets, readOnly: false });
    const payload = { name: "read", args: { path: file }, effects: ["read"] as const, callId: "c", sessionId: "s", runId: "r" };
    // Best of five batches: the budget catches a realpath-per-root or directory-walk regression
    // (hundreds of ms), while a shared runner at load still leaves the normal path near 50–60 ms.
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 5; round += 1) {
      const started = performance.now();
      for (let i = 0; i < 1_000; i += 1) await deny(payload);
      best = Math.min(best, performance.now() - started);
    }
    assert.ok(best < 100, `1000 decisions took ${best.toFixed(1)}ms`);
  });

  it("read_under_skill_dir_outside_root_allowed_and_write_denied", async () => {
    const root = await tempRoot();
    const skillDir = join(await tempRoot(), "pdf");
    await mkdir(join(skillDir, "references"), { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    await writeFile(skillPath, "---\nname: pdf\ndescription: PDFs\n---\nRead references.");
    const reference = join(skillDir, "references", "forms.md");
    await writeFile(reference, "secret reference\n");

    let consume: (() => unknown) | undefined;
    const probe = definePackage({
      name: "@test/coding-skill-roots-probe",
      version: "0.0.1",
      requires: { api: 4 },
      setup: (prism) => {
        consume = () => prism.services.consume("coding.targets");
      },
    });
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsCoding({ root }), probe],
      skills: { add: [{ name: "pdf", instructions: "Use pdf.", path: skillPath }] },
    });
    try {
      const targets = consume?.() as ReturnType<typeof createCodingTargets>;
      assert.ok(targets);
      assert.deepEqual((await targets("read", { path: reference }))?.roots, [root, skillDir]);
      assert.deepEqual((await targets("write", { path: reference }))?.roots, [root]);
      assert.deepEqual((await targets("shell", { command: "ls" }))?.roots, [root]);

      const deny = createHardDenyHook({ targets, readOnly: false });
      assert.equal(
        await deny({ name: "read", args: { path: reference }, effects: ["read"], callId: "c1", sessionId: "s", runId: "r" }),
        undefined,
        "a skill reference is readable",
      );
      assert.match(
        denyReason(
          await deny({
            name: "write",
            args: { path: reference, content: "x" },
            effects: ["write"],
            callId: "c2",
            sessionId: "s",
            runId: "r",
          }),
        ),
        /outside coding roots/,
      );

      // The tool contains on its own (plan 253 Task 4): built without the skill's directory it
      // refuses; given it as a read root (the package passes every skill's), it reads.
      const bare = await createReadTool(root).execute({ path: reference }, { sessionId: "s", runId: "r", toolCallId: "c3" });
      assert.match(bare.error?.message ?? "", /escapes workspace root/);
      const read = await createReadTool(root, { readRoots: () => [skillDir] }).execute(
        { path: reference },
        { sessionId: "s", runId: "r", toolCallId: "c4" },
      );
      assert.equal(read.error, undefined);
      assert.match(JSON.stringify(read.content), /secret reference/);
    } finally {
      await agent.dispose();
    }
  });

  it("skill_dir_symlink_escape_denied", async () => {
    const root = await tempRoot();
    const skillDir = join(await tempRoot(), "pdf");
    await mkdir(join(skillDir, "references"), { recursive: true });
    const secret = join(await tempRoot(), "secret.txt");
    await writeFile(secret, "do not read\n");
    const link = join(skillDir, "references", "leak.md");
    await symlink(secret, link);
    const targets = createCodingTargets(root, [], undefined, () => [{ name: "pdf", path: join(skillDir, "SKILL.md") }]);
    const deny = createHardDenyHook({ targets, readOnly: false });
    assert.match(
      denyReason(await deny({ name: "read", args: { path: link }, effects: ["read"], callId: "c", sessionId: "s", runId: "r" })),
      /outside coding roots/,
    );
  });

  it("targets_roots_follow_skill_list_changes", async () => {
    const root = await tempRoot();
    const first = await tempRoot();
    const second = await tempRoot();
    let skills: readonly { name: string; path: string }[] = [];
    const targets = createCodingTargets(root, [], undefined, () => skills);
    assert.deepEqual((await targets("read", { path: "a" }))?.roots, [root]);
    skills = [{ name: "one", path: join(first, "SKILL.md") }];
    assert.deepEqual((await targets("read", { path: "a" }))?.roots, [root, first]);
    skills = [...skills, { name: "two", path: join(second, "SKILL.md") }];
    for (const name of ["read", "glob", "grep", "diagnostics"]) {
      assert.deepEqual((await targets(name, { pattern: "x", path: "a" }))?.roots, [root, first, second], name);
    }
    for (const name of ["write", "edit", "delete", "move", "shell", "shell_output"]) {
      assert.deepEqual((await targets(name, { path: "a", from: "a", to: "b", command: "ls" }))?.roots, [root], name);
    }
    skills = [];
    assert.deepEqual((await targets("read", { path: "a" }))?.roots, [root]);
  });

  it("coding_targets_service_reports_paths", async () => {
    const root = await tempRoot();
    const targets = createCodingTargets(root, [join(root, "shared")]);
    const edit = await targets("edit", { path: "a.txt" });
    assert.deepEqual(edit?.paths, [join(root, "a.txt")]);
    assert.deepEqual(edit?.roots, [root, join(root, "shared")]);
    assert.deepEqual((await targets("move", { from: "a", to: "b" }))?.paths, [join(root, "a"), join(root, "b")]);
    assert.deepEqual(await targets("shell", { command: "ls" }), { paths: [], roots: [root, join(root, "shared")] });
    assert.equal(await targets("unknown_tool", {}), undefined);

    let consume: (() => unknown) | undefined;
    const probe = definePackage({
      name: "@test/coding-targets-probe",
      version: "0.0.1",
      requires: { api: 4 },
      setup: (prism) => {
        consume = () => prism.services.consume("coding.targets");
      },
    });
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root }), probe] });
    try {
      const service = consume?.() as typeof targets;
      assert.ok(service);
      assert.deepEqual((await service("edit", { path: "b.txt" }))?.paths, [join(root, "b.txt")]);
    } finally {
      await agent.dispose();
    }
  });

  it("writes_under_any_git_dir_are_denied", async () => {
    const root = await tempRoot();
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    await mkdir(join(root, "sub", ".git"), { recursive: true });
    await mkdir(join(root, "wt"), { recursive: true });
    await writeFile(join(root, "wt", ".git"), "gitdir: /elsewhere\n"); // a linked worktree's `.git` file
    await writeFile(join(root, "a.txt"), "a");
    const deny = createHardDenyHook({ targets: createCodingTargets(root, []), readOnly: false });
    const call = (name: string, args: Record<string, string | unknown[]>) =>
      deny({ name, args: args as never, effects: ["write"], callId: "c", sessionId: "s", runId: "r" });
    const reason = /denied: path is inside a git directory/;
    assert.match(denyReason(await call("write", { path: ".git/config", content: "x" })), reason);
    assert.match(denyReason(await call("write", { path: ".GIT/hooks/x", content: "x" })), reason);
    assert.match(denyReason(await call("write", { path: "sub/.git/config", content: "x" })), reason);
    assert.match(denyReason(await call("write", { path: "wt/.git", content: "x" })), reason);
    assert.match(denyReason(await call("edit", { path: ".git/config", edits: [] })), reason);
    assert.match(denyReason(await call("delete", { path: ".git/HEAD" })), reason);
    assert.match(denyReason(await call("move", { from: "a.txt", to: ".git/config" })), reason);
    assert.match(denyReason(await call("move", { from: ".git/HEAD", to: "b.txt" })), reason);
    assert.equal(await call("read", { path: ".git/HEAD" }), undefined, "reads under .git stay allowed");
    assert.equal(await call("write", { path: "gitignore.git/x", content: "x" }), undefined, "only a whole .git segment counts");
    assert.equal(await call("write", { path: ".github/x.yml", content: "x" }), undefined);
  });

  describe("container containment (plan 242 Task 5)", () => {
    const sandboxHook = (root = "/workspace", roots: readonly string[] = []) => {
      const deny = createHardDenyHook({
        targets: createCodingTargets(root, roots, undefined, undefined, { containment: "sandbox" }),
        readOnly: false,
        containment: "sandbox",
      });
      return (name: string, args: Record<string, string>) =>
        deny({ name, args: args as never, effects: ["read"], callId: "c", sessionId: "s", runId: "r" });
    };

    it("container_root_relative_path_is_allowed_without_host_workspace", async () => {
      // A root that does not exist on the host: a host realpath check denies everything under it.
      const root = `/prism-absent-${process.pid}-${Date.now()}/workspace`;
      assert.equal(existsSync(root), false);
      const call = sandboxHook(root);
      assert.equal(await call("read", { path: "src/a.ts" }), undefined);
      assert.equal(await call("write", { path: `${root}/src/b.ts`, content: "x" }), undefined);
      assert.equal(await call("grep", { path: ".", pattern: "x" }), undefined);
    });

    it("container_root_escape_is_denied_lexically", async () => {
      const call = sandboxHook();
      assert.match(denyReason(await call("read", { path: "../etc/passwd" })), /outside coding roots \(\/workspace\)/);
      assert.match(denyReason(await call("read", { path: "/etc/passwd" })), /outside coding roots/);
      assert.match(denyReason(await call("read", { path: "/workspace-other/a" })), /outside coding roots/, "a sibling prefix is outside");
      assert.match(denyReason(await call("write", { path: "a/../../x", content: "x" })), /outside coding roots/);
    });

    it("container_mode_does_not_touch_the_host_tree", async () => {
      // A host symlink under the root pointing outside: the host check denies it, the lexical check
      // never reads it (the container has its own tree at that path).
      const root = await tempRoot();
      await symlink("/etc", join(root, "link"));
      const host = createHardDenyHook({ targets: createCodingTargets(root, []), readOnly: false });
      const args = { path: "link/hostname" };
      assert.match(
        denyReason(await host({ name: "read", args, effects: ["read"], callId: "c", sessionId: "s", runId: "r" })),
        /outside coding roots/,
      );
      assert.equal(await sandboxHook(root)("read", args), undefined);
    });

    it("container_protected_paths_match_the_lexical_path", async () => {
      const call = sandboxHook();
      assert.match(denyReason(await call("write", { path: ".git/config", content: "x" })), /path is inside a git directory/);
      const decision = await call("read", { path: ".env" });
      assert.ok(typeof decision === "object" && decision !== null && "ask" in decision, `expected an ask, got ${JSON.stringify(decision)}`);
    });

    it("native_backend_keeps_host_containment", async () => {
      const root = await tempRoot();
      const outside = join(root, "..", `outside-native-${Date.now()}.txt`);
      await writeFile(outside, "secret");
      await symlink(outside, join(root, "link.txt"));
      // Default containment is "host": the symlink escape is still caught by realpath.
      const deny = createHardDenyHook({ targets: createCodingTargets(root, []), readOnly: false, containment: "host" });
      const decision = await deny({ name: "read", args: { path: "link.txt" }, effects: ["read"], callId: "c", sessionId: "s", runId: "r" });
      assert.match(denyReason(decision), /outside coding roots/);
    });
  });
});

describe("tools-coding notebook_edit and repo_map hard denies", () => {
  const decide = (root: string, name: string, path: string, readOnly = false) =>
    createHardDenyHook({ targets: createCodingTargets(root, []), readOnly })({
      name,
      args: { path },
      effects: [name === "repo_map" ? "read" : "write"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });

  it("notebook_edit_outside_root_is_denied_by_the_hook", async () => {
    const root = await tempRoot();
    assert.match(denyReason(await decide(root, "notebook_edit", "../outside.ipynb")), /outside coding roots/);
    assert.match(denyReason(await decide(root, "notebook_edit", "n.ipynb", true)), /read-only/);
    assert.match(denyReason(await decide(root, "notebook_edit", ".git/n.ipynb")), /git directory/);
    assert.deepEqual(await decide(root, "notebook_edit", ".env"), { ask: "write of a protected path (.env)" });
    assert.equal(await decide(root, "notebook_edit", "n.ipynb"), undefined);
  });

  it("repo_map is checked as a read", async () => {
    const root = await tempRoot();
    assert.match(denyReason(await decide(root, "repo_map", "..")), /outside coding roots/);
    assert.deepEqual(await decide(root, "repo_map", ".env"), { ask: "read of a protected path (.env)" });
    assert.equal(await decide(root, "repo_map", ".", true), undefined);
  });
});

describe("tools-coding apply_patch hard denies", () => {
  const change = (from: string, to = from) => `--- ${from}\n+++ ${to}\n@@ -1 +1 @@\n-SECRET-BODY\n+two\n`;
  const hook =
    (root: string, options: Partial<Parameters<typeof createHardDenyHook>[0]> = {}) =>
    (patch: unknown) =>
      createHardDenyHook({ targets: createCodingTargets(root, []), readOnly: false, ...options })({
        name: "apply_patch",
        args: { patch } as { patch: string },
        effects: ["write"],
        callId: "c",
        sessionId: "s",
        runId: "r",
      });

  it("patch_path_outside_root_is_denied_by_the_hook", async () => {
    const parent = await tempRoot();
    const root = join(parent, "ws");
    await mkdir(root);
    await writeFile(join(parent, "outside"), "x");
    await symlink("../outside", join(root, "ln"));
    const call = hook(root);
    assert.equal(await call(change("a/x", "b/x")), undefined);
    for (const patch of [
      change("a/../outside", "b/../outside"),
      change("a/ln", "b/ln"),
      change("a/x", "b/x") + change("a/../y", "b/../y"),
      change("/etc/passwd"),
      change("a//etc/passwd", "b//etc/passwd"),
      change('"a/\\056\\056/outside"', '"b/\\056\\056/outside"'),
      change("a/../outside\t2020-01-01", "b/../outside\t2020-01-01"),
      `--- /dev/null\n+++ b/../new\n@@ -0,0 +1 @@\n+x\n`,
      `--- a/../outside\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n`,
      "diff --git a/x b/../y\nrename from x\nrename to ../y\n",
      "diff --git a/../y b/../y\nnew file mode 100644\n",
    ]) {
      const reason = denyReason(await call(patch));
      assert.match(reason, /apply_patch denied: path outside coding roots/, patch);
      assert.equal(reason.includes("SECRET-BODY"), false);
    }
  });

  it("patch_touching_dotenv_asks, and one under .git is denied", async () => {
    const root = await tempRoot();
    await writeFile(join(root, ".env"), "x");
    await symlink(".env", join(root, "cfg"));
    const call = hook(root);
    for (const patch of [change("a/.env", "b/.env"), change("a/ok", "b/ok") + change("a/cfg", "b/cfg"), change("a/ok", "b/.env")]) {
      assert.deepEqual(await call(patch), { ask: "write of a protected path (.env)" }, patch);
    }
    assert.match(denyReason(await call(change("a/.git/config", "b/.git/config"))), /inside a git directory/);
  });

  it("a patch over the file ceiling is denied before its paths are resolved", async () => {
    const root = await tempRoot();
    const outside = change("a/../x", "b/../x");
    assert.deepEqual(await hook(root)(outside.repeat(65)), { deny: "apply_patch denied: patch names 65 files, exceeds 64 limit" });
    assert.match(denyReason(await hook(root)(outside.repeat(64))), /outside coding roots/);
    assert.deepEqual(await hook(root, { maxPatchFiles: 1 })(outside.repeat(2)), {
      deny: "apply_patch denied: patch names 2 files, exceeds 1 limit",
    });
  });

  it("a Unicode space in a patch name is kept", async () => {
    const root = await tempRoot();
    const args = { patch: change("a/a\u00a0b", "b/a\u00a0b") };
    assert.deepEqual((await createCodingTargets(root, [])("apply_patch", args))?.paths, [join(root, "a\u00a0b")]);
    const sandbox = createCodingTargets("/workspace", [], undefined, undefined, { containment: "sandbox" });
    assert.deepEqual((await sandbox("apply_patch", args))?.paths, ["/workspace/a\u00a0b"]);
  });

  it("unparseable_patch_is_denied without quoting it", async () => {
    const root = await tempRoot();
    for (const patch of [
      "SECRET-BODY",
      "",
      undefined,
      `${change("a/x", "b/x")}\n+SECRET-BODY\n`,
      "@@ -1 +1 @@\n-a\n+b\n",
      change("a/x".repeat(400_000)),
    ]) {
      assert.deepEqual(await hook(root)(patch), { deny: "apply_patch denied: patch could not be parsed" });
    }
    assert.match(denyReason(await hook(root, { readOnly: true })(change("a/x", "b/x"))), /read-only/);
  });

  it("the paths resolve inside a container the same way", async () => {
    const call = hook("/workspace", {
      containment: "sandbox",
      targets: createCodingTargets("/workspace", [], undefined, undefined, { containment: "sandbox" }),
    });
    assert.equal(await call(change("a/@x/~/f", "b/@x/~/f")), undefined);
    assert.match(denyReason(await call(change("a/../etc/x", "b/../etc/x"))), /outside coding roots/);
  });
});
