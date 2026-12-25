import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "@arnilo/prism";
import { mockProvider, providerDone, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsCoding, {
  buildBubblewrapArgs,
  buildLandlockArgs,
  buildSeatbeltProfile,
  createLocalSandbox,
  type LocalSandboxProfile,
  selectCodingSandbox,
} from "../../index.js";

const profile: LocalSandboxProfile = {
  roots: ["/work"],
  cwd: "/work",
  tmp: "/tmp",
  readPaths: ["/skills"],
  writePaths: ["/cache"],
  network: "none",
};
test("bubblewrap_args_bind_roots_and_hide_home", () => {
  const args = buildBubblewrapArgs(profile, ["/bin/sh"]);
  assert.ok(args.includes("--unshare-all") && !args.includes("--share-net") && !args.includes(homedir()));
  assert.match(args.join(" "), /--bind \/work \/work --bind \/cache \/cache --ro-bind \/skills \/skills/);
  assert.ok(buildBubblewrapArgs({ ...profile, network: "host" }, []).includes("--share-net"));
});
test("seatbelt_profile_passes_paths_as_parameters", () => {
  const root = '/work")(allow default';
  const { params, profile: text } = buildSeatbeltProfile({ ...profile, roots: [root] });
  assert.ok(Object.values(params).includes(root));
  assert.doesNotMatch(text, /allow default|network|\/work/);
  assert.match(text, /deny default/);
});
test("landlock_args_have_no_best_effort", () => {
  const args = buildLandlockArgs(profile, ["sh"]);
  assert.ok(!args.includes("--best-effort") && !args.includes("--unrestricted-network"));
  assert.ok(buildLandlockArgs({ ...profile, network: "host" }, []).includes("--unrestricted-network"));
  assert.throws(() => buildLandlockArgs({ ...profile, roots: ["/a,/"] }, []), /comma/);
});

const dirs: string[] = [];
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "prism-isolation-"));
  dirs.push(home);
  const root = join(home, "work");
  await mkdir(root);
  return { home, root };
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const model = { provider: "mock", model: "m" };
test("missing_engine_withholds_shell_with_a_warning", async () => {
  const { root } = await fixture();
  const agent = await createAgent({
    model,
    packages: [toolsCoding({ root, sandbox: "local", local: { executable: join(root, "missing") } })],
  });
  try {
    assert.ok(
      agent
        .inspect()
        .statusNotes.some((n) => n.level === "warn" && /sandbox "local" unavailable: .*; shell is not registered/.test(n.message)),
    );
    assert.ok(!agent.tools.some((t) => t.name === "shell" || t.name === "shell_output"));
    assert.ok(agent.tools.some((t) => t.name === "read"));
  } finally {
    await agent.dispose();
  }
});
test("read_path_equal_to_home_fails_the_load_naming_the_field", async () => {
  const { root } = await fixture();
  await symlink(homedir(), join(root, "link"));
  for (const path of [homedir(), join(root, "link"), "/", "relative", `${root}/../work`, join(root, "missing")]) {
    await assert.rejects(
      createAgent({ model, packages: [toolsCoding({ root, sandbox: "local", local: { readPaths: [path] } })] }),
      /local.readPaths\[0\]/,
    );
  }
  await assert.rejects(createLocalSandbox({ root, writePaths: Array(65).fill(root) }), /writePaths\[64\]/);
});
const bwrap =
  process.platform === "linux" &&
  spawnSync("bwrap", ["--die-with-parent", "--unshare-all", "--ro-bind", "/", "/", "true"], { timeout: 5000 }).status === 0;
const linux = bwrap ? test : test.skip;
linux("local_capabilities_claim_filesystem_isolation", async () => {
  const { root } = await fixture();
  const sb = await createLocalSandbox({ root });
  try {
    assert.deepEqual(sb.capabilities, {
      workspaceCoherent: true,
      filesystemIsolated: true,
      networkIsolated: true,
      egressRestricted: true,
      processIsolated: true,
      privilegeIsolated: false,
    });
    const handle = await sb.startProcess!({ file: "/bin/sh", args: ["-c", 'read x; echo "$x" > bg'] });
    await sb.exec({ cwd: root, command: 'test "$HOME" = "$PWD" && test -z "$USER" && echo ok > fg' });
    assert.equal(await readFile(join(root, "fg"), "utf8"), "ok\n");
    await assert.rejects(handle.wait({ timeoutMs: 5 }), /timed out/);
    await handle.write(Buffer.from("hello\n"));
    assert.equal((await handle.wait()).exitCode, 0);
    assert.equal(await readFile(join(root, "bg"), "utf8"), "hello\n");
  } finally {
    await sb.close();
  }
});
linux("local_write_outside_roots_fails", async () => {
  const { home, root } = await fixture();
  const ro = join(home, "ro");
  await mkdir(ro);
  const sb = await createLocalSandbox({ root, readPaths: [ro] });
  try {
    assert.equal((await sb.exec({ command: `test -d ${ro}`, cwd: root })).exitCode, 0);
    assert.notEqual((await sb.exec({ command: `echo x > ${ro}/escape`, cwd: root })).exitCode, 0);
    assert.ok(!existsSync(join(ro, "escape")));
    await sb.exec({ command: `echo x > ${home}/sibling`, cwd: root });
    assert.ok(!existsSync(join(home, "sibling")));
  } finally {
    await sb.close();
  }
});
linux("local_cannot_read_ssh_dir", async () => {
  const { home, root } = await fixture();
  await mkdir(join(home, ".ssh"));
  await writeFile(join(home, ".ssh", "key"), "fixture");
  const sb = await createLocalSandbox({ root });
  try {
    assert.equal((await sb.exec({ cwd: root, command: `test ! -e ${home}/.ssh/key && ! ls ~/.ssh` })).exitCode, 0);
  } finally {
    await sb.close();
  }
});
linux("local rechecks grants and rejects a symlink replacement", async () => {
  const { root, home } = await fixture();
  const nested = join(root, "data");
  await mkdir(nested);
  const sb = await createLocalSandbox({ root, readPaths: [nested] });
  try {
    await rm(nested, { recursive: true });
    await symlink(home, nested);
    await assert.rejects(sb.exec({ command: "true", cwd: root }), /path changed/);
  } finally {
    await sb.close();
  }
});
linux("local_network_none_blocks_egress", async () => {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const { root } = await fixture();
    for (const network of ["host", "none"] as const) {
      const sb = await createLocalSandbox({ root, network, shell: "/bin/bash" });
      try {
        const result = await sb.exec({ cwd: root, command: `echo > /dev/tcp/127.0.0.1/${address.port}` });
        assert.equal(result.exitCode === 0, network === "host");
      } finally {
        await sb.close();
      }
    }
  } finally {
    server.close();
  }
});
linux("local_in_root_write_is_visible_to_read_tool", async () => {
  const { root, home } = await fixture();
  const skill = join(home, "skill");
  await mkdir(skill);
  const path = join(skill, "SKILL.md");
  await writeFile(path, "coherent");
  const provider = mockProvider(
    [
      [
        providerToolCall(toolCallContent("one", "shell", { command: `cat "${path}" > result && ! touch "${skill}/escape"` })),
        providerDone(),
      ],
      [providerToolCall(toolCallContent("two", "read", { path: "result" })), providerDone()],
      [providerToolCall(toolCallContent("three", "shell", { command: 'echo "$HOME" > bg', background: true })), providerDone()],
      [providerDone()],
    ],
    { id: "mock" },
  );
  const agent = await createAgent({
    model,
    skills: { add: [{ name: "demo", instructions: "Read the skill", path }] },
    ownership: { tenantId: "local" },
    principal: { kind: "user", id: "local" },
    packages: [provider, toolsCoding({ root, sandbox: "local", sandboxLimits: { maxCommands: 2 } })],
  });
  try {
    assert.ok(agent.tools.some((t) => t.name === "shell_output"));
    const session = await agent.session({ id: "sandbox", create: true });
    const events: string[] = [];
    for await (const event of session.stream("run")) if (event.type === "tool.completed") events.push(JSON.stringify(event));
    assert.ok(!existsSync(join(skill, "escape")));
    assert.match(events[1] ?? "", /coherent/);
    assert.match(events[2] ?? "", /Started process/);
    assert.equal((await readFile(join(root, "bg"), "utf8")).trim(), root);
  } finally {
    await agent.dispose();
  }
});
(process.platform === "darwin" ? test : test.skip)("seatbelt_engine_runs_on_macos", async () => {
  const { root, home } = await fixture();
  const selected = await selectCodingSandbox("local", { root, readOnly: false });
  try {
    assert.ok(selected.shellOperations);
    const command = `echo ok > result && ! (echo x > ${home}/escape)`;
    assert.equal((await selected.shellOperations.exec(command, root, { onData: () => {} })).exitCode, 0);
    assert.ok(!existsSync(join(home, "escape")));
  } finally {
    await selected.close?.();
  }
});
