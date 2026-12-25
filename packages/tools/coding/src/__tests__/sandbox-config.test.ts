import { afterEach, describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "@arnilo/prism";
import toolsCoding, { selectCodingSandbox } from "../index.js";
import type { DockerRunner } from "../security/docker-cli.js";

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

const image = `example/dev@sha256:${"a".repeat(64)}`;
const id = "abcdef123456";
const docker = { image, user: "1001:1002", executable: process.execPath };
const emptyTar = Buffer.alloc(1024);

function fakeDocker(calls: string[][], mismatch = false): DockerRunner {
  let passes = 0;
  return async ({ args, stdin, onStdout }) => {
    calls.push([...args]);
    if (stdin && typeof stdin !== "string" && !Buffer.isBuffer(stdin)) {
      for await (const _ of stdin) {
        /* drain the workspace import */
      }
    }
    if (args.includes("-cf")) onStdout?.(mismatch && ++passes === 2 ? Buffer.alloc(2048) : emptyTar);
    const stdout = Buffer.from(args[0] === "create" ? id : "");
    return { stdout, stderr: Buffer.alloc(0), exitCode: 0, timedOut: false, aborted: false, outputBytes: stdout.length };
  };
}

async function fakeCli() {
  const executable = join(await tempRoot(), "podman");
  await writeFile(
    executable,
    `#!/bin/sh
case "$1" in
  create) echo ${id} ;;
  exec) case "$*" in
    *"-cf"*) dd if=/dev/zero bs=1024 count=1 2>/dev/null ;;
    *) cat >/dev/null ;;
  esac ;;
esac
`,
    { mode: 0o700 },
  );
  return executable;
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

  it("docker_without_image_withholds_shell_naming_docker_image", async () => {
    const root = await tempRoot();
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root, sandbox: "docker" })] });
    try {
      assert.equal(
        agent.tools.some((tool) => tool.name === "shell"),
        false,
      );
      assert.ok(agent.inspect().statusNotes.some((note) => note.level === "warn" && note.message.includes("docker.image")));
    } finally {
      await agent.dispose();
    }
  });

  it("docker_from_config_builds_the_adapter", async () => {
    const calls: string[][] = [];
    const selected = await selectCodingSandbox("docker", {
      root: await tempRoot(),
      docker: { ...docker, executable: "sh" },
      dockerRunner: fakeDocker(calls),
      readOnly: false,
    });
    assert.equal(selected.toolRoot, "/workspace", selected.warnings.join());
    assert.equal(selected.containment, "sandbox");
    assert.ok(selected.tools?.some((tool) => tool.name === "shell"));
    const creates = calls.filter((args) => args[0] === "create");
    assert.equal(creates.length, 1);
    for (const arg of [image, "--network=none", "--user=1001:1002", "--pull=never", "--read-only", "--cap-drop=ALL"]) {
      assert.ok(creates[0]?.includes(arg), arg);
    }
    assert.equal(calls.filter((args) => args.includes("-xf")).length, 1);
    await selected.close?.();
    assert.ok(!calls.some((args) => args.includes("-cf")));
    assert.ok(calls.some((args) => args[0] === "rm"));
  });

  it("discard_default_adds_the_warning", async () => {
    const root = await tempRoot();
    const executable = await fakeCli();
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsCoding({ root, sandbox: "docker", docker: { ...docker, executable } })],
    });
    try {
      assert.ok(
        agent.tools.some((tool) => tool.name === "shell"),
        JSON.stringify(agent.inspect().statusNotes),
      );
      assert.ok(
        agent
          .inspect()
          .statusNotes.some((note) => note.level === "warn" && note.message.includes("docker workspace changes are discarded at close")),
      );
    } finally {
      await agent.dispose();
    }
  });

  it("a container gets no language tools: language servers see the host tree", async () => {
    const root = await tempRoot();
    const executable = await fakeCli();
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        toolsCoding({
          root,
          sandbox: "docker",
          docker: { ...docker, executable },
          language: { servers: { ts: { command: "/nonexistent/lsp", languages: ["typescript"] } } },
        }),
      ],
    });
    try {
      const names = agent.tools.map((tool) => tool.name);
      assert.ok(names.includes("write") && names.includes("repo_map"), names.join());
      for (const name of ["code_nav", "diagnostics", "rename_symbol"]) assert.equal(names.includes(name), false, name);
      assert.ok(agent.inspect().statusNotes.some((note) => /code_nav and rename_symbol are not registered.*"docker"/.test(note.message)));
    } finally {
      await agent.dispose();
    }
  });

  it("tag_only_image_fails_the_load and JSON cannot select custom networks or a runner", async () => {
    const root = await tempRoot();
    for (const patch of [{ image: "example:latest" }, { user: "0:1" }, { network: "host" }, { runner: "x" }]) {
      await assert.rejects(
        createAgent({
          model: { provider: "mock", model: "m" },
          packages: [toolsCoding({ root, sandbox: "docker", docker: { ...docker, ...patch } as never })],
        }),
        /digest-pinned|non-root|network|runner/,
      );
    }
  });

  it("root_user_default_fails_the_load", async () => {
    const uid = spyOn(process, "getuid").mockReturnValue(0);
    try {
      await assert.rejects(
        createAgent({
          model: { provider: "mock", model: "m" },
          packages: [toolsCoding({ root: await tempRoot(), sandbox: "docker", docker: { image } })],
        }),
        /non-root/,
      );
    } finally {
      uid.mockRestore();
    }
  });

  it("export_dir_inside_root_fails_the_load including extra roots and symlinks", async () => {
    const root = await tempRoot();
    const extra = await tempRoot();
    const link = join(await tempRoot(), "link");
    await symlink(extra, link);
    for (const exportDir of ["relative", join(root, "exports"), extra, join(link, "exports")]) {
      await assert.rejects(
        createAgent({
          model: { provider: "mock", model: "m" },
          packages: [toolsCoding({ root, roots: [extra], sandbox: "docker", docker: { ...docker, onClose: "export", exportDir } })],
        }),
        /docker.exportDir/,
      );
    }
  });

  it("export_writes_tar_and_metadata_outside_roots", async () => {
    const root = await tempRoot();
    const exportDir = join(await tempRoot(), "exports");
    const executable = await fakeCli();
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsCoding({ root, sandbox: "docker", docker: { ...docker, executable, onClose: "export", exportDir } })],
    });
    try {
      assert.ok(!agent.inspect().statusNotes.some((note) => note.message.includes("discarded")));
      assert.deepEqual(await readdir(exportDir), []);
    } finally {
      await agent.dispose();
    }
    assert.deepEqual(await readFile(join(exportDir, `${id}.tar`)), emptyTar);
    assert.deepEqual(JSON.parse(await readFile(join(exportDir, `${id}.json`), "utf8")), {
      format: "tar",
      sha256: createHash("sha256").update(emptyTar).digest("hex"),
      entryCount: 0,
      byteCount: emptyTar.length,
    });
    assert.deepEqual(await readdir(root), []);
  });

  it("export refuses a redirected directory and still removes the container", async () => {
    const root = await tempRoot();
    const exportDir = join(await tempRoot(), "exports");
    const calls: string[][] = [];
    const selected = await selectCodingSandbox("docker", {
      root,
      readOnly: false,
      docker: { ...docker, onClose: "export", exportDir },
      dockerRunner: fakeDocker(calls),
    });
    assert.ok(selected.close, selected.warnings.join());
    await rm(exportDir, { recursive: true });
    await symlink(root, exportDir);
    await assert.rejects(selected.close(), /docker.exportDir/);
    assert.deepEqual(await readdir(root), []);
    assert.ok(calls.some((args) => args[0] === "rm"));
  });

  it("export preserves existing metadata and rolls back the new tar", async () => {
    const exportDir = await tempRoot();
    const json = `${id}.json`;
    await writeFile(join(exportDir, json), "existing");
    const selected = await selectCodingSandbox("docker", {
      root: await tempRoot(),
      readOnly: false,
      docker: { ...docker, onClose: "export", exportDir },
      dockerRunner: fakeDocker([]),
    });
    assert.ok(selected.close, selected.warnings.join());
    await assert.rejects(selected.close(), { code: "EEXIST" });
    assert.deepEqual(await readdir(exportDir), [json]);
    assert.equal(await readFile(join(exportDir, json), "utf8"), "existing");
  });

  it("failed verification discards partial exports", async () => {
    const exportDir = await tempRoot();
    const selected = await selectCodingSandbox("docker", {
      root: await tempRoot(),
      readOnly: false,
      docker: { ...docker, onClose: "export", exportDir },
      dockerRunner: fakeDocker([], true),
    });
    assert.ok(selected.close, selected.warnings.join());
    await assert.rejects(selected.close(), /hash mismatch/);
    assert.deepEqual(await readdir(exportDir), []);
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
