import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "@arnilo/prism";
import toolsCoding, { selectCodingSandbox } from "../index.js";

/** The native backend needs an unprivileged network namespace. */
const NATIVE_OK = [
  ["--net", "true"],
  ["--net", "--map-root-user", "true"],
].some((args) => spawnSync("unshare", args, { stdio: "ignore" }).status === 0);

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-sandbox-config-"));
  dirs.push(dir);
  return dir;
}

describe("tools-coding sandbox config", () => {
  it("sandbox_e2b_missing_gives_note_not_throw", async () => {
    const root = await tempRoot();
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root, sandbox: "e2b" })] });
    try {
      assert.equal(
        agent.tools.some((tool) => tool.name === "shell"),
        false,
        "shell must not register without a backend",
      );
      assert.equal(
        agent.tools.some((tool) => tool.name === "read"),
        true,
        "file tools stay available",
      );
      const notes = agent.inspect().statusNotes;
      assert.ok(
        notes.some((note) => note.package === "@arnilo/prism-tools/coding" && note.level === "warn"),
        `expected a warn note, got ${JSON.stringify(notes)}`,
      );
    } finally {
      await agent.dispose();
    }
  });

  it("sandbox_docker_fails_closed_without_host_wiring", async () => {
    const root = await tempRoot();
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root, sandbox: "docker" })] });
    try {
      assert.equal(
        agent.tools.some((tool) => tool.name === "shell"),
        false,
      );
      assert.ok(agent.inspect().statusNotes.some((note) => note.level === "warn"));
    } finally {
      await agent.dispose();
    }
  });

  it("sandbox_unknown_kind_fails_closed", async () => {
    const root = await tempRoot();
    await assert.rejects(
      createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root, sandbox: "vm" } as never)] }),
      /sandbox/,
    );
  });

  it("egress_config_is_validated", async () => {
    const root = await tempRoot();
    await assert.rejects(
      createAgent({
        model: { provider: "mock", model: "m" },
        packages: [toolsCoding({ root, egress: { presets: ["bogus" as never] } })],
      }),
      /egress/,
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsCoding({ root, egress: { allow: [{ host: "registry.npmjs.org", port: 443 }] } })],
    });
    try {
      assert.ok(agent.inspect().statusNotes.some((note) => note.level === "warn" && /egress/.test(note.message)));
    } finally {
      await agent.dispose();
    }
  });

  (NATIVE_OK ? it : it.skip)("package_sandbox_passes_max_commands", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "f.txt"), "x\n");
    const read = async (selected: Awaited<ReturnType<typeof selectCodingSandbox>>, n: number) => {
      const tool = selected.tools?.find((candidate) => candidate.name === "read");
      assert.ok(tool, JSON.stringify(selected.warnings));
      const results = [];
      for (let i = 0; i < n; i++) results.push(await tool.execute({ path: "f.txt" }, { sessionId: "s", runId: "r", toolCallId: `t${i}` }));
      return results;
    };
    // A host cap of 5: five reads (one exec each) pass, the sixth fails naming the cap.
    const capped = await selectCodingSandbox("native", { root, readOnly: true, limits: { maxCommands: 5 } });
    try {
      const results = await read(capped, 6);
      assert.ok(results.slice(0, 5).every((result) => result.error === undefined));
      assert.match(JSON.stringify(results[5]), /sandbox exceeded maxCommands \(5\)/);
    } finally {
      await capped.close?.();
    }
    // No host value: no cap (the library default of 100 does not apply to a package-built sandbox).
    const open = await selectCodingSandbox("native", { root, readOnly: true });
    try {
      const results = await read(open, 101);
      assert.ok(results.every((result) => result.error === undefined));
    } finally {
      await open.close?.();
    }
  });

  it("sandbox_limits_config_is_validated", async () => {
    const root = await tempRoot();
    for (const sandboxLimits of [{ maxCommands: 0 }, { maxCommands: 1.5 }, { maxExecs: 5 }]) {
      await assert.rejects(
        createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root, sandboxLimits } as never)] }),
        /sandboxLimits|maxCommands|maxExecs/,
      );
    }
  });
});
