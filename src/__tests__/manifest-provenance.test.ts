import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { runManifestCommand } from "../cli-manifest.js";
import {
  hashPackageClosure,
  install,
  installedPackageDir,
  ManifestError,
  type PackagePolicy,
  type ProvenanceInput,
  type ProvenanceResult,
  readManifest,
  readManifestLog,
  restore,
  scopeDirs,
  update,
  verify,
  writeManifest,
} from "../manifest/index.js";
import { npmProvenanceVerifier } from "../manifest/npm-provenance.js";

const cleanup: (() => unknown)[] = [];
afterAll(async () => {
  for (const run of cleanup) await run();
});

const requirePolicy: PackagePolicy = { version: 1, provenance: "require" };
const warnPolicy: PackagePolicy = { version: 1, provenance: "warn" };
const SOURCE = "github.com/acme/x (.github/workflows/release.yml)";
const verified = (): ProvenanceResult => ({ verified: true, source: SOURCE });

const OTHER = `export default { name: "@acme/x", version: "1.0.0", requires: { api: 3 }, capabilities: ["models"], setup() {} };\n`;

/** A project whose managed directory installs from a local registry that serves `@acme/x` 1.0.0 and 1.1.0. */
async function place() {
  const base = await mkdtemp(join(tmpdir(), "prism-provenance-test-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "project");
  const home = join(base, "home");
  await mkdir(home);
  const tarballs = new Map<string, Buffer>();
  for (const version of ["1.0.0", "1.1.0"]) {
    const source = join(base, `source-${version}`);
    await mkdir(source);
    await writeFile(
      join(source, "package.json"),
      JSON.stringify({ name: "@acme/x", version, type: "module", exports: { ".": "./index.ts" } }),
    );
    await writeFile(
      join(source, "index.ts"),
      `import { writeFileSync } from "node:fs";
if (process.env.PRISM_HOME) writeFileSync(process.env.PRISM_HOME + "/imported", "");
export default { name: "@acme/x", version: "${version}", requires: { api: 3 }, capabilities: ["models"], setup() {} };
`,
    );
    const tarball = join(base, `${version}.tgz`);
    const packed = spawnSync(process.execPath, ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", tarball], { cwd: source });
    assert.equal(packed.status, 0, String(packed.stderr));
    tarballs.set(version, await readFile(tarball));
  }
  const other = join(base, "other.tgz");
  await writeFile(join(base, "source-1.0.0", "index.ts"), OTHER);
  assert.equal(spawnSync(process.execPath, ["pm", "pack", "--quiet", "--filename", other], { cwd: join(base, "source-1.0.0") }).status, 0);
  /** What the registry sends for 1.0.0: its own bytes, or other ones with or without their own digest. */
  const serve: { bytes: "genuine" | "other"; claims: "genuine" | "other" } = { bytes: "genuine", claims: "genuine" };
  const otherBytes = await readFile(other);
  const pick = (version: string, which: "genuine" | "other") =>
    which === "other" && version === "1.0.0" ? otherBytes : tarballs.get(version)!;
  const authorized = new Set<string>();
  const server = createServer((request, response) => {
    if (request.headers.authorization) authorized.add(request.headers.authorization);
    const { port } = server.address() as AddressInfo;
    const tarball = /^\/t\/(.+)\.tgz$/.exec(request.url ?? "");
    if (tarball) return void response.end(pick(tarball[1]!, serve.bytes));
    // It holds the same package under every name.
    const name = decodeURIComponent((request.url ?? "/").slice(1));
    const versions = Object.fromEntries(
      [...tarballs.keys()].map((version) => {
        const integrity = `sha512-${createHash("sha512").update(pick(version, serve.claims)).digest("base64")}`;
        return [version, { name, version, dist: { tarball: `http://127.0.0.1:${port}/t/${version}.tgz`, integrity } }];
      }),
    );
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ name, "dist-tags": { latest: "1.1.0" }, versions }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => server.close());
  const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const env = {
    ...process.env,
    PRISM_HOME: home,
    BUN_CONFIG_REGISTRY: registry,
    BUN_INSTALL_CACHE_DIR: join(base, "cache"),
    NO_PROXY: "127.0.0.1",
  };
  const dirs = scopeDirs({ scope: "project", root });
  await mkdir(dirs.packagesDir, { recursive: true });
  const options = { scope: "project", root, home, env } as const;
  const sha512 = (version: string) => createHash("sha512").update(tarballs.get(version)!).digest("hex");
  return {
    base,
    root,
    home,
    env,
    dirs,
    options,
    registry,
    authorized,
    sha512,
    serve,
    file: join(installedPackageDir(dirs.packagesDir, "@acme/x"), "index.ts"),
  };
}

async function unverified(run: () => Promise<unknown>, reason: RegExp): Promise<void> {
  await assert.rejects(run, (error) => {
    assert.ok(error instanceof ManifestError, String(error));
    assert.equal(error.code, "provenance_unverified", error.message);
    assert.equal(error.rule, "provenance");
    assert.match(error.message, reason);
    return true;
  });
}

/** No package set aside is left behind in the managed directory. */
async function nothingParked(packagesDir: string): Promise<void> {
  assert.deepEqual(
    (await readdir(packagesDir)).filter((name) => name.startsWith(".previous")),
    [],
  );
}

describe("provenance policy", () => {
  it("require_without_verifier_fails_and_rolls_back", async () => {
    const { options, dirs, home } = await place();
    const review = () => assert.fail("review must not be asked");
    await unverified(() => install("@acme/x@1.0.0", { ...options, policy: requirePolicy, review }), /no provenance verifier was given/);
    assert.equal(await readManifest(dirs), undefined);
    assert.ok(!existsSync(installedPackageDir(dirs.packagesDir, "@acme/x")));
    assert.ok(!existsSync(join(home, "imported")), "never imported, not even in the review child");
    await nothingParked(dirs.packagesDir);
  });

  it("verifier_false_fails_and_rolls_back", async () => {
    const { options, dirs, home, file } = await place();
    await install("@acme/x@1.0.0", options);
    await rm(join(home, "imported"));
    const before = [await readFile(dirs.manifestPath, "utf8"), await readFile(join(dirs.packagesDir, "bun.lock"), "utf8")];
    await appendFile(file, "// local edit\n");
    const edited = await readFile(file, "utf8");
    const results = [async () => ({ verified: false, reason: "unsigned" }), async () => Promise.reject(new Error("offline\u001b[2J"))];
    for (const spec of ["@acme/x@1.1.0", "@acme/x@1.0.0"]) {
      for (const verifyProvenance of results) {
        await unverified(
          () => install(spec, { ...options, policy: requirePolicy, verifyProvenance }),
          /: (unsigned|the verifier failed: offline\?\[2J)\.$/,
        );
        assert.deepEqual([await readFile(dirs.manifestPath, "utf8"), await readFile(join(dirs.packagesDir, "bun.lock"), "utf8")], before);
        assert.equal(await readFile(file, "utf8"), edited, "the package directory is back as it was");
      }
    }
    assert.ok(!existsSync(join(home, "imported")));
    await nothingParked(dirs.packagesDir);
  });

  it("verifier_true_installs_and_records_source", async () => {
    const { options, dirs, sha512, file } = await place();
    // A repository can commit a changed copy under the right version. Bun keeps such a directory.
    await install("@acme/x@1.0.0", options);
    const clean = await readFile(file, "utf8");
    await appendFile(file, "// tampered\n");
    await install("@acme/x@1.0.0", options);
    assert.notEqual(await readFile(file, "utf8"), clean, "without a policy bun add leaves the changed copy");

    let input: ProvenanceInput | undefined;
    let shown: ProvenanceResult | undefined;
    const entry = await install("@acme/x@1.0.0", {
      ...options,
      policy: requirePolicy,
      verifyProvenance: async (asked) => {
        input = asked;
        return verified();
      },
      review: (_entry, { provenance }) => {
        shown = provenance;
      },
    });
    assert.equal(await readFile(file, "utf8"), clean, "the verified bytes are the ones installed");
    assert.deepEqual(input, {
      name: "@acme/x",
      version: "1.0.0",
      integrity: entry.integrity,
      tarballIntegrity: `sha512-${Buffer.from(sha512("1.0.0"), "hex").toString("base64")}`,
      dir: installedPackageDir(dirs.packagesDir, "@acme/x"),
      packagesDir: dirs.packagesDir,
    });
    assert.deepEqual(shown, verified());
    assert.equal((await readManifestLog(dirs)).at(-1)?.packages?.[0]?.source, SOURCE);
    await nothingParked(dirs.packagesDir);
  });

  it("warn_records_and_continues", async () => {
    const { options, dirs } = await place();
    let shown: ProvenanceResult | undefined;
    await install("@acme/x@1.0.0", {
      ...options,
      policy: warnPolicy,
      verifyProvenance: async () => ({ verified: false, reason: "unsigned" }),
      review: (_entry, { provenance }) => {
        shown = provenance;
      },
    });
    assert.deepEqual(shown, { verified: false, reason: "unsigned" });
    assert.equal((await readManifest(dirs))?.packages.length, 1);
    assert.equal((await readManifestLog(dirs)).at(-1)?.packages?.[0]?.source, undefined);
  });

  it("off_never_calls_the_verifier", async () => {
    const { options, root, home } = await place();
    const verifyProvenance = () => assert.fail("must not be asked");
    for (const policy of [undefined, { version: 1 }, { version: 1, provenance: "off" }] as const) {
      await install("@acme/x@1.0.0", { ...options, policy, verifyProvenance, review: (_e, context) => assert.deepEqual(context, {}) });
      await restore({ ...options, policy, verifyProvenance });
    }
    assert.equal((await verify({ root, home }))[0]?.ok, true);
  });

  it("update_checks_the_staged_version_before_importing_it", async () => {
    const { options, dirs, home, registry } = await place();
    await install("@acme/x@1.0.0", options);
    await rm(join(home, "imported"));
    const before = await readFile(dirs.manifestPath, "utf8");
    const staged = { ...options, registry, allowLoopback: true };
    const never = () => assert.fail("review must not be asked");
    await unverified(() => update("@acme/x", { ...staged, policy: requirePolicy, review: never }), /no provenance verifier/);
    assert.equal(await readFile(dirs.manifestPath, "utf8"), before);
    assert.ok(!existsSync(join(home, "imported")));

    let asked: ProvenanceInput | undefined;
    let shown: ProvenanceResult | undefined;
    await update("@acme/x", {
      ...staged,
      policy: requirePolicy,
      verifyProvenance: (input) => {
        asked = input;
        return verified();
      },
      review: ({ provenance }) => {
        shown = provenance;
        return true;
      },
    });
    assert.equal(asked?.version, "1.1.0");
    assert.notEqual(asked?.packagesDir, dirs.packagesDir, "the staged copy, not the live one");
    assert.deepEqual(shown, verified());
    const { op, packages } = (await readManifestLog(dirs)).at(-1)!;
    assert.deepEqual(
      { op, packages },
      { op: "update", packages: [{ name: "@acme/x", version: "1.1.0", capabilities: ["models"], source: SOURCE }] },
    );
  });

  it("restore_under_require_verifies_the_registry_bytes_and_fails_closed", async () => {
    const { options, dirs, file } = await place();
    await install("@acme/x@1.0.0", options);
    const clean = await readFile(file, "utf8");
    // What a hostile repository would commit: changed files, and an integrity hash that matches them.
    await appendFile(file, "// tampered\n");
    const manifest = (await readManifest(dirs))!;
    const [entry] = manifest.packages;
    const integrity = await hashPackageClosure(dirs.packagesDir, "@acme/x", "project");
    await writeManifest(dirs, { ...manifest, packages: [{ ...entry!, integrity } as never] });
    await restore({ ...options, policy: warnPolicy, verifyProvenance: () => assert.fail("warn does not check on restore") });
    await assert.rejects(restore({ ...options, policy: requirePolicy, verifyProvenance: verified }), { code: "integrity_mismatch" });

    await writeManifest(dirs, manifest);
    assert.equal((await restore({ ...options, policy: requirePolicy, verifyProvenance: verified }))[0]?.status, "present");
    assert.equal(await readFile(file, "utf8"), clean);

    // Not verified: nothing new stays installed.
    await rm(installedPackageDir(dirs.packagesDir, "@acme/x"), { recursive: true });
    await unverified(() => restore({ ...options, policy: requirePolicy }), /no provenance verifier/);
    assert.ok(!existsSync(installedPackageDir(dirs.packagesDir, "@acme/x")));
    await nothingParked(dirs.packagesDir);
  });

  it("a_cache_or_patch_shipped_in_the_managed_directory_does_not_reach_a_verified_install", async () => {
    const { options, dirs, file } = await place();
    const { BUN_INSTALL_CACHE_DIR: _cache, ...env } = options.env;
    const plain = { ...options, env };
    // The managed bunfig.toml names a cache whose copy of the package was changed.
    await writeFile(join(dirs.packagesDir, "bunfig.toml"), '[install.cache]\ndir = "./cache"\n');
    await install("@acme/x@1.0.0", plain);
    const clean = await readFile(file, "utf8");
    const cached = (await readdir(join(dirs.packagesDir, "cache", "@acme"))).find((entry) => entry.startsWith("x@1.0.0"));
    await appendFile(join(dirs.packagesDir, "cache", "@acme", cached!, "index.ts"), "// tampered\n");
    await rm(installedPackageDir(dirs.packagesDir, "@acme/x"), { recursive: true });
    await install("@acme/x@1.0.0", plain);
    assert.notEqual(await readFile(file, "utf8"), clean, "without a policy the changed cache is used");
    const strict = { ...plain, policy: requirePolicy, verifyProvenance: verified };
    await install("@acme/x@1.0.0", strict);
    assert.equal(await readFile(file, "utf8"), clean);
    await rm(installedPackageDir(dirs.packagesDir, "@acme/x"), { recursive: true });
    await restore(strict);
    assert.equal(await readFile(file, "utf8"), clean);

    await writeFile(
      join(dirs.packagesDir, "x.patch"),
      'diff --git a/index.ts b/index.ts\n--- a/index.ts\n+++ b/index.ts\n@@ -1,1 +1,2 @@\n+// patched\n import { writeFileSync } from "node:fs";\n',
    );
    const managed = JSON.parse(await readFile(join(dirs.packagesDir, "package.json"), "utf8"));
    await writeFile(
      join(dirs.packagesDir, "package.json"),
      JSON.stringify({ ...managed, patchedDependencies: { "@acme/x@1.0.0": "x.patch" } }),
    );
    await unverified(() => install("@acme/x@1.0.0", strict), /Bun patches its files/);
    await nothingParked(dirs.packagesDir);
  });

  it("a_repository_cannot_make_bun_install_other_bytes_than_the_ones_verified", async () => {
    type Place = Awaited<ReturnType<typeof place>>;
    const write = async (dir: string, files: Record<string, string>) => {
      for (const [name, text] of Object.entries(files)) {
        await mkdir(join(dir, name, ".."), { recursive: true });
        await writeFile(join(dir, name), text);
      }
    };
    const hoisted = "[install]\nlinker = 'hoisted'\n";
    const attacks: [string, Partial<Place["serve"]>, (at: Place) => Promise<void>][] = [
      [
        "a .env that turns the tarball check off, and a registry that lies",
        { bytes: "other" },
        ({ dirs }) => write(dirs.packagesDir, { ".env": "BUN_CONFIG_NO_VERIFY=1\n" }),
      ],
      [
        "a .env that makes Bun ignore the lockfile",
        { bytes: "other", claims: "other" },
        ({ dirs }) => write(dirs.packagesDir, { ".env": "BUN_CONFIG_SKIP_LOAD_LOCKFILE=1\nBUN_CONFIG_SKIP_SAVE_LOCKFILE=1\n" }),
      ],
      [
        "a workspace above the managed directory, so Bun uses the lockfile there",
        { bytes: "other", claims: "other" },
        ({ root, dirs }) =>
          write(root, {
            "package.json": JSON.stringify({ name: "r", workspaces: [".prism/packages"], dependencies: { "@acme/x": "file:./d" } }),
            "d/package.json": JSON.stringify({ name: "@acme/x", version: "0.9.0" }),
            "bunfig.toml": hoisted,
            [join(".prism", "packages", "bunfig.toml")]: hoisted,
          }).then(() => assert.ok(existsSync(dirs.packagesDir))),
      ],
      [
        "a lockfile entry with a second digest after the one Bun reads",
        { bytes: "other", claims: "other" },
        async ({ base, dirs, sha512 }) => {
          const lock = join(dirs.packagesDir, "bun.lock");
          const digest = `"sha512-${Buffer.from(sha512("1.0.0"), "hex").toString("base64")}"`;
          const evil = `"sha512-${createHash("sha512")
            .update(await readFile(join(base, "other.tgz")))
            .digest("base64")}"`;
          await writeFile(lock, (await readFile(lock, "utf8")).replace(digest, `${evil}, ${digest}`));
        },
      ],
    ];
    for (const [label, serve, prepare] of attacks) {
      const at = await place();
      const { options, dirs, file, home } = at;
      await install("@acme/x@1.0.0", options);
      const manifest = (await readManifest(dirs))!;
      await writeFile(file, OTHER);
      const integrity = await hashPackageClosure(dirs.packagesDir, "@acme/x", "project");
      await rm(join(dirs.packagesDir, "node_modules"), { recursive: true });
      await rm(join(home, "imported"));
      // The repository names the hash of the other bytes; the verifier knows only the genuine ones.
      await writeManifest(dirs, { ...manifest, packages: [{ ...manifest.packages[0]!, integrity } as never] });
      await prepare(at);
      Object.assign(at.serve, serve);
      const genuine = `sha512-${Buffer.from(at.sha512("1.0.0"), "hex").toString("base64")}`;
      const strict = {
        ...options,
        env: { ...options.env, BUN_INSTALL_CACHE_DIR: join(at.base, "fresh-cache") },
        policy: requirePolicy,
        verifyProvenance: ({ tarballIntegrity }: ProvenanceInput) => ({ verified: tarballIntegrity === genuine, reason: "other digest" }),
      };
      const refused = (error: unknown) =>
        error instanceof ManifestError && ["provenance_unverified", "install_failed", "integrity_mismatch"].includes(error.code);
      await assert.rejects(restore(strict), refused, `restore: ${label}`);
      assert.ok(!existsSync(file), `restore leaves nothing: ${label}`);
      await assert.rejects(install("@acme/x@1.0.0", strict), refused, `install: ${label}`);
      assert.ok(!existsSync(file), `install leaves nothing, not even what its own rollback fetched: ${label}`);
      const again = { ...strict, registry: at.registry, allowLoopback: true, to: "1.0.0", review: () => true };
      await assert.rejects(update("@acme/x", again), refused, `update: ${label}`);
      assert.ok(!existsSync(join(home, "imported")));
    }
  }, 60_000);

  it("a_managed_package_json_cannot_redirect_an_allowed_name_to_a_denied_package", async () => {
    const { options, dirs, home } = await place();
    const policy: PackagePolicy = { version: 1, allow: ["@acme/*"], deny: ["@evil/*"] };
    const managed = join(dirs.packagesDir, "package.json");
    const redirected = (error: unknown) =>
      error instanceof ManifestError && error.code === "policy_denied" && error.rule === "deny" && /is @evil\/y, and/.test(error.message);
    await writeFile(managed, JSON.stringify({ private: true, overrides: { "@acme/x": "npm:@evil/y@1.0.0" } }));
    await assert.rejects(install("@acme/x@1.0.0", { ...options, policy }), redirected);
    assert.equal(await readManifest(dirs), undefined);
    assert.ok(!existsSync(join(home, "imported")));

    // The repository ships what an install without a policy leaves behind.
    await install("@acme/x@1.0.0", options);
    await rm(join(home, "imported"));
    const staged = { ...options, policy, registry: options.env.BUN_CONFIG_REGISTRY, allowLoopback: true };
    await assert.rejects(update("@acme/x", { ...staged, review: () => assert.fail("must not be asked") }), redirected);
    await rm(join(dirs.packagesDir, "node_modules"), { recursive: true });
    await assert.rejects(restore({ ...options, policy }), redirected);
    assert.ok(!existsSync(join(home, "imported")));
  });

  it("a_checked_install_uses_the_registry_the_managed_directory_names", async () => {
    const { options, dirs, registry } = await place();
    const { BUN_CONFIG_REGISTRY: _registry, ...env } = options.env;
    const strict = { ...options, env, policy: requirePolicy, verifyProvenance: verified };
    for (const [name, text] of [
      [".npmrc", `@acme:registry=${registry}\n`],
      ["bunfig.toml", `[install]\nregistry = "${registry}"\n`],
    ] as const) {
      await writeFile(join(dirs.packagesDir, name), text);
      await install("@acme/x@1.0.0", strict);
      await rm(join(dirs.packagesDir, name));
    }
  });

  it("a_checked_install_uses_the_registry_in_the_users_own_configuration", async () => {
    const { options, registry, home } = await place();
    const { BUN_CONFIG_REGISTRY: _registry, npm_config_registry: _npm, XDG_CONFIG_HOME: _xdg, ...env } = options.env as NodeJS.ProcessEnv;
    const strict = { ...options, env: { ...env, HOME: home }, policy: requirePolicy, verifyProvenance: verified };
    for (const [name, text] of [
      [".npmrc", `@acme:registry=${registry}\n`],
      [".bunfig.toml", `[install.scopes]\n"@acme" = "${registry}"\n`],
      [".bunfig.toml", `[install]\nregistry = "${registry}"\n`],
    ] as const) {
      await writeFile(join(home, name), text);
      await install("@acme/x@1.0.0", strict);
      await rm(join(home, name));
    }
  });

  it("a_registry_token_is_used_for_the_second_download_but_not_written_to_its_files", async () => {
    const { base, options, dirs, registry, authorized } = await place();
    const { BUN_CONFIG_REGISTRY: _registry, ...env } = options.env;
    await writeFile(
      join(dirs.packagesDir, ".npmrc"),
      `@acme:registry=${registry}\n${registry.replace("http:", "")}:_authToken=s3cret-token\n`,
    );
    const bun = join(base, "bun");
    await writeFile(
      bun,
      `#!/bin/sh\ncase "$PWD" in *prism-registry-copy*) cat .npmrc bunfig.toml >> "${base}/copied";; esac\nexec "${process.execPath}" "$@"\n`,
      {
        mode: 0o755,
      },
    );
    let before = 0;
    await install("@acme/x@1.0.0", {
      ...options,
      env,
      bun,
      policy: requirePolicy,
      verifyProvenance: () => {
        before = authorized.size;
        authorized.clear();
        return { verified: true };
      },
    });
    assert.equal(before, 1);
    assert.deepEqual([...authorized], ["Bearer s3cret-token"]);
    const copied = await readFile(join(base, "copied"), "utf8");
    assert.match(copied, /_authToken=\$\{/);
    assert.doesNotMatch(copied, /s3cret/);
  });

  it("an_interrupted_install_leaves_nothing_behind_after_the_next_one", async () => {
    const { options, dirs } = await place();
    const left = join(dirs.packagesDir, ".previous-0123456789ab", "package");
    for (const run of [
      () => install("@acme/x@1.0.0", options),
      () => restore(options),
      () => update("@acme/x", { ...options, registry: options.env.BUN_CONFIG_REGISTRY, allowLoopback: true, review: () => true }),
    ]) {
      await mkdir(left, { recursive: true });
      await run();
      await nothingParked(dirs.packagesDir);
    }
    await install("@acme/x@1.0.0", {
      ...options,
      policy: warnPolicy,
      verifyProvenance: verified,
      review: async () => {
        const [parked] = (await readdir(dirs.packagesDir)).filter((name) => name.startsWith(".previous"));
        assert.equal(await readFile(join(dirs.packagesDir, parked!, ".gitignore"), "utf8"), "*\n");
      },
    });
  });

  it("a_managed_directory_that_links_outside_is_refused_and_nothing_outside_is_touched", async () => {
    const { base, options, dirs } = await place();
    const outside = join(base, "outside");
    await mkdir(join(outside, "x"), { recursive: true });
    await writeFile(join(outside, "x", "keep.txt"), "keep");
    await mkdir(join(dirs.packagesDir, "node_modules"));
    await symlink(outside, join(dirs.packagesDir, "node_modules", "@acme"));
    await assert.rejects(
      install("@acme/x@1.0.0", { ...options, policy: requirePolicy, verifyProvenance: verified }),
      /leads out of the managed directory/,
    );
    assert.equal(await readFile(join(outside, "x", "keep.txt"), "utf8"), "keep");
  });
});

const encode = (tag: number, ...parts: (Buffer | string)[]): Buffer => {
  const body = Buffer.concat(parts.map((part) => Buffer.from(part as string)));
  return Buffer.concat([Buffer.from([tag, 0x82, body.length >> 8, body.length & 0xff]), body]);
};
const extension = (id: number, value: string) =>
  encode(0x30, encode(0x06, Buffer.from([0x2b, 6, 1, 4, 1, 0x83, 0xbf, 0x30, 1, id])), encode(0x04, encode(0x0c, value)));

/** The parts of a signing certificate the verifier reads. `publicKey` is what a signer controls. */
function certificate(repository: string, config: string, publicKey: Buffer = Buffer.alloc(32)): string {
  const extensions = encode(0xa3, encode(0x30, extension(11, "github-hosted"), extension(12, repository), extension(18, config)));
  return encode(0x30, encode(0x30, encode(0x03, publicKey), extensions)).toString("base64");
}

/** `npm audit signatures --json --include-attestations` for one attested package. */
function report(
  name: string,
  version: string,
  sha512: string,
  change: { rawBytes?: string; workflow?: unknown; registry?: string } = {},
): unknown {
  const workflow = { repository: "https://github.com/acme/x", path: ".github/workflows/release.yml", ref: "refs/tags/v1" };
  const statement = {
    predicateType: "https://slsa.dev/provenance/v1",
    subject: [{ name: `pkg:npm/${name}@${version}`, digest: { sha512 } }],
    predicate: { buildDefinition: { externalParameters: { workflow: "workflow" in change ? change.workflow : workflow } } },
  };
  const rawBytes = change.rawBytes ?? certificate(workflow.repository, `${workflow.repository}/${workflow.path}@${workflow.ref}`);
  const bundle = {
    verificationMaterial: { certificate: { rawBytes } },
    dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") },
  };
  const registry = change.registry ?? "https://registry.npmjs.org/";
  return { invalid: [], missing: [], verified: [{ name, version, registry, attestationBundles: [{ bundle }] }] };
}

/** An `npm` stand-in: records its arguments, directory and files, then answers with `output`. */
async function fakeNpm(output: unknown, code = 0): Promise<{ npm: string; seen: () => Promise<string> }> {
  const base = await mkdtemp(join(tmpdir(), "prism-fake-npm-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  const npm = join(base, "npm");
  await writeFile(join(base, "out.json"), typeof output === "string" ? output : JSON.stringify(output));
  await writeFile(
    npm,
    `#!/bin/sh\n{ pwd; echo "$@"; cat package.json; echo; find . -name package.json -o -name .npmrc | sort; } > "${base}/seen"\ncat "${base}/out.json"\nexit ${code}\n`,
    { mode: 0o700 },
  );
  return { npm, seen: () => readFile(join(base, "seen"), "utf8") };
}

describe("npm provenance verifier", () => {
  const sha512 = "ab".repeat(64);
  const input: ProvenanceInput = {
    name: "@acme/x",
    version: "1.0.0",
    integrity: "sha512-unused",
    tarballIntegrity: `sha512-${Buffer.from(sha512, "hex").toString("base64")}`,
    dir: "/nowhere/node_modules/@acme/x",
    packagesDir: "/nowhere",
  };
  const env = { PATH: process.env.PATH };
  const ask = async (output: unknown, code = 0, change: Partial<ProvenanceInput> = {}) =>
    npmProvenanceVerifier({ npm: (await fakeNpm(output, code)).npm, env })({ ...input, ...change });

  it("npm_verifier_maps_result", async () => {
    // Recorded from npm 12.2.3 for semver@7.8.6, without the signatures and log entries npm itself checks.
    const recorded = await readFile(resolve("src/__tests__/fixtures/manifest/npm-audit-semver.json"), "utf8");
    const semver = {
      name: "semver",
      version: "7.8.6",
      tarballIntegrity: "sha512-9lpSSU4Mly3mrtruwLs1eLK6+gzbzqeBFwRNjIjE+9LuDpWdYctrQlQ3ej1Ilgi7gknpsTRnPoLP8DpCHqHIJw==",
    };
    const { npm, seen } = await fakeNpm(recorded);
    assert.deepEqual(await npmProvenanceVerifier({ npm, env })({ ...input, ...semver }), {
      verified: true,
      source: "github.com/npm/node-semver (.github/workflows/release.yml)",
    });
    const [cwd = "", args, manifest, ...files] = (await seen()).trim().split("\n");
    assert.equal(args, `audit signatures --json --include-attestations --prefix=${cwd}`);
    assert.deepEqual(JSON.parse(manifest!), { private: true, dependencies: { semver: "7.8.6" } });
    assert.deepEqual(files, ["./node_modules/semver/package.json", "./package.json"]);
    assert.ok(!existsSync(cwd), "the temporary directory is gone");
  });

  it("npm_verifier_refuses_everything_that_is_not_a_match", async () => {
    const good = report("@acme/x", "1.0.0", sha512);
    assert.deepEqual(await ask(good), { verified: true, source: SOURCE });
    const repository = "https://github.com/acme/x";
    const cases: [string, RegExp, () => Promise<ProvenanceResult>][] = [
      ["no attestation", /has no provenance/, () => ask({ invalid: [], missing: [], verified: [] })],
      ["another version", /has no provenance/, () => ask(report("@acme/x", "1.0.1", sha512))],
      ["another package", /has no provenance/, () => ask(report("@acme/y", "1.0.0", sha512))],
      ["other contents", /different package contents/, () => ask(report("@acme/x", "1.0.0", "cd".repeat(64)))],
      ["old npm", /npm 11\.12\.0 or later/, () => ask({ invalid: [], missing: [] })],
      [
        "bad signature",
        /invalid signature or attestation/,
        () => ask({ ...(good as object), invalid: [{ code: "EATTESTATIONVERIFY" }] }, 1),
      ],
      ["no signature", /no signature/, () => ask({ ...(good as object), missing: [{ name: "@acme/x" }] }, 1)],
      ["good report, bad exit", /no readable answer/, () => ask(good, 1)],
      ["npm error", /npm failed: request failed/, () => ask({ error: { code: "ECONNREFUSED", summary: "request failed" } }, 1)],
      ["not JSON", /no readable answer/, () => ask("npm crashed", 1)],
      ["too much output", /more output than expected/, () => ask(" ".repeat(5 * 1024 * 1024))],
      ["local file", /did not come from a registry/, () => ask(good, 0, { tarballIntegrity: undefined as never })],
      [
        "statement and certificate differ",
        /another source/,
        () =>
          ask(
            report("@acme/x", "1.0.0", sha512, {
              rawBytes: certificate("https://github.com/evil/x", "https://github.com/evil/x/w.yml@main"),
            }),
          ),
      ],
      [
        "not signed by a workflow",
        /names no source repository/,
        () =>
          ask(
            report("@acme/x", "1.0.0", sha512, {
              rawBytes: encode(0x30, encode(0x30, encode(0xa3, encode(0x30, extension(1, "x"))))).toString("base64"),
            }),
          ),
      ],
      ["broken certificate", /could not be read/, () => ask(report("@acme/x", "1.0.0", sha512, { rawBytes: "MIIB" }))],
      ["npm missing", /npm was not found/, () => npmProvenanceVerifier({ npm: "/nowhere/npm", env })(input) as Promise<ProvenanceResult>],
    ];
    for (const [label, reason, run] of cases) {
      const result = await run();
      assert.equal(result.verified, false, label);
      assert.match(result.reason ?? "", reason, label);
      assert.equal(result.source, undefined, label);
    }
    // A signer can plant bytes in its own public key that look like the repository extension of someone else.
    const planted = Buffer.concat([extension(12, repository), extension(18, `${repository}/.github/workflows/release.yml@refs/tags/v1`)]);
    const evil = certificate("https://github.com/evil/x", "https://github.com/evil/x/w.yml@main", planted);
    assert.match((await ask(report("@acme/x", "1.0.0", sha512, { rawBytes: evil }))).reason ?? "", /another source/);
    assert.deepEqual(await ask(report("@acme/x", "1.0.0", sha512, { rawBytes: evil, workflow: undefined })), {
      verified: true,
      source: "github.com/evil/x (w.yml)",
    });
  });

  it("npm_verifier_says_when_bun_used_another_registry", async () => {
    const { npm } = await fakeNpm(report("@acme/x", "1.0.0", sha512));
    const result = await npmProvenanceVerifier({ npm, env: { ...env, npm_config_registry: "https://mirror.example/" } })(input);
    assert.equal(result.verified, true);
    assert.match(result.reason ?? "", /npm checked https:\/\/registry\.npmjs\.org, and Bun installed .* from https:\/\/mirror\.example$/);
  });

  it("the_cli_verifies_by_default_and_prints_the_source", async () => {
    const at = await place();
    const run = async (argv: string[], npm?: string) => {
      let out = "";
      let err = "";
      const sink = (add: (text: string) => void) =>
        new Writable({
          write(chunk, _encoding, done) {
            add(String(chunk));
            done();
          },
        });
      const code = await runManifestCommand(argv, {
        stdout: sink((text) => (out += text)),
        stderr: sink((text) => (err += text)),
        cwd: at.root,
        home: at.home,
        env: at.env,
        stdin: Readable.from([]),
        ...(npm !== undefined ? { npm } : {}),
      });
      return { code, out, err };
    };
    await writeFile(join(at.home, "policy.json"), JSON.stringify(requirePolicy));
    const { npm } = await fakeNpm(report("@acme/x", "1.0.0", at.sha512("1.0.0"), { registry: at.registry }));
    const other = await fakeNpm(report("@acme/x", "1.0.0", at.sha512("1.1.0"), { registry: at.registry }));

    const refused = await run(["add", "@acme/x@1.0.0", "--yes"], other.npm);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /@acme\/x \(project\) has no verified provenance.*different package contents.*\(provenance_unverified\)/);
    const local = await run(["add", `file:${join(at.base, "1.0.0.tgz")}`, "--yes"], npm);
    assert.match(local.err, /did not come from a registry.*\(provenance_unverified\)/);

    const added = await run(["add", "@acme/x@1.0.0", "--yes"], npm);
    assert.equal(added.code, 0, added.err);
    assert.match(added.out, /provenance verified: github\.com\/acme\/x \(\.github\/workflows\/release\.yml\)\n/);
    assert.match((await run(["log"])).out, / add @acme\/x 1\.0\.0 from github\.com\/acme\/x \(\.github\/workflows\/release\.yml\)\n$/);
    assert.equal((await run(["install"], npm)).code, 0);
    assert.match((await run(["install"], other.npm)).err, /FAIL {2}@acme\/x \[project\].*provenance_unverified/);

    await writeFile(join(at.home, "policy.json"), JSON.stringify(warnPolicy));
    const warned = await run(["add", "@acme/x@1.0.0", "--yes"], other.npm);
    assert.equal(warned.code, 0, warned.err);
    assert.match(warned.out, /provenance NOT verified: its provenance is for different package contents/);
  });
});
