/**
 * Protected paths inside the roots (plan 242 Task 3, tools-coding TC-S4): shipped read and write
 * lists the host extends, matched in the hard-deny hook on the realpath, and skipped by `grep`/`glob`
 * directory walks.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  type PackageInstance,
  type ToolCallDecision,
  type ToolExecutionContext,
} from "@arnilo/prism";
import {
  createScriptedHostUi,
  mockProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import approval from "@arnilo/prism-extensions/approval";
import toolsCoding, {
  compileProtectedPaths,
  createCodingTargets,
  createGlobTool,
  createGrepTool,
  createHardDenyHook,
  type ProtectedPathsConfig,
} from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-protected-"));
  dirs.push(dir);
  return dir;
}

function hookFor(root: string, config?: ProtectedPathsConfig) {
  const deny = createHardDenyHook({
    targets: createCodingTargets(root, []),
    readOnly: false,
    protectedPaths: compileProtectedPaths(config),
  });
  return (name: string, args: Record<string, unknown>) =>
    deny({ name, args: args as never, effects: ["read"], callId: "c", sessionId: "s", runId: "r" });
}

function askReason(decision: ToolCallDecision | undefined): string {
  assert.ok(
    decision !== undefined && typeof decision === "object" && "ask" in decision,
    `expected an ask, got ${JSON.stringify(decision)}`,
  );
  return decision.ask;
}

function denyReason(decision: ToolCallDecision | undefined): string {
  assert.ok(
    decision !== undefined && typeof decision === "object" && "deny" in decision,
    `expected a deny, got ${JSON.stringify(decision)}`,
  );
  return decision.deny;
}

let counter = 0;
function ctx(): ToolExecutionContext {
  return { sessionId: "s", runId: "r", toolCallId: `tc-${counter++}` };
}

describe("tools-coding protected paths", () => {
  it("read_of_dotenv_asks", async () => {
    const root = await tempRoot();
    await writeFile(join(root, ".env"), "TOKEN=abc\n");
    const call = hookFor(root);
    assert.equal(askReason(await call("read", { path: ".env" })), "read of a protected path (.env)");
    assert.match(askReason(await call("read", { path: "nested/dir/.env.local" })), /\(\.env\.\*\)/);
    assert.match(askReason(await call("grep", { pattern: "x", path: "id_rsa.pub" })), /\(id_rsa\*\)/);
    assert.match(askReason(await call("read", { path: ".ssh/known_hosts" })), /\(\.ssh\/\)/);
    assert.match(askReason(await call("read", { path: "certs/server.PEM" })), /\(\*\.pem\)/, "matching is case-insensitive");
    assert.equal(await call("read", { path: "src/env.ts" }), undefined);
    assert.equal(await call("read", { path: "package.json" }), undefined, "package.json is write-protected only");
  });

  it("write_to_workflow_asks", async () => {
    const call = hookFor(await tempRoot());
    assert.equal(
      askReason(await call("write", { path: ".github/workflows/ci.yml", content: "x" })),
      "write of a protected path (.github/workflows/)",
    );
    assert.match(askReason(await call("edit", { path: ".husky/pre-commit", edits: [] })), /\(\.husky\/\)/);
    assert.match(askReason(await call("delete", { path: ".prism/config.json" })), /\(\.prism\/\)/);
    assert.equal(await call("write", { path: ".github/ISSUE_TEMPLATE.md", content: "x" }), undefined);
  });

  it("write_to_package_json_asks", async () => {
    const call = hookFor(await tempRoot());
    assert.equal(askReason(await call("write", { path: "package.json", content: "{}" })), "write of a protected path (package.json)");
    assert.match(askReason(await call("edit", { path: "packages/a/package.json", edits: [] })), /package\.json/);
    assert.match(askReason(await call("write", { path: ".env", content: "x" })), /\(\.env\)/, "read defaults are write defaults too");
  });

  it("write_under_dot_git_is_denied", async () => {
    const call = hookFor(await tempRoot());
    assert.match(denyReason(await call("write", { path: ".git/hooks/pre-commit", content: "x" })), /path is inside a git directory/);
    assert.match(denyReason(await call("write", { path: "vendor/lib/.git/config", content: "x" })), /path is inside a git directory/);
  });

  it("symlink_to_dotenv_is_matched_on_its_realpath", async () => {
    const root = await tempRoot();
    await writeFile(join(root, ".env"), "TOKEN=abc\n");
    await symlink(".env", join(root, "cfg"));
    const call = hookFor(root);
    assert.equal(askReason(await call("read", { path: "cfg" })), "read of a protected path (.env)");
  });

  it("host_entry_extends_defaults", async () => {
    const call = hookFor(await tempRoot(), {
      read: ["config/secrets.yaml"],
      write: [{ pattern: "migrations/", decision: "deny" }],
    });
    assert.match(askReason(await call("read", { path: "config/secrets.yaml" })), /\(config\/secrets\.yaml\)/);
    assert.equal(await call("read", { path: "other/config/secrets.yaml" }), undefined, "a pattern with / is root-relative");
    assert.match(askReason(await call("read", { path: ".env" })), /\(\.env\)/, "defaults stay");
    assert.match(
      denyReason(await call("write", { path: "migrations/001.sql", content: "x" })),
      /write of a protected path \(migrations\/\)/,
    );
  });

  it("deny_beats_ask_across_lists", async () => {
    const root = await tempRoot();
    await writeFile(join(root, ".env"), "TOKEN=abc\n");
    const call = hookFor(root);
    assert.match(denyReason(await call("move", { from: ".env", to: ".git/x" })), /git directory/);
    assert.match(askReason(await call("move", { from: ".env", to: "plain.txt" })), /\(\.env\)/);
    assert.match(askReason(await call("move", { from: "plain.txt", to: "package.json" })), /\(package\.json\)/);
  });

  it("env_example_is_not_protected", async () => {
    const call = hookFor(await tempRoot());
    for (const name of [".env.example", ".env.sample", ".env.template"]) {
      assert.equal(await call("read", { path: name }), undefined, name);
      assert.equal(await call("write", { path: name, content: "x" }), undefined, name);
    }
  });

  it("ask_reason_names_the_pattern_not_the_content", async () => {
    const root = await tempRoot();
    await writeFile(join(root, ".npmrc"), "//registry/:_authToken=npm_SECRETVALUE\n");
    const reason = askReason(await hookFor(root)("read", { path: ".npmrc" }));
    assert.equal(reason, "read of a protected path (.npmrc)");
    assert.doesNotMatch(reason, /SECRETVALUE/);
  });

  it("invalid_protected_pattern_fails_the_load_naming_the_entry", async () => {
    const root = await tempRoot();
    for (const [config, message] of [
      [{ read: ["ok", "../escape"] }, /protectedPaths\.read\[1\]/],
      [{ write: ["/abs/path"] }, /protectedPaths\.write\[0\] must be relative/],
      [{ read: ["a*b*c"] }, /protectedPaths\.read\[0\] has more than one \*/],
      [{ read: ["x".repeat(257)] }, /protectedPaths\.read\[0\]/],
    ] as const) {
      assert.throws(() => compileProtectedPaths(config as ProtectedPathsConfig), message);
      await assert.rejects(
        createAgent({
          model: { provider: "mock", model: "m" },
          packages: [toolsCoding({ root, protectedPaths: config as ProtectedPathsConfig })],
        }),
        (error: Error) => /protectedPaths/.test(error.message),
      );
    }
    assert.throws(
      () => compileProtectedPaths({ read: Array.from({ length: 129 }, (_, i) => `f${i}`) }),
      /protectedPaths\.read has more than 128 entries/,
    );
  });

  it("grep_directory_scan_skips_protected_files", async () => {
    const root = await tempRoot();
    await writeFile(join(root, ".env"), "NEEDLE=secret\n");
    await writeFile(join(root, ".env.example"), "NEEDLE=placeholder\n");
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "a.ts"), "// NEEDLE here\n");
    const read = compileProtectedPaths().read;
    const skipPath = (path: string) => read.match(path) !== undefined;

    const grep = createGrepTool(root, { skipPath });
    const result = await grep.execute({ pattern: "NEEDLE", literal: true, includeHidden: true }, ctx());
    const text = JSON.stringify(result.content);
    assert.doesNotMatch(text, /secret/);
    assert.match(text, /\.env\.example/);
    assert.match(text, /src\/a\.ts/);
    assert.equal(result.metadata?.filesSkippedProtected, 1);

    // A file named directly is the hook's decision; the tool reads it.
    const direct = await grep.execute({ pattern: "NEEDLE", literal: true, path: ".env" }, ctx());
    assert.match(JSON.stringify(direct.content), /secret/);

    const glob = createGlobTool(root, { skipPath });
    const listed = await glob.execute({ pattern: "**/.env*", includeHidden: true }, ctx());
    assert.deepEqual(listed.metadata?.paths, [".env.example"]);
    assert.equal(listed.metadata?.filesSkippedProtected, 1);
  });

  it("grep_skips_protected_files_from_a_backend_that_ignores_skip_path", async () => {
    const root = await tempRoot();
    const read = compileProtectedPaths().read;
    const grep = createGrepTool(root, {
      skipPath: (path) => read.match(path) !== undefined,
      operations: {
        list: async () => ({ entries: [], truncated: false, truncatedBy: null, scannedEntries: 0 }) as never,
        glob: async () => ({ paths: [], truncated: false, truncatedBy: null, scannedEntries: 0, scannedFiles: 0, offset: 0 }),
        search: async () => ({
          matches: [
            { path: ".env", line: 1, column: 1, text: "NEEDLE=secret", before: [], after: [] },
            { path: "src/a.ts", line: 1, column: 4, text: "// NEEDLE", before: [], after: [] },
          ],
          truncated: false,
          truncatedBy: null,
          scannedBytes: 0,
          scannedFiles: 2,
          scannedEntries: 2,
          filesSkippedBinary: 0,
          filesSkippedOversize: 0,
        }),
      },
    });
    const result = await grep.execute({ pattern: "NEEDLE", literal: true, includeHidden: true }, ctx());
    assert.doesNotMatch(JSON.stringify(result.content), /secret/);
    assert.equal(result.metadata?.filesSkippedProtected, 1);
  });
});

function oneCall(name: string, args: Record<string, unknown>): PackageInstance {
  return mockProvider(
    [
      [providerToolCall(toolCallContent("c1", name, args as never)), providerDone()],
      [providerTextDelta("ok"), providerDone()],
    ],
    { id: "mock" },
  );
}

async function runOnce(packages: readonly PackageInstance[], confirm: boolean) {
  const scripted = createScriptedHostUi({ confirm });
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "local" },
    principal: { kind: "user", id: "local" },
    slots: { store: createMemorySessionStore() },
    host: { ui: scripted.ui },
    packages: [...packages],
  });
  try {
    const session = await agent.session({ id: "protected", create: true });
    const result = await session.run("go");
    const text = JSON.stringify(await session.messages());
    if (result.status !== "suspended") await session.close();
    return { confirms: scripted.requestsOf("confirm").length, text };
  } finally {
    await agent.dispose();
  }
}

describe("tools-coding protected paths in a run", () => {
  it("ask_survives_approval_auto", async () => {
    const root = await tempRoot();
    await writeFile(join(root, ".env"), "TOKEN=SECRETVALUE\n");
    const denied = await runOnce([oneCall("read", { path: ".env" }), toolsCoding({ root }), approval({ mode: "auto" })], false);
    assert.equal(denied.confirms, 1, "approval auto did not override the protected-path ask");
    assert.doesNotMatch(denied.text, /SECRETVALUE/);

    const allowed = await runOnce([oneCall("read", { path: ".env" }), toolsCoding({ root }), approval({ mode: "auto" })], true);
    assert.equal(allowed.confirms, 1);
    assert.match(allowed.text, /SECRETVALUE/);
  });

  it("guard_off_keeps_protected_paths", async () => {
    const root = await tempRoot();
    const result = await runOnce([oneCall("write", { path: "package.json", content: "{}" }), toolsCoding({ root, guard: "off" })], false);
    assert.equal(result.confirms, 1);
    assert.equal(existsSync(join(root, "package.json")), false);
  });

  it("package_grep_skips_protected_files_and_host_entries", async () => {
    const root = await tempRoot();
    await writeFile(join(root, ".env"), "NEEDLE=SECRETVALUE\n");
    await mkdir(join(root, "config"));
    await writeFile(join(root, "config", "secrets.yaml"), "NEEDLE: HOSTSECRET\n");
    await writeFile(join(root, "a.txt"), "NEEDLE plain\n");
    const result = await runOnce(
      [
        oneCall("grep", { pattern: "NEEDLE", literal: true, includeHidden: true }),
        toolsCoding({ root, protectedPaths: { read: ["config/secrets.yaml"] } }),
      ],
      false,
    );
    assert.equal(result.confirms, 0);
    assert.match(result.text, /a\.txt/);
    assert.doesNotMatch(result.text, /SECRETVALUE|HOSTSECRET/);
    assert.equal((await readFile(join(root, ".env"), "utf8")).includes("SECRETVALUE"), true);
  });
});
