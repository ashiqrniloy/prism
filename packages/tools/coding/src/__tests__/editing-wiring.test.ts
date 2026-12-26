/** Plan 275 Tasks 7-9 through the package: what config, `disable.tools`, read-only mode and a worktree do to the new tools. */
import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Agent, createAgent, createMemorySessionStore, definePackage, type JsonObject, type ToolResult } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsCoding, { type ToolsCodingConfig, type WorkspaceService } from "../index.js";

let base: string, root: string;
let agent: Agent | undefined;
let workspace: WorkspaceService | undefined;
let changed: unknown[];
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "coding-wiring-")));
  root = join(base, "repo");
  await mkdir(root);
  changed = [];
});
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
  await rm(base, { recursive: true, force: true });
});

const put = (path: string, content: string) => writeFile(join(root, path), content);
const textOf = (result: ToolResult | undefined) =>
  (result?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");

/** Run `calls` in one session, one model turn each. */
async function run(calls: [string, JsonObject][], config: Partial<ToolsCodingConfig> = {}, disable: string[] = [], bind = false) {
  const results: ToolResult[] = [];
  const probe = definePackage({
    name: "wiring-probe",
    version: "1.0.0",
    requires: { api: 3 },
    setup(prism) {
      workspace = prism.services.consume<WorkspaceService>("workspace");
      prism.hooks.on("tool.completed", (event) => void results.push(event.result as ToolResult));
      prism.hooks.on("package.event", (event) => {
        if (event.name === "coding.file_changed") changed.push(event.data);
      });
    },
  });
  const turns = calls.map(([name, args], i) => [providerToolCall(toolCallContent(`c${i}`, name, args)), providerDone()]);
  agent = await createAgent({
    model: { provider: "mock", model: "m" },
    principal: { kind: "user", id: "local" },
    ownership: { tenantId: "local" },
    slots: { store: createMemorySessionStore() },
    disable: { tools: disable },
    packages: [
      mockProvider([...turns, [providerTextDelta("ok"), providerDone()]], { id: "mock" }),
      toolsCoding({ root, shell: { enabled: false }, checkpoints: { dir: join(base, "history") }, ...config }),
      probe,
    ],
  });
  if (bind) await workspace?.worktree.create({ sessionId: "s" });
  const session = await agent.session({ id: "s", create: true });
  await session.run("go");
  return { agent, results };
}
const notes = () => (agent as Agent).inspect().statusNotes.map((note) => `${note.level} ${note.message}`);

test("repo_map_in_read_only_mode lists the git tree without protected or ignored files", async () => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  await put(".gitignore", "gen.ts\n");
  await put("gen.ts", "class No {}\n");
  await put("a.ts", "export class A {}\n");
  await put("key.pem", "secret\n");
  await put("host-secret.ts", "class No {}\n");
  const { agent, results } = await run([["repo_map", {}]], { readOnly: true, protectedPaths: { read: ["host-secret.ts"] } });
  assert.equal(textOf(results[0]), "a.ts\n  class A :1");
  assert.equal(results[0]?.metadata?.filesSkippedProtected, 2);
  assert.equal(
    agent.tools.some((tool) => tool.name === "notebook_edit"),
    false,
  );
});

test("ceilings.repoMapFiles reaches the model's schema and call", async () => {
  await put("a.ts", "");
  await put("b.ts", "");
  const { results } = await run(
    [
      ["repo_map", { maxFiles: 2 }],
      ["repo_map", {}],
    ],
    { ceilings: { repoMapFiles: 1 } },
  );
  assert.match(textOf(results[0]), /at most 1/);
  assert.equal(textOf(results[1]), "a.ts\n[repo_map truncated: 1 more files]");
});

test("the new tools can be disabled", async () => {
  const { agent } = await run([], {}, ["repo_map", "notebook_edit"]);
  const names = agent.tools.map((tool) => tool.name);
  assert.ok(names.includes("edit") && !names.includes("repo_map") && !names.includes("notebook_edit"), names.join());
});

test("notebook_edit emits coding.file_changed with a root-relative path", async () => {
  await put("n.ipynb", '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}');
  const { results } = await run([["notebook_edit", { path: "n.ipynb", operation: "insert", source: "x" }]]);
  assert.equal(results[0]?.error, undefined);
  assert.equal(changed.length, 1);
  assert.equal((changed[0] as { path: string }).path, "n.ipynb");
});

test("unknown_keys_in_the_new_config_are_rejected", async () => {
  const check = (report: object) => ({ checks: { unit: { file: "/bin/true", args: [], report } } });
  for (const [config, named] of [
    [{ read: { pdf: true } }, /read/],
    [{ read: { documents: { docx: true } } }, /docx|documents/],
    [{ ceilings: { repoMapDepth: 1 } }, /repoMapDepth|ceilings/],
    [{ ceilings: { repoMapBytes: 100 } }, /repoMapBytes/],
    [check({ format: "junit", path: "r.xml", glob: "*" }), /report|glob/],
    [check({ format: "xunit", path: "r.xml" }), /format/],
    [check({ format: "junit", path: "../r.xml" }), /report\.path must be a relative path inside the check's cwd/],
  ] as [object, RegExp][]) {
    await assert.rejects(run([], config as Partial<ToolsCodingConfig>), named, JSON.stringify(config));
  }
});

test("a check's report and relative cwd follow the session's worktree", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
  await mkdir(join(root, "pkg"));
  await put("pkg/source.json", "{}");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "seed");
  await put("pkg/r.json", "main checkout");
  const report = JSON.stringify({
    testResults: [{ name: "a.test.ts", assertionResults: [{ status: "failed", title: "adds", failureMessages: ["boom"] }] }],
  });
  const { results } = await run(
    [["coding_check", { name: "unit" }]],
    {
      checks: {
        unit: {
          file: "/bin/sh",
          args: ["-c", 'pwd; printf %s "$REPORT" > r.json'],
          cwd: "pkg",
          env: { REPORT: report },
          report: { format: "jest-json", path: "r.json" },
        },
      },
      workspace: { worktreeRoot: join(base, "worktrees") },
    },
    [],
    true,
  );
  const worktree = workspace?.worktree.bound("s")?.path;
  assert.ok(worktree);
  const text = textOf(results[0]);
  assert.match(text, /^1 failed, 0 passed, 0 skipped/);
  assert.ok(text.includes(join(worktree, "pkg")), text);
  assert.equal((results[0]?.metadata?.report as { failed: number } | undefined)?.failed, 1);
  assert.equal(await readFile(join(root, "pkg/r.json"), "utf8"), "main checkout");
});

test("a missing optional peer is an info note, and the tools still work", () => {
  // A subprocess: `mock.module` leaks to every later file in the same Bun process.
  const fixture = fileURLToPath(new URL("./missing-peers.fixture.ts", import.meta.url));
  const result = spawnSync(process.execPath, ["test", "--timeout=0", fixture], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("no peer note without the config that needs it", async () => {
  await run([], { checks: { unit: { file: "/bin/true", args: [], report: { format: "tap" } } } });
  assert.equal(
    notes().some((note) => /pdf-parse|fast-xml-parser/.test(note)),
    false,
  );
});
