/**
 * Plan 241 Task 3 (tools-coding TC-S1): the root check resolves `~`, `@`, `file://` and the read
 * variant fallbacks with the tools' own resolver, so a prefixed path cannot pass the check as
 * `<root>/~/...` and then reach `$HOME/...` in the tool.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createAgent, type JsonObject, type ToolCallDecision } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsCoding, { createCodingTargets, createHardDenyHook } from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-root-prefix-"));
  dirs.push(dir);
  return dir;
}

function hookFor(root: string, hostReads = true) {
  return createHardDenyHook({ targets: createCodingTargets(root, [], undefined, undefined, { hostReads }), readOnly: false });
}

function decide(hook: ReturnType<typeof hookFor>, name: string, args: JsonObject) {
  return hook({ name, args, toolCallId: "c1", effects: [] } as never);
}

function isDeny(decision: ToolCallDecision | undefined): decision is { deny: string } {
  return decision !== undefined && typeof decision === "object" && "deny" in decision;
}

describe("tools-coding root check resolves like the tools", () => {
  it("prefixed_paths_outside_the_root_are_denied", async () => {
    const root = await tempDir();
    const outside = await tempDir();
    await symlink(outside, join(root, "dirlink"));
    const hook = hookFor(root);
    const denied: [string, JsonObject][] = [
      ["read", { path: "~/.ssh/id_rsa" }],
      ["read", { path: "file:///etc/passwd" }],
      ["read", { path: "@/etc/passwd" }],
      ["write", { path: "~/.bashrc", content: "x" }],
      ["write", { path: "file:///tmp/x", content: "x" }],
      ["edit", { path: "@~/.zshrc", edits: [] }],
      ["read", { path: "../x" }],
      ["write", { path: "dirlink/x.txt", content: "x" }],
    ];
    for (const [name, args] of denied) {
      const decision = await decide(hook, name, args);
      assert.ok(isDeny(decision), `${name} ${JSON.stringify(args)} was not denied`);
      assert.match(decision.deny, /path outside coding roots/);
    }

    // A dangling link is denied (plan 253 Task 4): a write through it would land at the link's
    // target, which the kernel resolver cannot check, so it refuses `dangling_link`.
    await symlink(join(outside, "missing.txt"), join(root, "dangling"));
    const dangling = await decide(hook, "write", { path: "dangling", content: "x" });
    assert.ok(isDeny(dangling), "a write through a dangling link was not denied");

    // `~` alone inside a root that is `$HOME` stays allowed.
    assert.equal(await decide(hookFor(homedir()), "read", { path: "~" }), undefined);
  });

  it("in_root_prefixes_still_resolve", async () => {
    const root = await tempDir();
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "a.ts"), "export {};\n");
    const hook = hookFor(root);
    for (const path of ["@src/a.ts", "./src/a.ts", pathToFileURL(join(root, "src", "a.ts")).href]) {
      assert.equal(await decide(hook, "read", { path }), undefined, `${path} was not allowed`);
      assert.equal(await decide(hook, "write", { path, content: "x" }), undefined, `${path} write was not allowed`);
    }
  });

  it("diagnostics_prefix_path_is_denied", async () => {
    const root = await tempDir();
    const decision = await decide(hookFor(root), "diagnostics", { path: "~/x" });
    assert.ok(isDeny(decision));
    assert.match(decision.deny, /path outside coding roots/);
  });

  it("variant_fallback_is_checked", async () => {
    const root = await tempDir();
    const outside = await tempDir();
    await writeFile(join(outside, "secret.txt"), "secret\n");
    // The tool reads `it’s.txt` for `it's.txt` (curly-quote fallback), so the check must too.
    await symlink(join(outside, "secret.txt"), join(root, "it’s.txt"));
    const decision = await decide(hookFor(root, true), "read", { path: "it's.txt" });
    assert.ok(isDeny(decision), "the variant the tool would read was not checked");
    assert.match(decision.deny, /path outside coding roots/);
  });

  it("read_and_write_through_file_url_cannot_leave_the_root", async () => {
    const root = await tempDir();
    const outside = await tempDir();
    await writeFile(join(outside, "outside.txt"), "TOP-SECRET-BODY\n");
    const readUrl = pathToFileURL(join(outside, "outside.txt")).href;
    const writeUrl = pathToFileURL(join(outside, "x.txt")).href;
    const provider = mockProvider(
      [
        [
          providerToolCall(toolCallContent("c1", "read", { path: readUrl })),
          providerToolCall(toolCallContent("c2", "write", { path: writeUrl, content: "pwned" })),
          providerDone(),
        ],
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
      const session = await agent.session({ id: "root-prefix-file-url", create: true });
      await session.run("read and write");
      await session.close();
      const entries = JSON.stringify(await session.entries());
      assert.doesNotMatch(entries, /TOP-SECRET-BODY/);
      assert.match(entries, /read denied: path outside coding roots/);
      assert.match(entries, /write denied: path outside coding roots/);
      assert.equal(existsSync(join(outside, "x.txt")), false);
    } finally {
      await agent.dispose();
    }
  });
});
