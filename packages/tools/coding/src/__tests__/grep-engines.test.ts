/**
 * Plan 258 Task 9: the package's host `grep` skips git-ignored trees, with `rg` (`repository.ripgrep:
 * "auto"`, when `rg` is on `PATH`) and without it (`"off"`: the JS scan over `git ls-files`).
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore, type ProviderEvent } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { providerDone, providerTextDelta, toolCallContent } from "@arnilo/prism/testing";
import { findRipgrep } from "../agent/repository/ripgrep.js";
import toolsCoding from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

const hasGit = existsSync("/usr/bin/git");

/** A git work tree with `target/` ignored; `needle` appears only under `target/` and in `src/kept.txt`. */
async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "prism-grep-engines-"));
  dirs.push(root);
  execFileSync("/usr/bin/git", ["init", "-q"], { cwd: root });
  await writeFile(join(root, ".gitignore"), "target/\n");
  await mkdir(join(root, "target"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "target", "out.txt"), "needle in the build output\n");
  await writeFile(join(root, "src", "kept.txt"), "needle in the source\n");
  return root;
}

async function grepThroughPackage(root: string, ripgrep: "auto" | "off", pattern: string): Promise<{ text: string; engine: unknown }> {
  let turn = 0;
  const provider = providerPackage("grep-provider", [
    {
      id: "mock",
      async *generate(): AsyncGenerator<ProviderEvent> {
        if (turn++ === 0) yield { type: "tool_call", call: toolCallContent("c1", "grep", { pattern, literal: true }) };
        else yield providerTextDelta("ok");
        yield providerDone();
      },
    },
  ]);
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "local" },
    principal: { kind: "user", id: "local" },
    slots: { store: createMemorySessionStore() },
    packages: [provider, toolsCoding({ root, guard: "off", repository: { ripgrep } })],
  });
  try {
    const session = await agent.session({ id: "grep", create: true });
    await session.run("go");
    const messages = (await session.messages()) as readonly {
      role?: string;
      content?: readonly { result?: unknown }[];
      metadata?: Record<string, unknown>;
    }[];
    const tool = messages.filter((message) => message.role === "tool").at(-1);
    return { text: (tool?.content ?? []).map((part) => String(part.result ?? "")).join(""), engine: tool?.metadata?.engine };
  } finally {
    await agent.dispose();
  }
}

describe.skipIf(!hasGit)("host grep and ignored trees", () => {
  it("gitignored_directories_are_not_searched", async () => {
    const root = await repo();
    const result = await grepThroughPackage(root, "off", "needle in the build");
    assert.equal(result.text, "(no matches)");
    assert.equal(result.engine, "js");
  });

  it("tracked_and_untracked_files_are_still_searched_without_rg", async () => {
    const root = await repo();
    const result = await grepThroughPackage(root, "off", "needle");
    assert.equal(result.text, "src/kept.txt:1:needle in the source");
  });

  it.skipIf(findRipgrep() === undefined)("gitignored_directories_are_not_searched_by_rg", async () => {
    const root = await repo();
    const result = await grepThroughPackage(root, "auto", "needle");
    assert.equal(result.text, "src/kept.txt:1:needle in the source");
    assert.equal(result.engine, "rg");
  });
});
