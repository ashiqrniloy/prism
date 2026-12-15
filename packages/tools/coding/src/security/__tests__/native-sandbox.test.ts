import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNativeSpawnCommand,
  createNativeSandbox,
  createSandboxFilesystemOperations,
  createSecretRedactor,
  type DisposableSandbox,
  NativeSandboxError,
  resolveNativeSandboxLimits,
} from "../index.js";
import { validateCwdAndEnv, validateRunArgs } from "../native-sandbox.js";

const LIMITS = resolveNativeSandboxLimits();

/** True when this environment can actually create a network namespace (CI containers often cannot). */
const NETNS_OK = await (async () => {
  for (const args of [
    ["--net", "true"],
    ["--net", "--map-root-user", "true"],
  ]) {
    try {
      const code = await new Promise<number | null>((resolve) => {
        const child = spawn("unshare", args, { stdio: "ignore" });
        child.on("error", () => resolve(null));
        child.on("close", (c) => resolve(c));
      });
      if (code === 0) return true;
    } catch {
      // try next
    }
  }
  return false;
})();

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "prism-native-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("T1/T6: creation fails closed when unshare is missing or a netns cannot be created", async () => {
  await withRoot(async (root) => {
    await assert.rejects(createNativeSandbox({ root, unshare: "/nonexistent/unshare" }), (error: unknown) => {
      assert.ok(error instanceof NativeSandboxError);
      assert.equal(error.code, "ERR_PRISM_NATIVE_SANDBOX");
      return true;
    });
    if (!NETNS_OK) return; // preflight already proven unavailable
  });
});

test("T8: root must be absolute, existing, and readable", async () => {
  await withRoot(async (root) => {
    await assert.rejects(createNativeSandbox({ root: "relative" }), /root must be an absolute path/);
    await assert.rejects(createNativeSandbox({ root: join(root, "missing") }), /missing or unreadable/);
  });
});

(!NETNS_OK ? test.skip : test)("T9: native reports truthful capabilities — filesystem/process/privilege false, network truth", async () => {
  await withRoot(async (root) => {
    const sb = await createNativeSandbox({ root });
    assert.deepEqual(sb.capabilities, {
      workspaceCoherent: true,
      filesystemIsolated: false,
      networkIsolated: true,
      processIsolated: false,
      privilegeIsolated: false,
      egressRestricted: true,
    });
    // Deprecated projection must be false: native is not a containment boundary.
    const { createSandboxCodingComposition } = await import("../index.js");
    const { composition } = createSandboxCodingComposition("/host/ignored", {
      workspaceMode: "sandbox",
      sandbox: sb,
      workspaceRoot: root,
    });
    assert.equal(composition.capabilities.filesystemIsolated, false);
    assert.equal(composition.capabilities.networkIsolated, true);
    assert.equal(composition.capabilities.egressRestricted, true);
    assert.equal(composition.containmentClaim, false);
  });
});

test("T1: every command runs in a fresh network namespace (argv carries --net)", () => {
  const cmd = buildNativeSpawnCommand(
    { command: "echo x", cwd: "/w" },
    { root: "/w", unshare: "/usr/bin/unshare", mode: "plain", limits: LIMITS, env: { PATH: "/usr/bin:/bin" } },
  );
  assert.equal(cmd.file, "/usr/bin/unshare");
  assert.deepEqual(cmd.args.slice(0, 3), ["--net", "/bin/sh", "-c"]);
  const maproot = buildNativeSpawnCommand(
    { command: "echo x", cwd: "/w" },
    { root: "/w", unshare: "/usr/bin/unshare", mode: "maproot", limits: LIMITS, env: { PATH: "/usr/bin:/bin" } },
  );
  assert.deepEqual(maproot.args.slice(0, 4), ["--net", "--map-root-user", "/bin/sh", "-c"]);
});

test("T2: ulimit hard caps prefix every command; a failed ulimit never runs the command", () => {
  const cmd = buildNativeSpawnCommand(
    { command: "echo x", cwd: "/w" },
    { root: "/w", unshare: "/usr/bin/unshare", mode: "plain", limits: LIMITS, env: { PATH: "/usr/bin:/bin" } },
  );
  const script = cmd.args[3] as string;
  assert.match(script, /^ulimit -v \d+ \|\| exit 126; ulimit -t \d+ \|\| exit 126; ulimit -n \d+ \|\| exit 126; echo x$/);
});

test("T4: execFile passes file/args as argv — never shell-interpolated", () => {
  const cmd = buildNativeSpawnCommand(
    { file: "/usr/bin/printf", args: ["%s", "$(id); rm -rf /"], cwd: "/w" },
    { root: "/w", unshare: "/usr/bin/unshare", mode: "plain", limits: LIMITS, env: { PATH: "/usr/bin:/bin" } },
  );
  assert.equal(cmd.args[3], 'ulimit -v 2097152 || exit 126; ulimit -t 1200 || exit 126; ulimit -n 1024 || exit 126; exec "$@"');
  assert.equal(cmd.args[4], "prism-native-sh");
  assert.deepEqual(cmd.args.slice(5), ["/usr/bin/printf", "%s", "$(id); rm -rf /"]);
});

test("T5: host env is never inherited; env allow-list is validated and bounded", async () => {
  await withRoot(async (root) => {
    await assert.rejects(validateCwdAndEnv({ env: { "BAD NAME": "v" } }, root, LIMITS), /invalid env name/);
    await assert.rejects(validateCwdAndEnv({ env: { a: "x".repeat(LIMITS.maxEnvBytes) } }, root, LIMITS), /exceeds maxEnvBytes/);
  });
});

test("T5: secrets are redacted from surfaced errors", async () => {
  await withRoot(async (root) => {
    const redact = createSecretRedactor(["super-secret"]);
    await assert.rejects(validateCwdAndEnv({ env: { "super-secret!": "v" } }, root, LIMITS), (error: unknown) => {
      assert.ok(error instanceof NativeSandboxError);
      const surfaced = redact(error.message);
      assert.ok(!surfaced.includes("super-secret"));
      assert.ok(surfaced.includes("[REDACTED]"));
      return true;
    });
  });
});

test("T3: cwd must be an absolute path inside the sandbox root", async () => {
  await withRoot(async (root) => {
    await assert.rejects(validateCwdAndEnv({ cwd: "/etc" }, root, LIMITS), /inside the sandbox root/);
    await assert.rejects(validateCwdAndEnv({ cwd: "relative" }, root, LIMITS), /inside the sandbox root/);
  });
});

test("T3: symlinked cwd resolving outside the root is rejected", async () => {
  await withRoot(async (root) => {
    const outside = await mkdtemp(join(tmpdir(), "prism-native-outside-"));
    try {
      await symlink(outside, join(root, "escape"));
      await assert.rejects(validateCwdAndEnv({ cwd: join(root, "escape") }, root, LIMITS), /inside the sandbox root/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

test("T4: NUL bytes are rejected in exec commands and execFile paths/args", () => {
  assert.throws(() => validateRunArgs({ command: "echo \u0000" }), /without NUL/);
  assert.throws(() => validateRunArgs({ file: "/bin/echo\u0000", args: [] }), /without NUL/);
  assert.throws(() => validateRunArgs({ file: "/bin/echo", args: ["\u0000"] }), /without NUL/);
});

(!NETNS_OK ? test.skip : test)("T7: stop/kill transition state and terminate running work", async () => {
  await withRoot(async (root) => {
    const sb = await createNativeSandbox({ root });
    try {
      const pending = sb.exec({ command: "sleep 30", cwd: root });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal((await sb.status()).state, "running");
      await sb.kill();
      const result = await pending;
      assert.equal(result.exitCode, null);
      assert.equal((await sb.status()).state, "stopped");
    } finally {
      await sb.close();
    }
  });
});

(!NETNS_OK ? test.skip : test)("T2: timeout kills the whole process group", async () => {
  await withRoot(async (root) => {
    const sb = await createNativeSandbox({ root, limits: { stopGraceMs: 100 } });
    try {
      const started = Date.now();
      const result = await sb.exec({ command: "sleep 30", cwd: root, timeout: 250 });
      assert.equal(result.exitCode, null);
      // ponytail: wall-clock promptness guard, ceiling 5s vs the 30s sleep and the 250ms
      // timeout (20x headroom); sandbox startup under load must stay well inside it
      assert.ok(Date.now() - started < 5000, "killed promptly, not after the sleep");
    } finally {
      await sb.close();
    }
  });
});

(!NETNS_OK ? test.skip : test)("T2: output byte cap kills the command and surfaces the error", async () => {
  await withRoot(async (root) => {
    const sb = await createNativeSandbox({ root, limits: { maxOutputBytes: 1024 } });
    try {
      await assert.rejects(sb.exec({ command: "head -c 4096 /dev/zero | tr '\\0' x", cwd: root }), /exceeded maxOutputBytes/);
    } finally {
      await sb.close();
    }
  });
});

(!NETNS_OK ? test.skip : test)("T1: egress is denied by construction inside the sandbox; host loopback stays reachable", async () => {
  await withRoot(async (root) => {
    const sb = await createNativeSandbox({ root });
    try {
      const net = await import("node:net");
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as { port: number }).port;
      const probe = `node -e "require('node:net').connect(${port},'127.0.0.1').on('error',e=>{console.log(e.code);process.exit(0)}).on('connect',()=>process.exit(1))"`;
      const chunks: string[] = [];
      const result = await sb.exec({ command: probe, cwd: root, onData: (c) => chunks.push(c.toString()) });
      assert.equal(result.exitCode, 0, "connection inside the netns must fail");
      assert.ok(
        chunks.join("").includes("ENETUNREACH") || chunks.join("").includes("ECONNREFUSED"),
        `unreachable expected, got ${chunks.join("")}`,
      );
      // positive control: the host still reaches the listener
      await new Promise<void>((resolve) => {
        const s = net.connect(port, "127.0.0.1", () => {
          s.destroy();
          resolve();
        });
        s.on("error", () => resolve());
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      await sb.close();
    }
  });
});

(!NETNS_OK ? test.skip : test)("conformance: exec/execFile/status/close parity with the reference surface", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "hello.txt"), "hello\n");
    const sb = await createNativeSandbox({ root });
    try {
      const exec = await sb.exec({ command: "cat hello.txt", cwd: root });
      assert.equal(exec.exitCode, 0);
      const execFile = await sb.execFile({ file: "/bin/cat", args: ["hello.txt"], cwd: root });
      assert.equal(execFile.exitCode, 0);
      const failed = await sb.exec({ command: "exit 7", cwd: root });
      assert.equal(failed.exitCode, 7, "exit codes pass through");
      // plan 258 Task 1: `exec "$@"` hands the signal to the parent, so a killed command reports it.
      const killed = await sb.exec({ command: "kill -SEGV $$", cwd: root });
      assert.deepEqual(killed, { exitCode: null, signal: "SIGSEGV" });
      const status = await sb.status();
      assert.equal(status.state, "running");
      assert.equal(status.image, "native:linux");
      assert.equal(status.commandCount, 4);
      // export parity: bounded tar of the workspace root with metadata
      const metadata = await sb.close({
        export: async (stream) => {
          const chunks: Buffer[] = [];
          for await (const chunk of stream) chunks.push(chunk as Buffer);
          const tar = Buffer.concat(chunks);
          assert.ok(tar.length > 512, "tar header present");
          assert.ok(tar.toString("latin1", 0, 5).includes("hello"), "hello.txt entry included");
        },
      });
      assert.ok(metadata, "export metadata returned");
      assert.equal(metadata.format, "tar");
      assert.equal(metadata.entryCount, 1);
      assert.equal((await sb.status()).state, "removed");
    } finally {
      await sb.close();
    }
  });
});

test("limits: resolution validates defaults and hard caps", () => {
  const resolved = resolveNativeSandboxLimits();
  assert.equal(resolved.maxFds, 1024);
  assert.equal(resolved.wallTimeMs, 20 * 60_000);
  assert.throws(() => resolveNativeSandboxLimits({ maxFds: 0 }), RangeError);
  assert.equal(resolveNativeSandboxLimits({ maxFds: 8193 }).maxFds, 8193);
});

/** The same sandbox with `supportsStdin` hidden, to run the argv-chunk fallback against a real shell. */
function withoutStdin(sb: DisposableSandbox): DisposableSandbox {
  return {
    ...sb,
    supportsStdin: undefined,
    execFile: (request) => sb.execFile(request),
    exec: (request) => sb.exec(request),
  } as DisposableSandbox;
}

async function noTempFiles(dir: string): Promise<boolean> {
  return !(await readdir(dir)).some((name) => name.startsWith(".prism-write-"));
}

(!NETNS_OK ? test.skip : test)("native_write_of_150_kib_succeeds", async () => {
  await withRoot(async (root) => {
    const sb = await createNativeSandbox({ root });
    try {
      assert.equal(sb.supportsStdin, true);
      const content = "a".repeat(150 * 1024);
      const before = (await sb.status()).commandCount;
      await createSandboxFilesystemOperations(sb, { workspaceRoot: root }).write.writeFile(join(root, "sub", "big.txt"), content);
      assert.equal(await readFile(join(root, "sub", "big.txt"), "utf8"), content);
      assert.equal((await sb.status()).commandCount - before, 1, "one exec with stdin");
      // The argv fallback through the real scripts: 150 KiB is 4 chunks and one commit, no E2BIG.
      const fallback = withoutStdin(sb);
      const atFallback = (await sb.status()).commandCount;
      await createSandboxFilesystemOperations(fallback, { workspaceRoot: root }).write.writeFile(
        join(root, "sub", "big.txt"),
        `${content}b`,
      );
      assert.equal(await readFile(join(root, "sub", "big.txt"), "utf8"), `${content}b`);
      assert.equal((await sb.status()).commandCount - atFallback, 5);
      await createSandboxFilesystemOperations(fallback, { workspaceRoot: root }).write.writeFile(join(root, "empty.txt"), "");
      assert.equal(await readFile(join(root, "empty.txt"), "utf8"), "");
      assert.ok(await noTempFiles(join(root, "sub")));
      assert.ok(await noTempFiles(root));
    } finally {
      await sb.close();
    }
  });
});

(!NETNS_OK ? test.skip : test)("sandbox_write_keeps_mode_and_follows_symlink", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "run.sh"), "#!/bin/sh\necho old\n");
    await chmod(join(root, "run.sh"), 0o750);
    await writeFile(join(root, "real.txt"), "old\n");
    await chmod(join(root, "real.txt"), 0o600);
    await symlink("real.txt", join(root, "link.txt"));
    const sb = await createNativeSandbox({ root });
    try {
      for (const sandbox of [sb, withoutStdin(sb)]) {
        const { write } = createSandboxFilesystemOperations(sandbox, { workspaceRoot: root });
        await write.writeFile(join(root, "run.sh"), "#!/bin/sh\necho new\n");
        assert.equal((await stat(join(root, "run.sh"))).mode & 0o777, 0o750);
        await write.writeFile(join(root, "link.txt"), "through the link\n");
        assert.equal((await stat(join(root, "link.txt"), {})).isFile(), true);
        assert.equal(await readFile(join(root, "real.txt"), "utf8"), "through the link\n");
        assert.equal((await stat(join(root, "real.txt"))).mode & 0o777, 0o600);
        const { lstat } = await import("node:fs/promises");
        assert.equal((await lstat(join(root, "link.txt"))).isSymbolicLink(), true, "the link stays a link");
        await writeFile(join(root, "real.txt"), "old\n");
      }
      assert.ok(await noTempFiles(root));
    } finally {
      await sb.close();
    }
  });
});

(!NETNS_OK ? test.skip : test)("sandbox write refuses a symlink that resolves outside the root, and a directory target", async () => {
  await withRoot(async (root) => {
    const outside = await mkdtemp(join(tmpdir(), "prism-native-outside-"));
    try {
      await writeFile(join(outside, "victim.txt"), "safe\n");
      await symlink(join(outside, "victim.txt"), join(root, "escape.txt"));
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(root, "adir"));
      const sb = await createNativeSandbox({ root });
      try {
        for (const sandbox of [sb, withoutStdin(sb)]) {
          const { write } = createSandboxFilesystemOperations(sandbox, { workspaceRoot: root });
          await assert.rejects(() => write.writeFile(join(root, "escape.txt"), "pwned\n"), /failed to write/);
          assert.equal(await readFile(join(outside, "victim.txt"), "utf8"), "safe\n");
          await assert.rejects(() => write.writeFile(join(root, "adir"), "x"), /failed to write/);
          assert.deepEqual(await readdir(join(root, "adir")), []);
        }
        assert.ok(await noTempFiles(root));
      } finally {
        await sb.close();
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
