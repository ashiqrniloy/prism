import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { runManifestCommand } from "../cli-manifest.js";
import { scopeDirs } from "../manifest/index.js";

const FIXTURE = resolve("src/__tests__/fixtures/manifest/hello-package");
const SECRET = "sk-live-0123456789abcdef";

function sink(): { stream: Writable; text: () => string } {
  let text = "";
  const stream = new Writable({
    write(chunk, _enc, done) {
      text += chunk.toString();
      done();
    },
  });
  return { stream, text: () => text };
}

/** A stdin that is not a terminal unless `tty` is set, so a test never depends on how it was launched. */
function input(lines: readonly string[] = [], tty = false): Readable & { isTTY?: boolean } {
  const stream = Readable.from(lines.map((text) => `${text}\n`)) as Readable & { isTTY?: boolean };
  if (tty) stream.isTTY = true;
  return stream;
}

async function run(argv: string[], cwd: string, home: string, stdin = input()): Promise<{ code: number; out: string; err: string }> {
  const out = sink();
  const err = sink();
  const previous = process.env.PRISM_HOME;
  process.env.PRISM_HOME = home;
  try {
    const code = await runManifestCommand(argv, { stdout: out.stream, stderr: err.stream, cwd, stdin });
    return { code, out: out.text(), err: err.text() };
  } finally {
    if (previous === undefined) delete process.env.PRISM_HOME;
    else process.env.PRISM_HOME = previous;
  }
}

async function project(): Promise<{ root: string; home: string }> {
  const base = await mkdtemp(join(tmpdir(), "prism-cli-manifest-"));
  const root = join(base, "project");
  const home = join(base, "home");
  await mkdir(root);
  await mkdir(home);
  return { root, home };
}

describe("prism manifest cli", () => {
  it("cli_add_prints_capabilities_then_records_entry", async () => {
    const { root, home } = await project();
    const result = await run(["add", `file:${FIXTURE}`, "--yes"], root, home);
    assert.equal(result.code, 0, result.err);
    const declared = result.out.indexOf("declares capabilities: host-ui");
    const added = result.out.indexOf("Added @acme/hello");
    assert.ok(declared >= 0 && added > declared, result.out);
    const manifest = JSON.parse(await readFile(scopeDirs({ scope: "project", root, home }).manifestPath, "utf8"));
    assert.equal(manifest.packages[0].name, "@acme/hello");
    assert.deepEqual(manifest.packages[0].capabilities, ["host-ui"]);

    const listed = await run(["list", "--json"], root, home);
    assert.equal(listed.code, 0, listed.err);
    assert.equal(JSON.parse(listed.out).packages[0].name, "@acme/hello");
    assert.equal((await run(["disable", "@acme/hello"], root, home)).code, 0);
    assert.match((await run(["list"], root, home)).out, /@acme\/hello \^1\.2\.3 \[project\] disabled/);
    assert.equal((await run(["remove", "@acme/hello"], root, home)).code, 0);
    assert.match((await run(["list"], root, home)).out, /No packages/);
  });

  it("cli_config_rejects_literal_secret_without_echoing_it", async () => {
    const { root, home } = await project();
    assert.equal((await run(["add", `file:${FIXTURE}`, "--yes"], root, home)).code, 0);
    const path = scopeDirs({ scope: "project", root, home }).manifestPath;
    const before = await readFile(path, "utf8");

    const refused = await run(["config", "@acme/hello", `apiKey=${SECRET}`, "--trust-project"], root, home);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /apiKey/);
    assert.match(refused.err, /env:/);
    assert.match(refused.err, /keyring:/);
    assert.equal(refused.err.includes(SECRET), false);
    assert.equal(refused.out.includes(SECRET), false);
    assert.equal(await readFile(path, "utf8"), before);

    assert.equal((await run(["config", "@acme/hello", "apiKey=env:HELLO_KEY", "greeting=hi", "--trust-project"], root, home)).code, 0);
    const after = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(after.packages[0].config, { apiKey: "env:HELLO_KEY", greeting: "hi" });
  });

  it("cli_exit_codes_distinguish_usage_and_manifest_errors", async () => {
    const { root, home } = await project();
    assert.equal((await run(["add"], root, home)).code, 2);
    assert.equal((await run(["add", "x", "--bogus"], root, home)).code, 2);
    assert.equal((await run(["add", "x", "--user", "--project"], root, home)).code, 2);
    assert.equal((await run(["slot", "not-a-slot", "x"], root, home)).code, 2);
    assert.equal((await run(["config", "@acme/hello"], root, home)).code, 2);
    const missing = await run(["enable", "@acme/missing"], root, home);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /package_missing/);
    assert.equal((await run(["verify"], root, home)).code, 0);
  });

  it("cli_list_and_verify_never_spawn_bun", async () => {
    const { root, home } = await project();
    assert.equal((await run(["add", `file:${FIXTURE}`, "--yes"], root, home)).code, 0);
    const { runManifestCommand } = await import("../cli-manifest.js");
    const bun = join(root, "no-such-bun");
    const out = sink();
    const err = sink();
    const base = { stdout: out.stream, stderr: err.stream, cwd: root, home, bun };
    assert.equal(await runManifestCommand(["list"], base), 0, err.text());
    assert.equal(await runManifestCommand(["verify"], base), 0, err.text());
    // Control: a command that does spawn bun fails on the bogus executable.
    assert.equal(await runManifestCommand(["remove", "@acme/hello"], base), 1);
    // A host that is not Bun fails closed before touching anything.
    assert.equal(await runManifestCommand(["list"], { ...base, isBun: false }), 1);
    assert.match(err.text(), /bun_required/);
  });

  it("cli_config_on_project_entry_needs_trust_project", async () => {
    const { root, home } = await project();
    assert.equal((await run(["add", `file:${FIXTURE}`, "--yes"], root, home)).code, 0);
    const path = scopeDirs({ scope: "project", root, home }).manifestPath;
    const before = await readFile(path, "utf8");
    const refused = await run(["config", "@acme/hello", "greeting=hi"], root, home);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /--trust-project/);
    assert.match(refused.err, /\(trust_required\)/);
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal((await run(["config", "@acme/hello", "greeting=hi", "--trust-project"], root, home)).code, 0);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).packages[0].config, { greeting: "hi" });
  });

  it("verify_remember_stores_trust_and_trust_commands_manage_it", async () => {
    const { root, home } = await project();
    assert.equal((await run(["add", `file:${FIXTURE}`, "--yes"], root, home)).code, 0);

    const untrusted = await run(["verify"], root, home);
    assert.equal(untrusted.code, 0, untrusted.err);
    assert.match(untrusted.out, /@acme\/hello \[project\] \(integrity only\)/);

    const remembered = await run(["verify", "--trust-project", "--remember"], root, home);
    assert.equal(remembered.code, 0, remembered.err);
    assert.match(remembered.out, /ok {4}@acme\/hello \[project\]/);
    assert.equal(remembered.out.includes("(integrity only)"), false);

    const listed = await run(["trust", "list"], root, home);
    assert.equal(listed.code, 0, listed.err);
    assert.match(listed.out, /sha256-[0-9a-f]{64}/);
    assert.equal(listed.out.includes(await realpath(root)), true);

    // A remembered digest answers without --trust-project.
    const reused = await run(["verify", "--remember"], root, home);
    assert.equal(reused.code, 0, reused.err);
    assert.match(reused.out, /ok {4}@acme\/hello \[project\]/);
    assert.equal(reused.out.includes("(integrity only)"), false);

    const forgotOne = await run(["trust", "forget", root], root, home);
    assert.equal(forgotOne.code, 0, forgotOne.err);
    assert.match(forgotOne.out, /Forgot project trust/);
    assert.match((await run(["trust", "list"], root, home)).out, /No remembered project trust/);

    const afterForget = await run(["verify", "--remember"], root, home);
    assert.equal(afterForget.code, 0, afterForget.err);
    assert.match(afterForget.out, /@acme\/hello \[project\] \(integrity only\)/);

    assert.equal((await run(["verify", "--trust-project", "--remember"], root, home)).code, 0);
    const forgotAll = await run(["trust", "forget"], root, home);
    assert.equal(forgotAll.code, 0, forgotAll.err);
    assert.match(forgotAll.out, /Forgot all project trust/);
    assert.match((await run(["trust", "list"], root, home)).out, /No remembered project trust/);

    assert.equal((await run(["trust", "bogus"], root, home)).code, 2);
  });

  it("add_without_tty_needs_yes", async () => {
    const { root, home } = await project();
    const refused = await run(["add", `file:${FIXTURE}`], root, home);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /--yes/);
    // Refused before anything ran: no managed directory, no manifest.
    assert.equal(existsSync(scopeDirs({ scope: "project", root, home }).packagesDir), false);
    assert.equal(existsSync(scopeDirs({ scope: "project", root, home }).manifestPath), false);
  });

  it("add_prompts_on_a_tty_and_a_no_rolls_back", async () => {
    const { root, home } = await project();
    const dirs = scopeDirs({ scope: "project", root, home });
    const declined = await run(["add", `file:${FIXTURE}`], root, home, input(["n"], true));
    assert.equal(declined.code, 1, declined.err);
    assert.match(declined.out, /Add @acme\/hello \^1\.2\.3 with capabilities: host-ui\? \[y\/N\]/);
    assert.match(declined.err, /declined/);
    assert.equal(existsSync(dirs.manifestPath), false);
    assert.deepEqual(JSON.parse(await readFile(join(dirs.packagesDir, "package.json"), "utf8")).dependencies ?? {}, {});

    // End of input is a no as well.
    assert.equal((await run(["add", `file:${FIXTURE}`], root, home, input([], true))).code, 1);
    assert.equal(existsSync(dirs.manifestPath), false);

    const accepted = await run(["add", `file:${FIXTURE}`], root, home, input(["y"], true));
    assert.equal(accepted.code, 0, accepted.err);
    assert.equal(JSON.parse(await readFile(dirs.manifestPath, "utf8")).packages[0].name, "@acme/hello");
  });

  it("init_and_providers_add_are_unknown_subcommands", async () => {
    const { root, home } = await project();
    for (const argv of [
      ["init", "app"],
      ["providers", "add", "x"],
    ]) {
      const result = await run(argv, root, home);
      assert.equal(result.code, 2, argv.join(" "));
      assert.equal((await readdir(root)).length, 0, "nothing is scaffolded");
      assert.equal(/prism init|providers add/.test(result.err), false, result.err);
    }
  });
});

describe("prism new package", () => {
  it("new_package_skeleton_passes_its_own_conformance_test", async () => {
    const { root, home } = await project();
    const created = await run(["new", "package", "@acme/prism-audit"], root, home);
    assert.equal(created.code, 0, created.err);
    const dir = join(root, "prism-audit");
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    assert.equal(pkg.name, "@acme/prism-audit");
    assert.deepEqual(pkg.exports, { ".": "./src/index.ts" });
    const source = await readFile(join(dir, "src", "index.ts"), "utf8");
    assert.match(source, /definePackage/);
    assert.match(source, /requires: \{ api: 2 \}/);
    assert.equal(source.includes("{{"), false);
    assert.match(await readFile(join(dir, "src", "__tests__", "package.test.ts"), "utf8"), /packageConformance/);

    // The generated test resolves the kernel through node_modules, as a real package would.
    await mkdir(join(dir, "node_modules", "@arnilo"), { recursive: true });
    await symlink(resolve("."), join(dir, "node_modules", "@arnilo", "prism"), "dir");
    const test = spawnSync(process.execPath, ["test"], { cwd: dir, encoding: "utf8" });
    assert.equal(test.status, 0, `${test.stdout}${test.stderr}`);

    const again = await run(["new", "package", "@acme/prism-audit"], root, home);
    assert.equal(again.code, 1);
    assert.equal((await run(["new", "package", "Bad Name"], root, home)).code, 2);
    assert.equal((await run(["new", "package", "x", "--dir", join(root, "elsewhere")], root, home)).code, 0);
    await writeFile(join(root, "elsewhere", "marker"), "");
  });

  it("new_provider_package_scaffolds_provider_skeleton", async () => {
    const { root, home } = await project();
    const created = await run(["new", "package", "--provider", "@acme/prism-provider-acme"], root, home);
    assert.equal(created.code, 0, created.err);
    const dir = join(root, "prism-provider-acme");
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    assert.equal(pkg.name, "@acme/prism-provider-acme");
    assert.deepEqual(pkg.exports, { ".": "./src/index.ts" });
    const source = await readFile(join(dir, "src", "index.ts"), "utf8");
    assert.match(source, /defineProviderPackage/);
    assert.match(source, /secretRefProperty/);
    assert.match(source, /ACME_DEFAULT_API_KEY_REF/);
    assert.equal(source.includes("{{"), false);

    const providerSource = await readFile(join(dir, "src", "provider.ts"), "utf8");
    assert.match(providerSource, /createRoutedProvider/);

    const modelsSource = await readFile(join(dir, "src", "models.ts"), "utf8");
    assert.match(modelsSource, /acmeModels/);

    assert.ok(existsSync(join(dir, "src", "__tests__", "wire", "README.md")));
    assert.ok(existsSync(join(dir, "src", "__tests__", "live.test.ts")));
  });
});

describe("prism new host", () => {
  it("new_host_unknown_shape_lists_shapes", async () => {
    const { root, home } = await project();
    const result = await run(["new", "host", "unknown", "demo"], root, home);
    assert.equal(result.code, 2);
    assert.match(result.err, /Shapes: cli, worker, server, slack/);
    assert.deepEqual(await readdir(root), []);
  });

  it("new_host_refuses_non_empty_dir", async () => {
    const { root, home } = await project();
    const existing = join(root, "README.md");
    await writeFile(existing, "keep me");
    const result = await run(["new", "host", "cli", "demo", "--dir", ".", "--no-install"], root, home);
    assert.equal(result.code, 1);
    assert.match(result.err, /is not empty/);
    assert.deepEqual(await readdir(root), ["README.md"]);
    assert.equal(await readFile(existing, "utf8"), "keep me");
  });

  it("new_host_no_install_runs_no_bun", async () => {
    const { root } = await project();
    const out = sink();
    const err = sink();
    const runtime = { cwd: root, stdout: out.stream, stderr: err.stream, isBun: false, bun: join(root, "missing-bun") };
    const args = ["new", "host", "worker", "@scope/demo"];
    assert.equal(await runManifestCommand(args, runtime), 1);
    assert.match(err.text(), /bun_required/);
    assert.deepEqual(await readdir(root), []);
    assert.equal(await runManifestCommand([...args, "--no-install"], runtime), 0, err.text());
    assert.equal(JSON.parse(await readFile(join(root, "demo", "package.json"), "utf8")).name, "@scope/demo");
    assert.match(out.text(), /bun test and bunx tsc --noEmit/);
    assert.equal(existsSync(join(root, "demo", "node_modules")), false);
  });

  it("new_host_adds_all_runtime_bundles_without_install_scripts", async () => {
    const { root, home } = await project();
    const bun = join(home, "fake-bun");
    await writeFile(bun, '#!/bin/sh\nprintf "%s\\n" "$@" > install-args\n', { mode: 0o700 });
    const err = sink();
    const code = await runManifestCommand(["new", "host", "cli", "demo"], {
      cwd: root,
      stdout: sink().stream,
      stderr: err.stream,
      bun,
    });
    assert.equal(code, 0, err.text());
    const target = join(root, "demo");
    const args = await readFile(join(target, "install-args"), "utf8");
    assert.deepEqual(args.trim().split("\n"), [
      "add",
      "--ignore-scripts",
      "@arnilo/prism",
      "@arnilo/prism-hosts",
      "@arnilo/prism-extensions",
    ]);
    assert.equal(JSON.parse(await readFile(join(target, "package.json"), "utf8")).dependencies, undefined);
  });
});
