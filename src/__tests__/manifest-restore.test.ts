import { afterEach, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { runManifestCommand } from "../cli-manifest.js";
import { hashPackageClosure, install, installedPackageDir, loadManifest, restore, scopeDirs, writeManifest } from "../manifest/index.js";

const fixture = new URL("./fixtures/manifest/hello-package/", import.meta.url);
const tempDirs: string[] = [];

async function project() {
  const root = await mkdtemp(join(tmpdir(), "prism-restore-"));
  tempDirs.push(root);
  return {
    root,
    home: join(root, "home"),
  };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

it("fresh_clone_restores_and_verifies_without_importing_or_running_scripts", async () => {
  const location = await project();
  const env = { ...process.env, BUN_TMPDIR: tmpdir(), BUN_INSTALL_CACHE_DIR: join(location.root, "cache") };
  const options = { ...location, scope: "project", env } as const;
  const dirs = scopeDirs(options);
  const source = join(location.root, "fixture");
  const imported = join(location.root, "imported");
  const scripted = join(location.root, "scripted");
  await cp(fixture, source, { recursive: true });
  const index = join(source, "src", "index.ts");
  await writeFile(
    index,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(imported)}, "imported");\n${await readFile(index, "utf8")}`,
  );
  const pkg = join(source, "package.json");
  const script = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(scripted)}, "ran");`;
  await writeFile(join(source, "postinstall.js"), script);
  await writeFile(pkg, JSON.stringify({ ...JSON.parse(await readFile(pkg, "utf8")), scripts: { postinstall: "bun postinstall.js" } }));
  const entry = await install(`file:${source}`, options);
  assert.equal(await readFile(join(dirs.packagesDir, ".gitignore"), "utf8"), "node_modules/\n");
  assert.ok(existsSync(imported));
  const lock = join(dirs.packagesDir, "bun.lock");
  const lockBefore = await readFile(lock, "utf8");
  await rm(imported);
  await rm(join(dirs.packagesDir, "node_modules"), { recursive: true });
  await rm(join(dirs.packagesDir, ".gitignore"));
  const trusted = { ...location, trustProject: () => true };
  await assert.rejects(loadManifest(trusted), { code: "package_missing", message: /prism install/ });
  assert.deepEqual(await restore({ ...options, offline: true }), [
    { name: entry.name, scope: "project", status: "restored", integrity: "ok" },
  ]);
  assert.equal(await readFile(lock, "utf8"), lockBefore);
  assert.equal(await readFile(join(dirs.packagesDir, ".gitignore"), "utf8"), "node_modules/\n");
  assert.ok(!existsSync(imported));
  assert.ok(!existsSync(scripted));
  assert.deepEqual(await restore(options), [{ name: entry.name, scope: "project", status: "present", integrity: "ok" }]);
  assert.equal((await loadManifest(trusted)).length, 1);
  assert.ok(existsSync(imported));
});

async function manifestOnly() {
  const location = await project();
  const options = { ...location, scope: "user" } as const;
  const dirs = scopeDirs(options);
  const name = "@acme/hello";
  const staged = join(location.root, "staged");
  const pkg = installedPackageDir(staged, name);
  await mkdir(dirname(pkg), { recursive: true });
  await cp(fixture, pkg, { recursive: true });
  const integrity = await hashPackageClosure(staged, name, "user");
  const entry = { name, version: "^1.2.3", integrity, capabilities: [] };
  const bun = join(location.root, "fake-bun");
  // Keep the runner offline and inspect the private Bun project through its working directory.
  await writeFile(
    bun,
    `#!${process.execPath}
import { cpSync, readFileSync, writeFileSync } from "node:fs";
writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));
const { dependencies } = JSON.parse(readFileSync("package.json", "utf8"));
if (JSON.stringify(dependencies) !== JSON.stringify({ "@acme/hello": "^1.2.3" })) process.exit(7);
cpSync(${JSON.stringify(join(staged, "node_modules"))}, "node_modules", { recursive: true });
if (!process.argv.includes("--frozen-lockfile")) writeFileSync("bun.lock", "lock");
`,
    { mode: 0o700 },
  );
  return { options: { ...options, bun }, dirs, entry, pkg };
}

it("manifest_only_restore_writes_lock_and_verifies_with_offline_flag", async () => {
  const { options, dirs, entry } = await manifestOnly();
  const sibling = { ...entry, name: `${entry.name}/tool`, enabled: false };
  await writeManifest(dirs, { version: 1, packages: [entry, sibling] });
  const manifest = await readFile(dirs.manifestPath, "utf8");
  assert.deepEqual(
    await restore({ ...options, offline: true }),
    [entry, sibling].map(({ name }) => ({
      name,
      scope: "user",
      status: "restored",
      integrity: "ok",
    })),
  );
  assert.deepEqual(JSON.parse(await readFile(join(dirs.packagesDir, "args.json"), "utf8")), [
    "install",
    "--ignore-scripts",
    "--backend=copyfile",
    "--save-text-lockfile",
    "--offline",
  ]);
  assert.equal(await readFile(join(dirs.packagesDir, "bun.lock"), "utf8"), "lock");
  assert.equal(await readFile(dirs.manifestPath, "utf8"), manifest);
});

it("resolved_newer_version_fails_integrity_with_update_hint_and_cli_lists_each_entry", async () => {
  const { options, dirs, entry, pkg } = await manifestOnly();
  const packageJson = join(pkg, "package.json");
  await writeFile(packageJson, JSON.stringify({ ...JSON.parse(await readFile(packageJson, "utf8")), version: "1.2.4" }));
  const newer = {
    ...entry,
    name: `${entry.name}/tool`,
    integrity: await hashPackageClosure(join(options.root, "staged"), entry.name, "user"),
  };
  await writeManifest(dirs, { version: 1, packages: [entry, newer] });
  const manifest = await readFile(dirs.manifestPath, "utf8");
  await assert.rejects(restore(options), { code: "integrity_mismatch", package: entry.name, message: /prism update @acme\/hello/ });

  let out = "";
  let err = "";
  const stdout = new Writable({
    write(chunk, _, done) {
      out += chunk.toString();
      done();
    },
  });
  const stderr = new Writable({
    write(chunk, _, done) {
      err += chunk.toString();
      done();
    },
  });
  const runtime = { cwd: options.root, home: options.home, bun: options.bun, stdout, stderr };
  assert.equal(await runManifestCommand(["install", "--user", "--offline"], runtime), 1);
  assert.match(out, /@acme\/hello\/tool \[user\] present \(integrity ok\)/);
  assert.match(err, /FAIL {2}@acme\/hello \[user\].*integrity_mismatch/);
  assert.equal(await readFile(dirs.manifestPath, "utf8"), manifest);
  assert.deepEqual(JSON.parse(await readFile(join(dirs.packagesDir, "args.json"), "utf8")), [
    "install",
    "--ignore-scripts",
    "--backend=copyfile",
    "--frozen-lockfile",
    "--offline",
  ]);
});

it("offline_restore_fails_for_an_uncached_registry_dependency", async () => {
  const location = await project();
  const options = { ...location, scope: "project", offline: true } as const;
  const dirs = scopeDirs(options);
  const name = "prism-restore-uncached-fixture";
  const entry = { name, version: "1.0.0", integrity: `sha512-${Buffer.alloc(64).toString("base64")}`, capabilities: [] };
  await writeManifest(dirs, { version: 1, packages: [entry] });
  const env = { ...process.env, BUN_TMPDIR: tmpdir(), BUN_INSTALL_CACHE_DIR: join(location.root, "empty-cache") };
  await assert.rejects(restore({ ...options, env }), { code: "install_failed", message: /offline mode|--offline/i });
  assert.ok(!existsSync(installedPackageDir(dirs.packagesDir, name)));
});
