/**
 * `git_commit` gets an identity or is not registered (plan 242 Task 4, tools-coding TC-D3): the
 * configured `git.commitIdentity`, else the repository's, else the user's global one; with none the
 * tool is not offered and an `info` note says why.
 */
import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Agent, createAgent, createMemorySessionStore, type PackageInstance } from "@arnilo/prism";
import {
  createScriptedHostUi,
  mockProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import toolsCoding from "../index.js";
import { createWorkspaceService } from "../workspace/service.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];
let savedHome: string | undefined;
let savedXdg: string | undefined;
let home: string;

/** git with no global or system config, so a fixture never picks up the machine's identity. */
async function git(cwd: string, args: readonly string[], env: Record<string, string> = {}): Promise<string> {
  const { stdout } = await execFileAsync("/usr/bin/git", [...args], {
    cwd,
    env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...env },
  });
  return stdout;
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A repository with one commit and no `user.*` of its own. */
async function repo(): Promise<string> {
  const root = await tempDir("prism-git-identity-");
  await git(root, ["init", "-q", "-b", "main", "."]);
  await writeFile(join(root, "a.txt"), "one\n");
  await git(root, ["add", "-A"]);
  await git(root, ["-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-qm", "seed"]);
  return root;
}

beforeEach(async () => {
  savedHome = process.env.HOME;
  savedXdg = process.env.XDG_CONFIG_HOME;
  // An empty home: no global identity unless a test writes one.
  home = await tempDir("prism-git-home-");
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function agentFor(packages: readonly PackageInstance[], confirm = true): Promise<Agent> {
  return await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "local" },
    principal: { kind: "user", id: "local" },
    slots: { store: createMemorySessionStore() },
    host: { ui: createScriptedHostUi({ confirm }).ui },
    packages: [...packages],
  });
}

function oneCall(name: string, args: Record<string, unknown>): PackageInstance {
  return mockProvider(
    [
      [providerToolCall(toolCallContent("c1", name, args as never)), providerDone()],
      [providerTextDelta("ok"), providerDone()],
    ],
    { id: "mock" },
  );
}

/** Edits `a.txt`, runs one `git_commit` through a real agent, and returns the new HEAD's author. */
async function commitAuthor(root: string, config: Record<string, unknown> = {}): Promise<string> {
  await writeFile(join(root, "a.txt"), "two\n");
  const agent = await agentFor([oneCall("git_commit", { paths: ["a.txt"], message: "x" }), toolsCoding({ root, ...config })]);
  try {
    const session = await agent.session({ id: "commit", create: true });
    await session.run("go");
    await session.close();
  } finally {
    await agent.dispose();
  }
  return (await git(root, ["log", "-1", "--format=%an <%ae>"])).trim();
}

const names = (agent: Agent) => agent.tools.map((tool) => tool.name);

describe("tools-coding git_commit identity", () => {
  it("git_commit_without_identity_is_not_registered", async () => {
    const root = await repo();
    const agent = await agentFor([toolsCoding({ root })]);
    try {
      assert.equal(names(agent).includes("git_commit"), false);
      for (const name of ["git_status", "git_diff", "git_pr_handoff"]) assert.ok(names(agent).includes(name), name);
      const note = agent
        .inspect()
        .statusNotes.find((n) => n.package === "@arnilo/prism-tools/coding" && n.level === "info" && n.message.startsWith("git_commit"));
      assert.equal(
        note?.message,
        "git_commit is not registered: no commit identity (set git.commitIdentity or git config user.name/user.email)",
      );
    } finally {
      await agent.dispose();
    }
  });

  it("configured_identity_commits", async () => {
    const root = await repo();
    await git(root, ["config", "user.name", "Repo Person"]);
    await git(root, ["config", "user.email", "repo@example.com"]);
    const author = await commitAuthor(root, { git: { commitIdentity: { name: "Release Bot", email: "bot@example.com" } } });
    assert.equal(author, "Release Bot <bot@example.com>");
  });

  it("repository_identity_is_used_when_config_is_absent", async () => {
    const root = await repo();
    await git(root, ["config", "user.name", "Repo Person"]);
    await git(root, ["config", "user.email", "repo@example.com"]);
    await writeFile(join(home, ".gitconfig"), "[user]\n\tname = Global Person\n\temail = global@example.com\n");
    assert.equal(await commitAuthor(root), "Repo Person <repo@example.com>");
  });

  it("global_identity_is_used_when_repo_has_none", async () => {
    const root = await repo();
    await writeFile(join(home, ".gitconfig"), "[user]\n\tname = Global Person\n\temail = global@example.com\n");
    assert.equal(await commitAuthor(root), "Global Person <global@example.com>");
  });

  it("global_hooks_are_not_loaded", async () => {
    const root = await repo();
    const marker = join(home, "fsmonitor-ran");
    const script = join(home, "fsmonitor.sh");
    await writeFile(script, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    await writeFile(
      join(home, ".gitconfig"),
      `[user]\n\tname = Global Person\n\temail = global@example.com\n[core]\n\tfsmonitor = ${script}\n`,
    );
    await writeFile(join(root, "a.txt"), "dirty\n");
    const agent = await agentFor([oneCall("git_status", {}), toolsCoding({ root })]);
    try {
      assert.ok(names(agent).includes("git_commit"), "the global identity was read");
      const session = await agent.session({ id: "status", create: true });
      await session.run("go");
      await session.close();
    } finally {
      await agent.dispose();
    }
    assert.equal(existsSync(marker), false, "a global core.fsmonitor ran");
  });

  it("workspace_service_uses_the_resolved_identity", async () => {
    const root = await repo();
    const worktreeRoot = join(await tempDir("prism-git-wt-"), "worktrees");
    await mkdir(worktreeRoot, { recursive: true });
    const workspace = await createWorkspaceService({
      root,
      worktreeRoot,
      commitIdentity: { name: "Release Bot", email: "bot@example.com" },
    });
    const wt = await workspace.worktree.create({});
    try {
      await writeFile(join(wt.path, "b.txt"), "child\n");
      const { commit } = await workspace.commit(wt.path, { message: "child work" });
      assert.equal((await git(wt.path, ["log", "-1", "--format=%an <%ae>", commit])).trim(), "Release Bot <bot@example.com>");
    } finally {
      await wt.dispose({ force: true });
    }
  });

  it("bad_commit_identity_fails_the_load_naming_the_field", async () => {
    const root = await repo();
    for (const bad of [{ name: "Bot\nX", email: "bot@example.com" }, { name: "", email: "bot@example.com" }, { name: "Bot" }]) {
      await assert.rejects(
        createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root, git: { commitIdentity: bad as never } })] }),
        /commitIdentity/,
      );
    }
  });
});
