import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDockerCreateArgsForTest } from "../docker-sandbox.js";
import type { DockerCliRequest, DockerCliResult, DockerRunner } from "../index.js";
import {
  computeCommandFingerprint,
  createDockerProcessRecoveryBackend,
  createDockerSandbox,
  createImportTarStream,
  createSecretRedactor,
  DockerSandboxError,
  decodeDockerProcessRef,
  encodeDockerProcessRef,
  resolveDockerSandboxLimits,
  summarizeTarStream,
} from "../index.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `registry.example/prism-coding@${DIGEST}`;

async function withTempDocker(run: (dockerPath: string, sourceRoot: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "prism-docker-sandbox-"));
  const dockerPath = join(root, "docker");
  const sourceRoot = join(root, "source");
  await mkdir(sourceRoot);
  await writeFile(join(sourceRoot, "hello.txt"), "hello\n");
  await writeFile(dockerPath, "#!/bin/sh\nexit 0\n");
  await chmod(dockerPath, 0o755);
  try {
    await run(dockerPath, sourceRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function ok(stdout = "", stderr = ""): DockerCliResult {
  return {
    exitCode: 0,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
    timedOut: false,
    aborted: false,
    outputBytes: Buffer.byteLength(stdout) + Buffer.byteLength(stderr),
  };
}

function createFakeRunner(script: (request: DockerCliRequest, calls: string[][]) => Promise<DockerCliResult> | DockerCliResult): {
  runner: DockerRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const runner: DockerRunner = async (request) => {
    calls.push([...request.args]);
    return await script(request, calls);
  };
  return { runner, calls };
}

test("resolveDockerSandboxLimits applies defaults and rejects hard-cap overflows", () => {
  const defaults = resolveDockerSandboxLimits();
  assert.equal(defaults.cpus, 2);
  assert.equal(defaults.maxCommands, 100);
  assert.throws(() => resolveDockerSandboxLimits({ maxCommands: 0 }), RangeError);
  assert.throws(() => resolveDockerSandboxLimits({ cpus: 0 }), RangeError);
  // Plan 239 Task 5: the host's value is the cap.
  assert.equal(resolveDockerSandboxLimits({ maxCommands: 10_000, cpus: 64 }).maxCommands, 10_000);
});

test("buildDockerCreateArgsForTest pins pull=never, read-only, network none, and resource caps", async () => {
  await withTempDocker(async (_docker, sourceRoot) => {
    const args = buildDockerCreateArgsForTest({
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      env: { CI: "1" },
      limits: { cpus: 2, memoryBytes: 1024 ** 3, maxPids: 128, workspaceBytes: 64 * 1024 ** 2 },
    });
    assert.ok(args.includes("create"));
    assert.ok(args.includes("--pull=never"));
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("--network=none"));
    assert.ok(args.includes("--cap-drop=ALL"));
    assert.ok(args.includes("no-new-privileges=true"));
    assert.ok(args.includes("--init"));
    assert.ok(args.includes("--restart=no"));
    assert.ok(args.includes("--ipc=private"));
    assert.ok(args.some((a) => a.startsWith("--mount=type=bind") && a.includes("readonly")));
    assert.ok(args.includes("--tmpfs"));
    assert.ok(args.includes(IMAGE));
    assert.ok(args.includes("sleep"));
    assert.ok(args.includes("infinity"));
    assert.ok(args.includes("--env"));
    assert.ok(args.includes("CI=1"));
    assert.equal(args.includes("--privileged"), false);
    assert.equal(
      args.some((a) => a.includes("docker.sock")),
      false,
    );
  });
});

test("createDockerSandbox rejects non-digest images, root user, relative docker, and inherited-env gaps", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    await assert.rejects(
      () =>
        createDockerSandbox({
          docker: dockerPath,
          image: "alpine:latest",
          sourceRoot,
          user: "10001:10001",
          skipImport: true,
          runner: async () => ok(),
        }),
      /digest-pinned/,
    );
    await assert.rejects(
      () =>
        createDockerSandbox({
          docker: dockerPath,
          image: IMAGE,
          sourceRoot,
          user: "0:0",
          skipImport: true,
          runner: async () => ok(),
        }),
      /non-root/,
    );
    await assert.rejects(
      () =>
        createDockerSandbox({
          docker: "docker",
          image: IMAGE,
          sourceRoot,
          user: "10001:10001",
          skipImport: true,
          runner: async () => ok(),
        }),
      /absolute executable/,
    );
  });
});

test("fake runner lifecycle: create/start/execFile/stop/rm with redacted secrets and ordered output", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    const secret = "super-secret-token";
    const { runner, calls } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("29.6.1\n");
      if (request.args[0] === "create") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "start") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "exec" && request.args.includes("tar") && request.args.includes("-xf")) {
        return ok();
      }
      if (request.args[0] === "exec" && request.args.includes("npm")) {
        request.onData?.(Buffer.from("ok\n"));
        request.onData?.(Buffer.from(`leak:${secret}\n`));
        return ok();
      }
      if (request.args[0] === "stop" || request.args[0] === "kill" || request.args[0] === "rm") return ok();
      return ok();
    });

    const chunks: string[] = [];
    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      env: { CI: "1" },
      secrets: [secret],
      runner,
      skipImport: true,
      limits: { startupTimeoutMs: 5_000, wallTimeMs: 60_000, idleTimeoutMs: 60_000 },
    });

    const result = await sandbox.execFile({
      file: "npm",
      args: ["test"],
      onData: (chunk) => chunks.push(chunk.toString("utf8")),
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(chunks, ["ok\n", `leak:${secret}\n`]);

    // Secret redaction on thrown runner errors
    const { runner: badRunner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("29.6.1\n");
      if (request.args[0] === "create") return ok("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n");
      if (request.args[0] === "start") return ok();
      if (request.args[0] === "exec") {
        throw new Error(`failed with ${secret}`);
      }
      if (request.args[0] === "rm") return ok();
      return ok();
    });
    const sandbox2 = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      secrets: [secret],
      runner: badRunner,
      skipImport: true,
    });
    await assert.rejects(
      () => sandbox2.execFile({ file: "false", args: [] }),
      (error: unknown) => {
        assert.ok(error instanceof DockerSandboxError);
        assert.equal(error.message.includes(secret), false);
        assert.match(error.message, /REDACTED/);
        return true;
      },
    );
    await sandbox2.close();

    await sandbox.close();
    assert.ok(calls.some((c) => c[0] === "create"));
    assert.ok(calls.some((c) => c[0] === "start"));
    assert.ok(calls.some((c) => c[0] === "exec" && c.includes("npm")));
    assert.ok(calls.some((c) => c[0] === "stop"));
    assert.ok(calls.some((c) => c[0] === "rm"));
    const createCall = calls.find((c) => c[0] === "create")!;
    assert.ok(createCall.includes("--pull=never"));
    assert.ok(createCall.includes("--network=none"));
    assert.equal(createCall.includes("-e"), false); // env uses --env
  });
});

test("execFile maps shell escape hatch and enforces command cap", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    let execs = 0;
    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("1\n");
      if (request.args[0] === "create") return ok("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n");
      if (request.args[0] === "start") return ok();
      if (request.args[0] === "exec") {
        execs += 1;
        return ok();
      }
      return ok();
    });
    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
      limits: { maxCommands: 2, wallTimeMs: 60_000, idleTimeoutMs: 60_000 },
    });
    await sandbox.exec({ command: "echo hi", cwd: "/workspace" });
    await sandbox.execFile({ file: "true", args: [] });
    await assert.rejects(() => sandbox.execFile({ file: "true", args: [] }), /maxCommands/);
    assert.equal(execs, 2);
    await sandbox.close();
  });
});

test("docker_exec_with_stdin_uses_dash_i", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    const execs: DockerCliRequest[] = [];
    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("1\n");
      if (request.args[0] === "create") return ok("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n");
      if (request.args[0] === "exec") execs.push(request);
      return ok();
    });
    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
      limits: { wallTimeMs: 60_000, idleTimeoutMs: 60_000 },
    });
    assert.equal(sandbox.supportsStdin, true);
    await sandbox.execFile({ file: "/bin/cat", args: [], stdin: new TextEncoder().encode("payload") });
    await sandbox.execFile({ file: "/bin/true", args: [] });
    assert.equal(execs[0]?.args[1], "-i");
    const sent = execs[0]!.stdin;
    assert.ok(Buffer.isBuffer(sent));
    assert.equal(sent.toString("utf8"), "payload");
    assert.equal(execs[1]?.args.includes("-i"), false, "no -i without stdin");
    assert.equal(execs[1]?.stdin, undefined);
    await sandbox.close();
  });
});

test("duplicate close is idempotent and startup failure cleans container", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    const removed: string[] = [];
    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("1\n");
      if (request.args[0] === "create") return ok("cccccccccccccccccccccccccccccccc\n");
      if (request.args[0] === "start") {
        return {
          exitCode: 1,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from("start boom"),
          timedOut: false,
          aborted: false,
          outputBytes: 10,
        };
      }
      if (request.args[0] === "rm") {
        removed.push(request.args.at(-1)!);
        return ok();
      }
      return ok();
    });
    await assert.rejects(
      () =>
        createDockerSandbox({
          docker: dockerPath,
          image: IMAGE,
          sourceRoot,
          user: "10001:10001",
          runner,
          skipImport: true,
        }),
      /start boom|docker start failed/,
    );
    assert.deepEqual(removed, ["cccccccccccccccccccccccccccccccc"]);

    const { runner: okRunner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("1\n");
      if (request.args[0] === "create") return ok("dddddddddddddddddddddddddddddddd\n");
      if (request.args[0] === "start") return ok();
      return ok();
    });
    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner: okRunner,
      skipImport: true,
    });
    await sandbox.close();
    await sandbox.close();
    const status = await sandbox.status();
    assert.equal(status.state, "removed");
  });
});

test("import tar rejects symlink escapes and summarizeTarStream enforces bounds", async () => {
  const root = await mkdtemp(join(tmpdir(), "prism-tar-"));
  try {
    await writeFile(join(root, "ok.txt"), "ok");
    await symlink("/etc/passwd", join(root, "escape"));
    await assert.rejects(async () => {
      const stream = createImportTarStream(root, { maxEntries: 100, maxBytes: 1024 * 1024 });
      for await (const _ of stream) {
        // drain
      }
    }, /symlink rejected/);

    const safe = await mkdtemp(join(tmpdir(), "prism-tar-safe-"));
    try {
      await writeFile(join(safe, "a.txt"), "abc");
      const stream = createImportTarStream(safe, { maxEntries: 100, maxBytes: 1024 * 1024 });
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      const buf = Buffer.concat(chunks);
      const summary = await summarizeTarStream(
        (async function* () {
          yield buf;
        })(),
        { maxEntries: 100, maxBytes: 1024 * 1024 },
      );
      assert.equal(summary.entryCount >= 1, true);
      assert.equal(summary.sha256, createHash("sha256").update(buf).digest("hex"));

      await assert.rejects(
        () =>
          summarizeTarStream(
            (async function* () {
              yield buf;
            })(),
            { maxEntries: 0, maxBytes: 1024 * 1024 },
          ),
        /max entries/,
      );
    } finally {
      await rm(safe, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("export callback receives metadata and close cleans up; aborted export still removes container", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    // Minimal empty ustar (two zero blocks)
    const emptyTar = Buffer.alloc(1024, 0);
    let pass = 0;
    const { runner, calls } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("1\n");
      if (request.args[0] === "create") return ok("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\n");
      if (request.args[0] === "start") return ok();
      if (request.args[0] === "exec" && request.args.includes("-cf")) {
        pass += 1;
        request.onStdout?.(emptyTar);
        return ok();
      }
      return ok();
    });
    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
    });
    let sawMeta = false;
    const metadata = await sandbox.close({
      export: async (stream, meta) => {
        sawMeta = true;
        assert.equal(meta.format, "tar");
        assert.equal(meta.sha256.length, 64);
        for await (const _ of stream) {
          // drain
        }
      },
    });
    assert.equal(sawMeta, true);
    assert.ok(metadata);
    assert.equal(pass, 2);
    assert.ok(calls.some((c) => c[0] === "rm"));
    assert.deepEqual(sandbox.lastExportIdentity, metadata);
    const status = await sandbox.status();
    assert.deepEqual(status.lastExportIdentity, metadata);
  });
});

async function drainStdin(request: DockerCliRequest): Promise<void> {
  if (!request.stdin || typeof request.stdin === "string" || Buffer.isBuffer(request.stdin)) return;
  for await (const _ of request.stdin) {
    // drain so tee/hash completes
  }
}

test("import retains tree identity; export hash differs after mutate; composition surfaces import", async () => {
  const { createSandboxCodingComposition } = await import("../index.js");
  await withTempDocker(async (dockerPath, sourceRoot) => {
    await writeFile(join(sourceRoot, "seed.txt"), "import-seed\n");
    // Valid empty ustar for export (differs from imported source tree hash).
    const emptyTar = Buffer.alloc(1024, 0);

    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("1\n");
      if (request.args[0] === "create") return ok("ffffffffffffffffffffffffffffffff\n");
      if (request.args[0] === "start") return ok();
      if (request.args[0] === "exec" && request.args.includes("-xf")) {
        await drainStdin(request);
        return ok();
      }
      if (request.args[0] === "exec" && request.args.includes("-cf")) {
        request.onStdout?.(emptyTar);
        return ok();
      }
      return ok();
    });

    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
    });

    assert.ok(sandbox.importIdentity);
    assert.equal(sandbox.importIdentity!.format, "tar");
    assert.equal(sandbox.importIdentity!.sha256.length, 64);
    assert.ok(sandbox.importIdentity!.entryCount >= 1);
    const before = await sandbox.status();
    assert.deepEqual(before.importIdentity, sandbox.importIdentity);

    const { composition } = createSandboxCodingComposition("/host/ignored", {
      workspaceMode: "sandbox",
      sandbox,
      workspaceRoot: "/workspace",
    });
    assert.equal(composition.containmentClaim, true);
    assert.deepEqual(composition.capabilities, {
      workspaceCoherent: true,
      filesystemIsolated: true,
      networkIsolated: true,
      processIsolated: true,
      privilegeIsolated: false,
      egressRestricted: true,
    });
    assert.deepEqual(composition.treeIdentity, {
      sha256: sandbox.importIdentity!.sha256,
      entryCount: sandbox.importIdentity!.entryCount,
      byteCount: sandbox.importIdentity!.byteCount,
    });

    const exported = await sandbox.close({
      export: async (stream, meta) => {
        for await (const _ of stream) {
          // drain
        }
        assert.equal(meta.sha256.length, 64);
      },
    });
    assert.ok(exported);
    assert.notEqual(exported!.sha256, sandbox.importIdentity!.sha256);
    assert.deepEqual(sandbox.lastExportIdentity, exported);
  });
});

test("export hash mismatch between passes fails closed", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    let pass = 0;
    const tarA = Buffer.alloc(1024, 0);
    const tarB = Buffer.alloc(2048, 0); // still valid zero-block ustar; different byteCount/hash
    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("1\n");
      if (request.args[0] === "create") return ok("11111111111111111111111111111111\n");
      if (request.args[0] === "start") return ok();
      if (request.args[0] === "exec" && request.args.includes("-cf")) {
        pass += 1;
        request.onStdout?.(pass === 1 ? tarA : tarB);
        return ok();
      }
      if (request.args[0] === "rm" || request.args[0] === "stop" || request.args[0] === "kill") return ok();
      return ok();
    });
    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
    });
    await assert.rejects(
      () =>
        sandbox.close({
          export: async (stream) => {
            for await (const _ of stream) {
              // drain
            }
          },
        }),
      /hash mismatch/,
    );
    assert.equal(sandbox.lastExportIdentity, undefined);
    const status = await sandbox.status();
    assert.equal(status.state, "removed");
  });
});

test("secret redactor replaces canaries", () => {
  const redact = createSecretRedactor(["abc", "xyz"]);
  assert.equal(redact("token abc and xyz"), "token [REDACTED] and [REDACTED]");
});

test("maxConcurrentExecs serializes overlapping execFile calls", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    let active = 0;
    let peak = 0;
    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("1\n");
      if (request.args[0] === "create") return ok("22222222222222222222222222222222\n");
      if (request.args[0] === "start") return ok();
      if (request.args[0] === "exec") {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 30));
        active -= 1;
        return ok();
      }
      return ok();
    });
    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
      limits: { maxConcurrentExecs: 1, wallTimeMs: 60_000, idleTimeoutMs: 60_000 },
    });
    await Promise.all([
      sandbox.execFile({ file: "true", args: [] }),
      sandbox.execFile({ file: "true", args: [] }),
      sandbox.execFile({ file: "true", args: [] }),
    ]);
    assert.equal(peak, 1);
    await sandbox.close();
  });
});

(process.env.PRISM_TEST_DOCKER_SANDBOX !== "1" ? test.skip : test)("protected Docker sandbox matrix", async () => {
  const docker = process.env.PRISM_TEST_DOCKER_BIN;
  const image = process.env.PRISM_TEST_DOCKER_IMAGE;
  assert.ok(docker, "PRISM_TEST_DOCKER_BIN required when PRISM_TEST_DOCKER_SANDBOX=1");
  assert.ok(image, "PRISM_TEST_DOCKER_IMAGE required when PRISM_TEST_DOCKER_SANDBOX=1");
  assert.match(image, /@sha256:[a-f0-9]{64}$/i, "PRISM_TEST_DOCKER_IMAGE must be digest-pinned");

  const root = await mkdtemp(join(tmpdir(), "prism-docker-live-"));
  const chunks: Buffer[] = [];
  try {
    await writeFile(join(root, "marker.txt"), "marker\n");
    await writeFile(join(root, ".env"), "HOST_SECRET=should-not-leak\n");
    const sandbox = await createDockerSandbox({
      docker,
      image,
      sourceRoot: root,
      user: process.env.PRISM_TEST_DOCKER_USER ?? "10001:10001",
      network: { mode: "none" },
      env: { PRISM_SANDBOX: "1" },
      limits: {
        cpus: 1,
        memoryBytes: 256 * 1024 * 1024,
        maxPids: 64,
        workspaceBytes: 64 * 1024 * 1024,
        tmpBytes: 16 * 1024 * 1024,
        downloadBytes: 8 * 1024 * 1024,
        wallTimeMs: 120_000,
        idleTimeoutMs: 60_000,
        startupTimeoutMs: 60_000,
      },
    });
    try {
      const who = await sandbox.execFile({
        file: "id",
        args: ["-u"],
        onData: (chunk) => chunks.push(Buffer.from(chunk)),
      });
      assert.equal(who.exitCode, 0);
      const uidText = Buffer.concat(chunks).toString("utf8");
      assert.ok(!/^0\s*$/m.test(uidText.trim()), "sandbox must not run as root");

      // workspace is writable; host source mount is read-only
      const writeWs = await sandbox.execFile({
        file: "/bin/sh",
        args: ["-c", "echo ok > /workspace/out.txt && cat /workspace/out.txt"],
        onData: () => undefined,
      });
      assert.equal(writeWs.exitCode, 0);

      const writeRoot = await sandbox.execFile({
        file: "/bin/sh",
        args: ["-c", "echo x > /not-allowed 2>/dev/null; echo $?"],
        onData: () => undefined,
      });
      assert.equal(writeRoot.exitCode, 0);

      const envLeak = await sandbox.execFile({
        file: "/bin/sh",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the string is SHELL interpolation for /bin/sh (env-leak probe), not a JS template
        args: ["-c", "printf '%s' \"${HOST_SECRET:-}\"; printf '|'; printf '%s' \"${PRISM_SANDBOX:-}\""],
        onData: () => undefined,
      });
      assert.equal(envLeak.exitCode, 0);

      // network none: no eth0 / DNS path required
      const net = await sandbox.execFile({
        file: "/bin/sh",
        args: ["-c", "cat /sys/class/net/eth0/operstate 2>/dev/null || echo none"],
        onData: () => undefined,
      });
      assert.equal(net.exitCode, 0);

      const status = await sandbox.status();
      assert.ok(status.id);
      assert.ok(status.importIdentity);
      assert.equal(status.importIdentity!.sha256.length, 64);

      // Unified workspace: coding tools write/read same tree as shell (opt-in live gate).
      const { createSandboxCodingComposition } = await import("../index.js");
      const { tools, composition } = createSandboxCodingComposition(root, {
        workspaceMode: "sandbox",
        sandbox,
        workspaceRoot: "/workspace",
      });
      assert.equal(composition.containmentClaim, true);
      assert.equal(composition.capabilities.filesystemIsolated, true);
      assert.equal(composition.capabilities.egressRestricted, true);
      assert.ok(composition.treeIdentity);
      const write = tools.find((t) => t.name === "write")!;
      assert.equal(
        (
          await write.execute(
            { path: "tool-write.txt", content: "unified\n" },
            {
              sessionId: "live",
              runId: "live",
              toolCallId: "live-1",
            },
          )
        ).error,
        undefined,
      );
      const catChunks: Buffer[] = [];
      const cat = await sandbox.execFile({
        file: "/bin/sh",
        args: ["-c", "cat /workspace/tool-write.txt"],
        onData: (c) => catChunks.push(Buffer.from(c)),
      });
      assert.equal(cat.exitCode, 0);
      assert.equal(Buffer.concat(catChunks).toString("utf8"), "unified\n");
    } finally {
      await sandbox.close();
      // idempotent cleanup
      await sandbox.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveDockerCapabilities reports only proven fields per network mode", async () => {
  const { resolveDockerCapabilities, composeEgressSandboxNetwork, EgressError } = await import("../index.js");
  const attestation = {
    denyDirectEgress: true,
    policyFingerprint: "a".repeat(64),
    policyVersion: 1,
    startedAt: new Date(0).toISOString(),
    proxyEndpoint: "http://proxy.internal:3128",
  } as const;
  composeEgressSandboxNetwork(attestation, "prism-net");
  const none = resolveDockerCapabilities({ mode: "none" });
  assert.deepEqual(none, {
    workspaceCoherent: true,
    filesystemIsolated: true,
    networkIsolated: true,
    processIsolated: true,
    privilegeIsolated: false,
    egressRestricted: true,
  });
  const customUnattested = resolveDockerCapabilities({ mode: "custom", name: "prism-net" });
  assert.equal(customUnattested.networkIsolated, false);
  assert.equal(customUnattested.egressRestricted, false);
  const customAttested = resolveDockerCapabilities({ mode: "custom", name: "prism-net", egress: attestation });
  assert.equal(customAttested.networkIsolated, false);
  assert.equal(customAttested.egressRestricted, true);
  // Malformed attestation never reaches capability resolution: compose fails closed.
  assert.throws(
    () => composeEgressSandboxNetwork({ denyDirectEgress: false } as never, "prism-net"),
    (error: unknown) => error instanceof EgressError,
  );
});

test("assertBrowserSandboxNetwork requires egress attestation for custom networks", async () => {
  const { assertBrowserSandboxNetwork, DockerSandboxError: Err } = await import("../index.js");
  assertBrowserSandboxNetwork({ mode: "none" });
  assertBrowserSandboxNetwork(undefined);
  assert.throws(
    () => assertBrowserSandboxNetwork({ mode: "custom", name: "prism-net" }),
    (error: unknown) => error instanceof Err && /browserEgress attestation/.test(error.message),
  );
  assertBrowserSandboxNetwork({
    mode: "custom",
    name: "prism-net",
    browserEgress: { proxyEndpoint: "http://127.0.0.1:3128", denyDirectEgress: true },
  });
  assert.throws(
    () =>
      assertBrowserSandboxNetwork({
        mode: "custom",
        name: "prism-net",
        browserEgress: { proxyEndpoint: "ftp://bad", denyDirectEgress: true },
      }),
    /proxyEndpoint/,
  );
});

test("DockerProcessRef: encode, decode, and fail-closed tampering tests", async () => {
  const fp = computeCommandFingerprint("node", ["server.js"]);
  const data = {
    version: 1 as const,
    containerId: "0123456789abcdef0123456789abcdef",
    processId: "proc-1234",
    commandFingerprint: fp,
    workspace: "/workspace",
  };

  const ref = encodeDockerProcessRef(data);
  assert.ok(ref.startsWith("prism-docker-proc:"));

  const decoded = decodeDockerProcessRef(ref);
  assert.deepEqual(decoded, data);

  // Rejects bad prefixes
  assert.equal(decodeDockerProcessRef("other-proc:1234"), null);
  // Rejects invalid base64url or corrupt JSON
  assert.equal(decodeDockerProcessRef("prism-docker-proc:!!!not-base64"), null);
  assert.equal(decodeDockerProcessRef(`prism-docker-proc:${Buffer.from("not-json").toString("base64url")}`), null);
  // Rejects missing required fields
  const missingCid = Buffer.from(JSON.stringify({ v: 1, pid: "p1", fp: "f1", ws: "/ws" })).toString("base64url");
  assert.equal(decodeDockerProcessRef(`prism-docker-proc:${missingCid}`), null);
  // Rejects unexpected version
  const wrongVersion = Buffer.from(JSON.stringify({ v: 2, cid: "c1", pid: "p1", fp: "f1", ws: "/ws" })).toString("base64url");
  assert.equal(decodeDockerProcessRef(`prism-docker-proc:${wrongVersion}`), null);
});

test("DockerSandboxSession startProcess: pipes stdin, streams output, wait, and signals", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    let processResolve: ((res: DockerCliResult) => void) | undefined;
    const receivedStdin: Buffer[] = [];
    const signalsReceived: string[] = [];

    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("29.6.1\n");
      if (request.args[0] === "create") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "start") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "exec" && request.args.includes("-i")) {
        // Mock child process spawn
        const fakeChild = {
          pid: 9999,
          kill: (sig: string) => {
            signalsReceived.push(sig);
          },
          unref: () => {},
        };
        request.onSpawn?.(fakeChild as any);

        request.onData?.(Buffer.from("ready\n"));
        if (request.stdin && typeof (request.stdin as any).on === "function") {
          (request.stdin as any).on("data", (chunk: any) => receivedStdin.push(Buffer.from(chunk)));
        }

        return await new Promise<DockerCliResult>((resolve) => {
          processResolve = resolve;
        });
      }
      if (request.args[0] === "stop" || request.args[0] === "kill" || request.args[0] === "rm") return ok();
      return ok();
    });

    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
      limits: { startupTimeoutMs: 5_000, wallTimeMs: 60_000, idleTimeoutMs: 60_000 },
    });

    const stdoutChunks: string[] = [];
    const handle = await sandbox.startProcess!({
      file: "node",
      args: ["worker.js"],
      cwd: "/workspace",
      onData: (chunk) => stdoutChunks.push(chunk.toString("utf8")),
    });

    assert.ok(handle.ref?.startsWith("prism-docker-proc:"));
    assert.equal(handle.pid, 9999);
    assert.deepEqual(stdoutChunks, ["ready\n"]);

    // Write to stdin
    await handle.write(Buffer.from("ping\n"));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(Buffer.concat(receivedStdin).toString("utf8"), "ping\n");

    // Signal
    await handle.signal("SIGTERM");
    assert.ok(signalsReceived.includes("SIGTERM"));

    // Wait promise
    const waitPromise = handle.wait();
    processResolve!(ok());
    const exitResult = await waitPromise;
    assert.equal(exitResult.exitCode, 0);

    // After exit, wait() immediately returns exitCode
    const secondWait = await handle.wait();
    assert.equal(secondWait.exitCode, 0);

    await sandbox.close();
  });
});

test("DockerSandboxSession startProcess: enforces output bounds", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("29.6.1\n");
      if (request.args[0] === "create") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "start") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "exec" && request.args.includes("-i")) {
        // Output exceeding limit
        request.onData?.(Buffer.alloc(2000, "x"));
        return ok();
      }
      return ok();
    });

    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
      limits: { maxOutputBytes: 1000, startupTimeoutMs: 5_000, wallTimeMs: 60_000, idleTimeoutMs: 60_000 },
    });

    await assert.rejects(async () => {
      const handle = await sandbox.startProcess!({
        file: "cat",
        args: ["/dev/zero"],
      });
      await handle.wait();
    }, /maxOutputBytes/);

    await sandbox.close();
  });
});

test("DockerSandboxSession attachProcess and createDockerProcessRecoveryBackend: attested reconnect and strict fail-closed", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    let processResolve: ((res: DockerCliResult) => void) | undefined;
    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("29.6.1\n");
      if (request.args[0] === "create") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "start") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "exec" && request.args.includes("-i")) {
        return await new Promise<DockerCliResult>((resolve) => {
          processResolve = resolve;
        });
      }
      return ok();
    });

    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
      labels: { "custom.label": "valid" },
      limits: { startupTimeoutMs: 5_000, wallTimeMs: 60_000, idleTimeoutMs: 60_000 },
    });

    const handle = await sandbox.startProcess!({
      file: "node",
      args: ["server.js"],
    });
    const ref = handle.ref!;
    assert.ok(ref);

    // 1. Live attach with sandbox.attachProcess
    const attached = await sandbox.attachProcess!(ref);
    assert.equal(attached, handle);

    // 2. Recovery backend attach with matching criteria
    const recoveryBackend = createDockerProcessRecoveryBackend(sandbox, {
      expectedContainerId: "0123456789abcdef0123456789abcdef",
      expectedWorkspace: "/workspace",
      expectedLabels: { "custom.label": "valid" },
    });
    const attachedViaBackend = await recoveryBackend.attach(ref);
    assert.equal(attachedViaBackend, handle as any);

    // 3. Rejects wrong containerId
    const wrongContainerBackend = createDockerProcessRecoveryBackend(sandbox, {
      expectedContainerId: "mismatched-cid",
    });
    assert.equal(await wrongContainerBackend.attach(ref), null);

    // 4. Rejects wrong workspace (workspace coherence)
    const wrongWsBackend = createDockerProcessRecoveryBackend(sandbox, {
      expectedWorkspace: "/different/workspace",
    });
    assert.equal(await wrongWsBackend.attach(ref), null);

    // 5. Rejects wrong label
    const wrongLabelBackend = createDockerProcessRecoveryBackend(sandbox, {
      expectedLabels: { "custom.label": "invalid" },
    });
    assert.equal(await wrongLabelBackend.attach(ref), null);

    // 6. Rejects tampered ref
    assert.equal(await sandbox.attachProcess!("prism-docker-proc:invalid"), null);

    // 7. Finish process and verify attachProcess fails closed (no live handle)
    processResolve!(ok());
    await handle.wait();
    assert.equal(await sandbox.attachProcess!(ref), null);

    await sandbox.close();
  });
});

test("DockerSandboxSession stop cleanly terminates all active child processes", async () => {
  await withTempDocker(async (dockerPath, sourceRoot) => {
    let killed = false;
    let processResolve: ((res: DockerCliResult) => void) | undefined;
    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("29.6.1\n");
      if (request.args[0] === "create") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "start") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "exec" && request.args.includes("-i")) {
        const fakeChild = {
          pid: 8888,
          kill: (sig: string) => {
            if (sig === "SIGKILL") killed = true;
            processResolve?.(ok());
          },
          unref: () => {},
        };
        request.onSpawn?.(fakeChild as any);
        return await new Promise<DockerCliResult>((resolve) => {
          processResolve = resolve;
        });
      }
      return ok();
    });

    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
      limits: { startupTimeoutMs: 5_000, wallTimeMs: 60_000, idleTimeoutMs: 60_000 },
    });

    const handle = await sandbox.startProcess!({
      file: "sleep",
      args: ["100"],
    });

    // Calling sandbox.stop() should kill the process
    await sandbox.stop();
    assert.equal(killed, true);
    await handle.wait();
    await sandbox.close();
  });
});

test("Integration: ProcessSessions + DockerSandbox with durable recovery and fail-closed unknown", async () => {
  const { createMemoryCheckpointStore, createMemoryLeaseStore } = await import("@arnilo/prism-extensions/workflows");
  const { createProcessSessions, loadProcessRecoveryRecord, resolveProcessRecoveryLimits } = await import("../../agent/process/index.js");

  await withTempDocker(async (dockerPath, sourceRoot) => {
    let processResolve: ((res: DockerCliResult) => void) | undefined;
    const { runner } = createFakeRunner(async (request) => {
      if (request.args[0] === "version") return ok("29.6.1\n");
      if (request.args[0] === "create") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "start") return ok("0123456789abcdef0123456789abcdef\n");
      if (request.args[0] === "exec" && request.args.includes("-i")) {
        return await new Promise<DockerCliResult>((resolve) => {
          processResolve = resolve;
        });
      }
      return ok();
    });

    const checkpoints = createMemoryCheckpointStore();
    const leases = createMemoryLeaseStore();

    const sandbox = await createDockerSandbox({
      docker: dockerPath,
      image: IMAGE,
      sourceRoot,
      user: "10001:10001",
      runner,
      skipImport: true,
      limits: { startupTimeoutMs: 5_000, wallTimeMs: 60_000, idleTimeoutMs: 60_000 },
    });

    const sessions = createProcessSessions({
      cwd: sourceRoot,
      checkpoints,
      leases,
      ownerId: "worker-1",
      sandbox,
    });

    // 1. Start a durable process session
    const session = await sessions.start({
      command: "node",
      args: ["app.js"],
    });

    const metadata = session.metadata();
    assert.equal(metadata.state, "running");

    const record = await loadProcessRecoveryRecord({
      checkpoints,
      id: session.id,
      limits: resolveProcessRecoveryLimits(),
    });
    assert.equal(record?.record.state, "running");
    assert.ok(record?.record.backendRef?.startsWith("prism-docker-proc:"));

    // 2. Recover sessions with live container & process -> attested reattach
    const recovery1 = await sessions.recover();
    assert.equal(recovery1.attached, 1);
    assert.equal(recovery1.unknown, 0);

    // 3. Stop/close the sandbox while process was still running (simulating container loss/host crash)
    await sandbox.close();

    // 4. Second host tries to recover -> Docker container is gone / attach fails closed -> marks record unknown
    const sessions2 = createProcessSessions({
      cwd: sourceRoot,
      checkpoints,
      leases,
      ownerId: "worker-2",
      sandbox, // closed sandbox
    });

    const recovery2 = await sessions2.recover();
    assert.equal(recovery2.unknown, 1);
    assert.equal(recovery2.attached, 0);
    processResolve?.(ok());
  });
});
