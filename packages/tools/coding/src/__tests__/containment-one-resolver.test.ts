/**
 * Plan 253 Task 4 (tools-coding TC-S6, REPORT §3.1): the hard-deny hook and every coding tool expand
 * a path with `expandCodingPath` and contain it with the kernel resolver, so the tool acts on the
 * path the hook checked, and a host that builds `createCodingTools` without the hook gets the same
 * containment.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createAgent, type JsonObject, type ToolCallDecision, type ToolDefinition, type ToolResult } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import type { ExecutionAction } from "../agent/execution-policy.js";
import * as coding from "../index.js";
import toolsCoding, { createCodingTargets, createCodingTools, createHardDenyHook, createReadTool } from "../index.js";
import { containCodingPath } from "../paths.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "prism-one-resolver-")));
  dirs.push(dir);
  return dir;
}

const ctx = (id = "c") => ({ sessionId: "s", runId: "r", toolCallId: id });

function hookFor(root: string, options: { containment?: "host" | "sandbox" } = {}) {
  const targets = createCodingTargets(root, [], undefined, undefined, { hostReads: true, ...options });
  return createHardDenyHook({ targets, readOnly: false, ...options });
}

function decide(hook: ReturnType<typeof hookFor>, name: string, args: JsonObject) {
  return hook({ name, args, toolCallId: "c1", effects: [] } as never);
}

function isDeny(decision: ToolCallDecision | undefined): decision is { deny: string } {
  return decision !== undefined && typeof decision === "object" && "deny" in decision;
}

function tool(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((candidate) => candidate.name === name);
  assert.ok(found, `${name} is registered`);
  return found;
}

/** `ws/` with `ws/dirlink -> ../out`, `ws/dirlink/vlink -> out/v.txt`, and `ws/a.txt`. */
async function linkedWorkspace() {
  const base = await tempDir();
  const ws = join(base, "ws");
  const out = join(base, "out");
  await mkdir(ws);
  await mkdir(out);
  await writeFile(join(ws, "a.txt"), "a\n");
  await writeFile(join(out, "v.txt"), "outside\n");
  await symlink(out, join(ws, "dirlink"));
  await symlink(join(out, "v.txt"), join(out, "vlink"));
  return { ws, out };
}

describe("tools-coding one resolver (plan 253 Task 4)", () => {
  it("move_and_delete_through_dir_link_are_refused", async () => {
    const { ws, out } = await linkedWorkspace();
    const hook = hookFor(ws);
    const move = await decide(hook, "move", { from: "a.txt", to: "dirlink/new" });
    assert.ok(isDeny(move), "move into a linked directory was not denied by the hook");
    const del = await decide(hook, "delete", { path: "dirlink/vlink" });
    assert.ok(isDeny(del), "delete of a link inside a linked directory was not denied by the hook");

    // No hook: the tools refuse on their own and leave `out/` untouched.
    const tools = createCodingTools(ws, { shellAvailable: false });
    const moved = await tool(tools, "move").execute({ from: "a.txt", to: "dirlink/new" }, ctx("m"));
    assert.match(moved.error?.message ?? "", /path escapes workspace root: dirlink\/new/);
    const deleted = await tool(tools, "delete").execute({ path: "dirlink/vlink" }, ctx("d"));
    assert.match(deleted.error?.message ?? "", /path escapes workspace root: dirlink\/vlink/);
    assert.equal(existsSync(join(out, "new")), false);
    assert.ok(lstatSync(join(out, "vlink")).isSymbolicLink());
    assert.equal(readFileSync(join(ws, "a.txt"), "utf8"), "a\n");
  });

  it("write_and_edit_outside_the_root_are_refused_without_the_hook", async () => {
    const { ws, out } = await linkedWorkspace();
    const tools = createCodingTools(ws, { shellAvailable: false });
    const cases: [string, JsonObject][] = [
      ["write", { path: "../x", content: "x" }],
      ["edit", { path: "../out/v.txt", edits: [{ oldText: "outside", newText: "pwned" }] }],
      ["write", { path: "dirlink/x.txt", content: "x" }],
      ["edit", { path: "dirlink/v.txt", edits: [{ oldText: "outside", newText: "pwned" }] }],
      ["read", { path: "dirlink/v.txt" }],
    ];
    for (const [name, args] of cases) {
      const result = await tool(tools, name).execute(args, ctx(name));
      assert.match(result.error?.message ?? "", /path escapes workspace root/, `${name} ${JSON.stringify(args)}`);
    }
    assert.equal(existsSync(join(ws, "..", "x")), false);
    assert.equal(existsSync(join(out, "x.txt")), false);
    assert.equal(readFileSync(join(out, "v.txt"), "utf8"), "outside\n");
  });

  it("delete_of_an_in_root_link_removes_the_link", async () => {
    const ws = await tempDir();
    const outside = await tempDir();
    await writeFile(join(outside, "hostname"), "host\n");
    await symlink(join(outside, "hostname"), join(ws, "vlink"));
    assert.equal(await decide(hookFor(ws), "delete", { path: "vlink" }), undefined);
    const tools = createCodingTools(ws, { shellAvailable: false });
    const result = await tool(tools, "delete").execute({ path: "vlink" }, ctx());
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.equal(existsSync(join(ws, "vlink")), false);
    assert.equal(readFileSync(join(outside, "hostname"), "utf8"), "host\n");
  });

  it("write_through_in_root_link_writes_the_target", async () => {
    const ws = await tempDir();
    await writeFile(join(ws, "real.txt"), "old\n");
    await symlink(join(ws, "real.txt"), join(ws, "alias.txt"));
    assert.equal(await decide(hookFor(ws), "write", { path: "alias.txt", content: "new\n" }), undefined);
    const tools = createCodingTools(ws, { shellAvailable: false });
    const result = await tool(tools, "write").execute({ path: "alias.txt", content: "new\n" }, ctx());
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.equal(await readFile(join(ws, "real.txt"), "utf8"), "new\n");
    assert.ok(lstatSync(join(ws, "alias.txt")).isSymbolicLink(), "the link stays a link");
  });

  it("hook_and_tool_resolve_the_same_path", async () => {
    const { ws } = await linkedWorkspace();
    await mkdir(join(ws, "sub"));
    await writeFile(join(ws, "a b.txt"), "spaced\n");
    await symlink(join(ws, "a.txt"), join(ws, "inlink"));
    const inputs = [
      "a.txt",
      "./a.txt",
      "@a.txt",
      join(ws, "a.txt"),
      pathToFileURL(join(ws, "a.txt")).href,
      "sub/../a.txt",
      "a b.txt",
      "inlink",
      "sub/new.txt",
      "~/prism-one-resolver-never",
      "@~/prism-one-resolver-never",
      "file:///etc/passwd",
      "../x",
      "dirlink/x",
      "dirlink/../a.txt",
    ];
    const targets = createCodingTargets(ws, [], undefined, undefined, { hostReads: true });
    const hook = createHardDenyHook({ targets, readOnly: false });
    const seen: string[][] = [];
    const tools = createCodingTools(ws, {
      shellAvailable: false,
      executionPolicy: {
        check: (action: ExecutionAction) => {
          seen.push([...(action.paths ?? [])]);
          return { allowed: false, reason: "captured" };
        },
      },
    });
    const argsFor = (name: string, input: string): JsonObject =>
      name === "move"
        ? { from: "a.txt", to: input }
        : name === "edit"
          ? { path: input, edits: [{ oldText: "a", newText: "b" }] }
          : name === "write"
            ? { path: input, content: "x" }
            : { path: input };
    for (const name of ["read", "write", "edit", "delete", "move"]) {
      for (const input of inputs) {
        const args = argsFor(name, input);
        const decision = await decide(hook, name, args);
        seen.length = 0;
        const result: ToolResult = await tool(tools, name).execute(args, ctx(`${name}-${input}`));
        if (isDeny(decision)) {
          // The hook refused, so the tool must refuse before its policy sees a path. A `delete` of a
          // missing path has nothing to act on and says so instead.
          assert.equal(seen.length, 0, `${name} ${input}: the tool reached its policy after the hook denied`);
          assert.ok(result.error, `${name} ${input}: the tool did not refuse`);
          continue;
        }
        const nofollow = name === "delete" || name === "move";
        const hookPaths = await Promise.all(
          ((await targets(name, args))?.paths ?? []).map(async (path) => {
            const contained = await containCodingPath(path, [ws], "follow", nofollow ? { final: "nofollow" } : {});
            assert.ok(contained.ok, `${name} ${input}: the hook allowed what the resolver refuses`);
            return contained.path;
          }),
        );
        if (seen.length === 0) {
          // Only a missing `delete`/`move` source stops before the policy; the hook allows creating it.
          assert.ok(nofollow, `${name} ${input}: the tool refused (${result.error?.message}) what the hook allowed`);
          continue;
        }
        assert.deepEqual(seen[0], hookPaths, `${name} ${input}: the tool acts on a different path from the hook`);
      }
    }
  });

  it("container_root_is_lexical", async () => {
    const hook = hookFor("/workspace-prism-never", { containment: "sandbox" });
    assert.equal(await decide(hook, "read", { path: "src/a.ts" }), undefined);
    assert.ok(isDeny(await decide(hook, "read", { path: "../etc/passwd" })));

    // A tool whose operations run elsewhere contains lexically too: no host path is realpathed.
    const reads: string[] = [];
    const remote = async (path: string): Promise<never> => {
      reads.push(path);
      throw new Error("remote backend reached");
    };
    const read = createReadTool("/workspace-prism-never", {
      operations: { access: remote, readFile: remote, readText: remote, statFile: remote },
    });
    const allowed = await read.execute({ path: "src/a.ts" }, ctx("r1"));
    assert.match(allowed.error?.message ?? "", /remote backend reached/);
    assert.deepEqual(reads, ["/workspace-prism-never/src/a.ts"]);
    const denied = await read.execute({ path: "../etc/passwd" }, ctx("r2"));
    assert.match(denied.error?.message ?? "", /path escapes workspace root/);
  });

  it("package_tools_contain_against_the_host_roots", async () => {
    const root = await tempDir();
    const extra = await tempDir();
    const outside = await tempDir();
    const provider = mockProvider(
      [
        [
          providerToolCall(toolCallContent("c1", "write", { path: join(extra, "ok.txt"), content: "extra" })),
          providerToolCall(toolCallContent("c2", "write", { path: join(outside, "no.txt"), content: "pwned" })),
          providerDone(),
        ],
        [providerTextDelta("ok"), providerDone()],
      ],
      { id: "mock" },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      ownership: { tenantId: "local" },
      principal: { kind: "user", id: "local" },
      packages: [provider, toolsCoding({ root, roots: [extra] })],
      hooks: (hooks) => hooks.on("tool.call", () => "allow"),
    });
    try {
      const session = await agent.session({ id: "one-resolver-roots", create: true });
      await session.run("write");
      await session.close();
      assert.equal(await readFile(join(extra, "ok.txt"), "utf8"), "extra");
      assert.equal(existsSync(join(outside, "no.txt")), false);
    } finally {
      await agent.dispose();
    }
  });

  it("retired_coding_containment_exports_are_gone", () => {
    const surface = coding as Record<string, unknown>;
    for (const name of ["assertPathInsideRoots", "isPathInside", "isPathInsideReal", "resolveContainedMutationPath", "realpathNearest"]) {
      assert.equal(surface[name], undefined, `./coding still exports ${name}`);
    }
  });
});
