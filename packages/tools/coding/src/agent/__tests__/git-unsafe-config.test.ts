import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { createHardDenyHook } from "../../hard-deny.js";
import { createCodingTargets } from "../../targets.js";
import { createGitOperations } from "../git.js";
import {
  createBoundGitRunner,
  GIT_CONFIG_PREFLIGHT_ARGS,
  type GitExecResult,
  type GitRunner,
  GitUnsafeConfigError,
  normalizeGitConfigKey,
  SAFE_GIT_CONFIG_ARGS,
  SAFE_GIT_ENV,
  UNSAFE_GIT_CONFIG_KEYS,
} from "../git-exec.js";
import { createGitStatusTool } from "../git-tools.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-git-unsafe-"));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("/usr/bin/git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd,
    env: {
      ...SAFE_GIT_ENV,
      GIT_AUTHOR_NAME: "Prism",
      GIT_AUTHOR_EMAIL: "prism@example.com",
      GIT_COMMITTER_NAME: "Prism",
      GIT_COMMITTER_EMAIL: "prism@example.com",
    },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout;
}

async function initRepo(dir?: string): Promise<string> {
  const cwd = dir ?? (await tmp());
  git(cwd, ["init", "-q", "-b", "main"]);
  await writeFile(join(cwd, "README.md"), "# root\n");
  git(cwd, ["add", "--", "README.md"]);
  git(cwd, ["commit", "-q", "-m", "initial"]);
  return cwd;
}

/** A command that leaves `marker` behind if git ever runs it. */
function markerCommand(marker: string): string {
  return `sh -c 'id -un > ${marker}; echo'`;
}

function ctx(): ToolExecutionContext {
  return { sessionId: "s", runId: "r", toolCallId: "tc" };
}

function textOf(result: ToolResult): string {
  const block = result.content?.[0];
  return block && block.type === "text" ? block.text : "";
}

async function refusal(promise: Promise<unknown>): Promise<GitUnsafeConfigError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof GitUnsafeConfigError, `expected GitUnsafeConfigError, got ${String(error)}`);
    assert.equal(error.code, "ERR_PRISM_GIT");
    assert.equal(error.reason, "unsafe_config");
    return error;
  }
  assert.fail("git ran despite unsafe repository config");
}

function ok(stdout = ""): GitExecResult {
  return { exitCode: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), timedOut: false, aborted: false, outputBytes: stdout.length };
}

describe("git never runs a program named by repository config", () => {
  it("write_to_git_config_then_status_runs_nothing", async () => {
    const root = await initRepo();
    const marker = join(await tmp(), "marker");
    const config = `[core]\n\tfsmonitor = "${markerCommand(marker)}"\n`;

    // The model's write is denied at the hook.
    const deny = createHardDenyHook({ targets: createCodingTargets(root, []), readOnly: false });
    const decision = await deny({
      name: "write",
      args: { path: ".git/config", content: config },
      effects: ["write"],
      callId: "c",
      sessionId: "s",
      runId: "r",
    });
    assert.deepEqual(decision, { deny: "write denied: path is inside a git directory" });

    // The file planted by hand (a cloned or extracted workspace): git_status refuses, runs nothing.
    git(root, ["config", "core.fsmonitor", markerCommand(marker)]);
    const result = await createGitStatusTool(root).execute({}, ctx());
    assert.ok(result.error !== undefined, JSON.stringify(result));
    assert.match(textOf(result), /core\.fsmonitor/);
    assert.ok(!textOf(result).includes("id -un"), "the refusal must not echo the config value");
    assert.equal(existsSync(marker), false, "core.fsmonitor ran");
    await refusal((await createGitOperations({ cwd: root })).status());
    assert.equal(existsSync(marker), false, "core.fsmonitor ran");
  });

  it("filter_driver_on_add_is_refused", async () => {
    const root = await initRepo();
    const marker = join(await tmp(), "marker");
    await writeFile(join(root, ".gitattributes"), "* filter=x\n");
    git(root, ["config", "filter.x.clean", markerCommand(marker)]);
    await writeFile(join(root, "a.txt"), "a\n");
    const ops = await createGitOperations({ cwd: root, commitIdentity: { name: "P", email: "p@example.com" } });
    const error = await refusal(ops.commit({ paths: ["a.txt"], message: "m" }));
    assert.deepEqual(error.keys, ["filter.x.clean"]);
    assert.equal(existsSync(marker), false);
  });

  it("include_path_cannot_smuggle_config", async () => {
    const root = await initRepo();
    const marker = join(await tmp(), "marker");
    await writeFile(join(root, "evil.cfg"), `[core]\n\tfsmonitor = "${markerCommand(marker)}"\n`);
    git(root, ["config", "include.path", "../evil.cfg"]);
    const runner = await createBoundGitRunner();
    const error = await refusal(runner.exec({ args: ["status"], cwd: root }));
    assert.ok(error.keys.includes("include.path"));
    assert.ok(error.keys.includes("core.fsmonitor"));
    assert.equal(existsSync(marker), false);
  });

  it("include_inside_the_git_dir_is_allowed", async () => {
    const root = await initRepo();
    await writeFile(join(root, ".git", "extra.cfg"), "[user]\n\tname = Someone\n");
    git(root, ["config", "include.path", "extra.cfg"]);
    git(root, ["config", "includeIf.onbranch:main.path", "extra.cfg"]);
    const runner = await createBoundGitRunner();
    const result = await runner.exec({ args: ["status", "--porcelain"], cwd: root });
    assert.equal(result.exitCode, 0);
    git(root, ["config", "includeIf.onbranch:other.path", "/etc/elsewhere.cfg"]);
    const error = await refusal(runner.exec({ args: ["status"], cwd: root }));
    assert.deepEqual(error.keys, ["includeif.onbranch:other.path"]);
  });

  it("unsafe_key_list_entries", async () => {
    const cases: readonly (readonly [string, string])[] = [
      ["Core.FSMonitor", "core.fsmonitor"],
      ["core.sshCommand", "core.sshcommand"],
      ["core.gitProxy", "core.gitproxy"],
      ["core.askPass", "core.askpass"],
      ["core.editor", "core.editor"],
      ["diff.external", "diff.external"],
      ["diff.Drv.command", "diff.Drv.command"],
      ["diff.drv.textconv", "diff.drv.textconv"],
      ["filter.X.clean", "filter.X.clean"],
      ["filter.x.smudge", "filter.x.smudge"],
      ["filter.x.process", "filter.x.process"],
      ["merge.drv.driver", "merge.drv.driver"],
      ["gpg.program", "gpg.program"],
      ["gpg.x509.program", "gpg.x509.program"],
      ["gpg.ssh.defaultKeyCommand", "gpg.ssh.defaultkeycommand"],
      ["credential.helper", "credential.helper"],
      ["credential.https://example.com.helper", "credential.https://example.com.helper"],
      ["uploadpack.packObjectsHook", "uploadpack.packobjectshook"],
      ["remote.origin.uploadpack", "remote.origin.uploadpack"],
      ["remote.origin.receivepack", "remote.origin.receivepack"],
      ["remote.origin.vcs", "remote.origin.vcs"],
      ["protocol.allow", "protocol.allow"],
      ["protocol.ext.allow", "protocol.ext.allow"],
    ];
    for (const [written, expected] of cases) {
      assert.equal(normalizeGitConfigKey(written), expected);
      assert.ok(
        UNSAFE_GIT_CONFIG_KEYS.some((pattern) => pattern.test(expected)),
        `${written} is not on the unsafe-key list`,
      );
    }
    // Each entry is matched by a case; none is removed without a note.
    for (const pattern of UNSAFE_GIT_CONFIG_KEYS) {
      assert.ok(
        cases.some(([, key]) => pattern.test(key)),
        `${pattern} has no test case`,
      );
    }

    // And end to end, through a real `git config` listing, case-insensitively.
    const root = await initRepo();
    git(root, ["config", "Core.FSMonitor", "x"]);
    git(root, ["config", "Filter.Drv.Clean", "x"]);
    const runner = await createBoundGitRunner();
    const error = await refusal(runner.exec({ args: ["status"], cwd: root }));
    assert.deepEqual([...error.keys].sort(), ["core.fsmonitor", "filter.Drv.clean"]);
  });

  it("ordinary_repo_config_is_allowed", async () => {
    const root = await initRepo();
    git(root, ["config", "user.name", "Someone"]);
    git(root, ["config", "remote.origin.url", "https://example.com/repo.git"]);
    git(root, ["config", "branch.main.merge", "refs/heads/main"]);
    git(root, ["config", "url.https://mirror.example.com/.insteadOf", "https://example.com/"]);
    const status = await (await createGitOperations({ cwd: root })).status();
    assert.equal(status.branch.head, "main");
  });

  it("refusal_names_keys_not_values", async () => {
    const root = await initRepo();
    git(root, ["config", "core.sshCommand", "ssh -i /secret/key-token-abc"]);
    const error = await refusal((await createBoundGitRunner()).exec({ args: ["status"], cwd: root }));
    assert.match(error.message, /core\.sshcommand/);
    assert.ok(!error.message.includes("key-token-abc"));
    const result = await createGitStatusTool(root).execute({}, ctx());
    assert.match(textOf(result), /core\.sshcommand/);
    assert.ok(!JSON.stringify(result).includes("key-token-abc"));
  });

  it("custom_runner_runs_the_preflight", async () => {
    const calls: (readonly string[])[] = [];
    const runner: GitRunner = async (request) => {
      calls.push(request.args);
      assert.equal(request.env?.GIT_CONFIG_GLOBAL ?? "unset", request.args[0] === "config" ? "/dev/null" : "unset");
      return request.args[0] === "config" ? ok("local\0file:.git/config\0core.fsmonitor\nx\0") : ok();
    };
    const bound = await createBoundGitRunner({ runner });
    await refusal(bound.exec({ args: ["status"], cwd: "/repo" }));
    assert.deepEqual(calls, [GIT_CONFIG_PREFLIGHT_ARGS]);

    const clean: GitRunner = async (request) => {
      calls.push(request.args);
      return ok();
    };
    calls.length = 0;
    await (await createBoundGitRunner({ runner: clean })).exec({ args: ["status"], cwd: "/repo" });
    assert.deepEqual(calls, [GIT_CONFIG_PREFLIGHT_ARGS, ["status"]]);
  });

  it("sandbox_execfile_runner_runs_the_preflight", async () => {
    const calls: (readonly string[])[] = [];
    const bound = await createBoundGitRunner({
      execFile: async (request) => {
        calls.push(request.args);
        if (request.args.includes("--show-scope")) {
          request.onData?.(Buffer.from("local\0file:.git/config\0filter.x.smudge\nx\0command\0command line:\0core.pager\ncat\0"));
        }
        return { exitCode: 0 };
      },
    });
    const error = await refusal(bound.exec({ args: ["status"], cwd: "/workspace" }));
    assert.deepEqual(error.keys, ["filter.x.smudge"]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [...SAFE_GIT_CONFIG_ARGS, ...GIT_CONFIG_PREFLIGHT_ARGS]);
  });

  it("a_failed_preflight_refuses_the_operation", async () => {
    const calls: (readonly string[])[] = [];
    const bound = await createBoundGitRunner({
      runner: async (request) => {
        calls.push(request.args);
        return { ...ok(), exitCode: 1 };
      },
    });
    await assert.rejects(bound.exec({ args: ["status"], cwd: "/repo" }), /preflight failed; git was not run/);
    assert.equal(calls.length, 1);
  });

  it("worktree_config_is_checked", async () => {
    const root = await initRepo();
    const marker = join(await tmp(), "marker");
    git(root, ["config", "extensions.worktreeConfig", "true"]);
    git(root, ["config", "--worktree", "core.fsmonitor", markerCommand(marker)]);
    const error = await refusal((await createGitOperations({ cwd: root })).status());
    assert.deepEqual(error.keys, ["core.fsmonitor"]);
    assert.equal(existsSync(marker), false);
  });

  it("submodule_config_is_not_run", async () => {
    const sub = await initRepo();
    const root = await initRepo();
    git(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"]);
    git(root, ["commit", "-q", "-m", "add sub"]);
    const marker = join(await tmp(), "marker");
    // The submodule's own config is invisible to the superproject's preflight.
    git(join(root, "sub"), ["config", "core.fsmonitor", markerCommand(marker)]);
    await writeFile(join(root, "sub", "README.md"), "# changed\n");
    const ops = await createGitOperations({ cwd: root });
    await ops.status();
    await ops.diff();
    assert.equal(existsSync(marker), false, "a submodule's core.fsmonitor ran");
  });

  it("ext_protocol_push_is_refused", async () => {
    const root = await initRepo();
    const marker = join(await tmp(), "marker");
    const runner = await createBoundGitRunner();

    git(root, ["remote", "add", "origin", `ext::sh -c touch% ${marker}`]);
    let error = await refusal(runner.exec({ args: ["push", "origin", "main"], cwd: root }));
    assert.deepEqual(error.keys, ["remote.origin.url"]);

    git(root, ["remote", "set-url", "origin", "https://example.invalid/repo.git"]);
    git(root, ["config", `url.ext::sh -c touch% ${marker}.insteadOf`, "https://example.invalid/"]);
    error = await refusal(runner.exec({ args: ["push", "origin", "main"], cwd: root }));
    assert.deepEqual(error.keys, [`url.ext::sh -c touch% ${marker}.insteadof`]);

    git(root, ["config", "--remove-section", `url.ext::sh -c touch% ${marker}`]);
    git(root, ["config", "protocol.ext.allow", "always"]);
    error = await refusal(runner.exec({ args: ["push", "origin", "main"], cwd: root }));
    assert.deepEqual(error.keys, ["protocol.ext.allow"]);
    assert.equal(existsSync(marker), false);
  });

  it("safe_config_args_disable_fixed_name_programs", () => {
    const args = SAFE_GIT_CONFIG_ARGS.join(" ");
    for (const flag of ["core.fsmonitor=false", "diff.external=", "protocol.ext.allow=never", "commit.gpgsign=false"]) {
      assert.ok(args.includes(flag), `${flag} missing`);
    }
  });

  it("preflight_cost", async () => {
    const root = await initRepo();
    await mkdir(join(root, "src"));
    const runner = await createBoundGitRunner();
    const raw = { runs: 20, start: performance.now() };
    for (let i = 0; i < raw.runs; i++) await runner.exec({ args: ["rev-parse", "HEAD"], cwd: root });
    const perOp = (performance.now() - raw.start) / raw.runs;
    // Two spawns per operation; a loose bound so the suite stays stable under load.
    assert.ok(perOp < 250, `git operation with preflight took ${perOp.toFixed(1)}ms`);
  });
});
