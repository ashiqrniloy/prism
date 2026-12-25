import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { runManifestCommand } from "../cli-manifest.js";
import {
  createClosureHashContext,
  hashPackageClosure,
  hashPackageTree,
  installedPackageDir,
  listSbom,
  type ManifestScope,
  type SbomDocument,
  scopeDirs,
  writeManifest,
} from "../manifest/index.js";

const temps: string[] = [];
afterAll(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

const digest = (byte: number) => Buffer.alloc(64, byte);
const sri = (byte: number) => `sha512-${digest(byte).toString("base64")}`;

/**
 * Two roots that share `shared`. `dep` brings its own `shared` 2.0.0, and `alias` is installed under a name that is not
 * its own. `loose` is installed but nothing declares it.
 */
async function place() {
  const base = await mkdtemp(join(tmpdir(), "prism-sbom-"));
  temps.push(base);
  const root = join(base, "project");
  const home = join(base, "home");
  const put = async (scope: ManifestScope, path: string, manifest: Record<string, unknown>) => {
    const dir = join(scopeDirs({ scope, root, home }).packagesDir, "node_modules", ...path.split("/"));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
    await writeFile(join(dir, "index.js"), `export default ${JSON.stringify(path)};\n`);
  };
  const list = async (scope: ManifestScope, names: readonly string[], extra: readonly object[] = []) => {
    const dirs = scopeDirs({ scope, root, home });
    const packages = [];
    for (const name of names) {
      const integrity = await hashPackageClosure(dirs.packagesDir, name, scope);
      packages.push({ name, version: "^1.0.0", integrity, capabilities: [], config: { apiKey: "env:SECRET_NAME" } });
    }
    await writeManifest(dirs, { version: 1, packages: [...packages, ...extra] } as never);
  };
  await put("project", "@acme/a", {
    name: "@acme/a",
    version: "1.0.0",
    license: "MIT",
    dependencies: { shared: "1", dep: "1", alias: "npm:real@3" },
  });
  await put("project", "@acme/b", { name: "@acme/b", version: "1.2.0+build", licenses: [{ type: "BSD" }], dependencies: { shared: "1" } });
  await put("project", "shared", { name: "shared", version: "1.0.0" });
  await put("project", "dep", { name: "dep", version: "1.0.0", dependencies: { shared: "2", "@acme/a": "1" } });
  await put("project", "dep/node_modules/shared", { name: "shared", version: "2.0.0" });
  await put("project", "alias", { name: "real", version: "3.0.0", license: "Apache-2.0" });
  await put("project", "loose", { name: "loose", version: "9.0.0" });
  await writeFile(
    join(scopeDirs({ scope: "project", root }).packagesDir, "bun.lock"),
    `{
  "lockfileVersion": 1,
  "packages": {
    "@acme/a": ["@acme/a@1.0.0", "", { "dependencies": { "shared": "1", }, }, "${sri(1)}"],
    "@acme/b": ["@acme/b@file:.tarballs/b,}.tgz", {}],
    "shared": ["shared@1.0.0", "", {}, "${sri(2)}"],
    "dep": ["dep@1.0.1", "", {}, "${sri(3)}"],
    "dep/shared": ["shared@2.0.0", "", {}, "${sri(4)}"],
    "alias": ["real@3.0.0", "", {}, "${sri(5)}"],
  },
}
`,
  );
  await list("project", ["@acme/a", "@acme/b"]);
  return { root, home, put, list };
}

/** The CycloneDX 1.6 rules for the parts Prism writes (bom-1.6.schema.json; its objects are closed). */
function assertCycloneDx(document: SbomDocument): void {
  const json = JSON.parse(JSON.stringify(document));
  const only = (value: object, keys: readonly string[]) =>
    assert.deepEqual(
      Object.keys(value).filter((key) => !keys.includes(key)),
      [],
    );
  const unique = (values: readonly unknown[]) => assert.equal(new Set(values.map((value) => JSON.stringify(value))).size, values.length);
  only(json, ["bomFormat", "specVersion", "version", "serialNumber", "metadata", "components", "dependencies"]);
  assert.equal(json.bomFormat, "CycloneDX");
  assert.equal(json.specVersion, "1.6");
  assert.ok(Number.isInteger(json.version) && json.version >= 1);
  only(json.metadata, ["component"]);
  unique(json.components);
  unique(json.dependencies);
  const refs: string[] = [];
  for (const component of [json.metadata.component, ...json.components]) {
    only(component, ["type", "bom-ref", "name", "version", "purl", "licenses", "hashes", "properties"]);
    assert.ok(["application", "library"].includes(component.type));
    assert.ok(typeof component.name === "string" && component.name !== "");
    assert.ok(component["bom-ref"].length > 0 && !component["bom-ref"].startsWith("urn:cdx:"));
    refs.push(component["bom-ref"]);
    if (component.purl !== undefined) assert.match(component.purl, /^pkg:npm\/(?:%40[^/@]+\/)?[^/@]+@[^/@+]+$/);
    for (const hash of component.hashes ?? []) {
      only(hash, ["alg", "content"]);
      assert.equal(hash.alg, "SHA-512");
      assert.match(hash.content, /^[a-f0-9]{128}$/);
    }
    for (const choice of component.licenses ?? []) {
      only(choice, ["license"]);
      only(choice.license, ["name"]);
      assert.equal(typeof choice.license.name, "string");
    }
    for (const property of component.properties ?? []) only(property, ["name", "value"]);
  }
  unique(refs);
  for (const dependency of json.dependencies) {
    only(dependency, ["ref", "dependsOn"]);
    unique(dependency.dependsOn);
    for (const ref of [dependency.ref, ...dependency.dependsOn]) assert.ok(refs.includes(ref), ref);
  }
  assert.deepEqual(json.dependencies.map((dependency: { ref: string }) => dependency.ref).sort(), refs.sort());
}

async function cli(argv: string[], cwd: string, home: string): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const sink = (add: (text: string) => void) =>
    new Writable({
      write(chunk, _encoding, done) {
        add(String(chunk));
        done();
      },
    });
  const stdout = sink((text) => (out += text));
  const stderr = sink((text) => (err += text));
  const code = await runManifestCommand(argv, { stdout, stderr, cwd, home, stdin: Readable.from([]) });
  return { code, out, err };
}

describe("manifest SBOM", () => {
  it("sbom_lists_every_closure_package_with_purl_and_hash", async () => {
    const { root, home } = await place();
    const sbom = await listSbom({ scope: "project", root, home });
    assertCycloneDx(sbom);
    assert.equal(sbom.metadata.component.name, "prism-project-packages");
    const rows = Object.fromEntries(sbom.components.map((entry) => [entry["bom-ref"], entry]));
    const brief = Object.fromEntries(
      Object.entries(rows).map(([ref, { purl, hashes }]) => [ref, [purl, hashes?.[0]?.content.slice(0, 2)]]),
    );
    assert.deepEqual(brief, {
      "project:node_modules/@acme/a": ["pkg:npm/%40acme/a@1.0.0", "01"],
      "project:node_modules/@acme/b": ["pkg:npm/%40acme/b@1.2.0%2Bbuild", undefined],
      "project:node_modules/shared": ["pkg:npm/shared@1.0.0", "02"],
      "project:node_modules/dep": ["pkg:npm/dep@1.0.0", undefined], // bun.lock names another version
      "project:node_modules/dep/node_modules/shared": ["pkg:npm/shared@2.0.0", "04"],
      "project:node_modules/alias": ["pkg:npm/real@3.0.0", "05"],
    });
    const licences = Object.values(rows).map((entry) => entry.licenses?.[0]?.license.name);
    assert.deepEqual(licences.filter(Boolean).sort(), ["Apache-2.0", "BSD", "MIT"]);
    const { packagesDir } = scopeDirs({ scope: "project", root });
    const tree = await hashPackageTree(installedPackageDir(packagesDir, "shared"), { scope: "project", name: "shared" });
    assert.deepEqual(rows["project:node_modules/shared"]?.properties, [{ name: "prism:tree-integrity", value: tree }]);

    const edges = Object.fromEntries(sbom.dependencies.map(({ ref, dependsOn }) => [ref, dependsOn]));
    assert.deepEqual(edges["prism-project-packages"], ["project:node_modules/@acme/a", "project:node_modules/@acme/b"]);
    // Edges to packages the walk had already seen are there too, including the cycle back to the root.
    assert.deepEqual(edges["project:node_modules/dep"], ["project:node_modules/dep/node_modules/shared", "project:node_modules/@acme/a"]);
    assert.deepEqual(edges["project:node_modules/@acme/b"], ["project:node_modules/shared"]);
    assert.equal(JSON.stringify(sbom).includes("SECRET_NAME"), false, "no config value or reference");
  });

  it("a_lone_surrogate_in_a_dependency_name_or_version_does_not_stop_the_sbom", async () => {
    const { root, home, put } = await place();
    await put("project", "shared", { name: "\ud800", version: "1\udfff" });
    const sbom = await listSbom({ scope: "project", root, home });
    const shared = sbom.components.find((entry) => entry["bom-ref"] === "project:node_modules/shared");
    assert.equal(shared?.purl, "pkg:npm/%EF%BF%BD@1%EF%BF%BD");
  });

  it("sbom_matches_integrity_walk", async () => {
    const { root, home, list } = await place();
    await list("project", ["@acme/a"]);
    const { packagesDir } = scopeDirs({ scope: "project", root });
    const context = createClosureHashContext();
    await hashPackageClosure(packagesDir, "@acme/a", "project", { context });
    const sbom = await listSbom({ scope: "project", root, home });
    // The hash of the closure, rebuilt from the SBOM: the same packages, names and tree hashes.
    assert.equal(sbom.components.length, context.treesHashed);
    assert.equal(sbom.components.length, 5);
    const { createHash } = await import("node:crypto");
    const declared = (ref: string) => ref.split("node_modules/").at(-1)!;
    const rows = sbom.components
      .map((entry) => ({ name: declared(entry["bom-ref"]), dir: entry["bom-ref"], hash: entry.properties[0]!.value }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.dir < b.dir ? -1 : 1));
    const hasher = createHash("sha512");
    for (const { name, hash } of rows) hasher.update(`${name}\0${hash}\0`);
    assert.equal(`sha512-${hasher.digest("base64")}`, await hashPackageClosure(packagesDir, "@acme/a", "project"));
  });

  it("closure_hash_is_pinned_for_a_nested_aliased_and_cyclic_closure", async () => {
    const { root } = await place();
    const { packagesDir } = scopeDirs({ scope: "project", root });
    // Computed with the walk as it was before the SBOM shared it. A change here breaks every recorded manifest.
    assert.equal(
      await hashPackageClosure(packagesDir, "@acme/a", "project"),
      "sha512-txSWFDXtmEDAT/kfmrfS4S427/1VtNdtu15LS8Fc1gpAuTH/jhb0hj6JbM3/m8oodWfsm/ITe77m/D0B6E7lSg==",
    );
  });

  it("sbom_covers_both_scopes_and_skips_only_missing_optional_entries", async () => {
    const { root, home, put, list } = await place();
    await put("user", "@acme/a", { name: "@acme/a", version: "0.9.0" });
    const missing = { name: "@acme/gone", version: "^1.0.0", integrity: sri(9), capabilities: [] };
    await list("user", ["@acme/a"], [{ ...missing, optional: true }]);
    const sbom = await listSbom({ root, home });
    assertCycloneDx(sbom);
    assert.equal(sbom.metadata.component.name, "prism-packages");
    assert.deepEqual(
      sbom.components.filter((entry) => entry.name === "@acme/a").map((entry) => entry["bom-ref"]),
      ["user:node_modules/@acme/a", "project:node_modules/@acme/a"],
    );
    assertCycloneDx(await listSbom({ scope: "user", root: join(root, "none"), home: join(home, "none") }));
    await list("user", ["@acme/a"], [missing]);
    await assert.rejects(listSbom({ root, home }), { code: "package_missing", package: "@acme/gone" });
    // A missing dependency is a broken install, also for an optional entry.
    await put("user", "@acme/b", { name: "@acme/b", version: "1.0.0", dependencies: { nowhere: "1" } });
    await list("user", ["@acme/a"], [{ ...missing, name: "@acme/b", optional: true }]);
    await assert.rejects(listSbom({ root, home }), { code: "package_missing", dependency: "nowhere" });
  });

  it("cli_list_sbom_prints_the_document_and_refuses_other_output_flags", async () => {
    const { root, home } = await place();
    const both = await cli(["list", "--sbom"], root, home);
    assert.equal(both.code, 0, both.err);
    assert.deepEqual(JSON.parse(both.out), JSON.parse(JSON.stringify(await listSbom({ root, home }))));
    assert.equal(JSON.parse((await cli(["list", "--sbom", "--user"], root, home)).out).components.length, 0);
    for (const argv of [["--sbom", "--json"], ["--sbom", "--policy", "x"], ["--user"]]) {
      assert.equal((await cli(["list", ...argv], root, home)).code, 2, argv.join(" "));
    }
  });
});
