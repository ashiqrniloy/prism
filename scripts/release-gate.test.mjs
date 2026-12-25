#!/usr/bin/env node
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseBunLock } from "./bun-lock.mjs";
import { classifyChange, extractPackageSurface, normalizeDeclaration } from "./compat-shape.mjs";
import { CONSOLIDATION_SPEC } from "./package-map.mjs";
import { publishableWorkspaceDirs } from "./package-truth.mjs";
import {
  bumpPackage,
  changedPackages,
  incrementVersion,
  loadRelease,
  parseArgs,
  publishArgs,
  runRelease,
  satisfiesInternalRange,
  tarballName,
  validateRelease,
  validateReleaseIndependent,
} from "./release.mjs";
import {
  assertTarballAllowDeny,
  BASELINE_DIR,
  baselineName,
  diffSurface,
  extractDeclaredSurface,
  packedFilePaths,
  parseDeclarationFile,
  parseSurface,
  runGates,
  serializeSurface,
} from "./release-gates.mjs";
import { STAGES } from "./run-all-tests.mjs";
import { buildSbom } from "./sbom.mjs";
import { verifySbom } from "./verify-sbom.mjs";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "prism-gate-"));
  mkdirSync(join(dir, "dist"), { recursive: true });
  return dir;
}

// Minimal release graph: root + two workspaces whose only internal ranges are the
// ones under test. The packages declare no `types`/`main`/`exports` and ship no
// dist/, so the compat-surface gate skips them and the range gate is isolated.
function lockstepFixture({ range = "^0.5.7" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "prism-lockstep-"));
  const manifests = [
    { path: ".", name: "@arnilo/prism", peerDependencies: { "@arnilo/prism-sample": range } },
    { path: "packages/core", name: "@arnilo/prism-sample" },
    { path: "packages/memory/core", name: "@arnilo/prism-memory-core", peerDependencies: { "@arnilo/prism": range } },
  ];
  for (const { path, name, peerDependencies } of manifests) {
    mkdirSync(join(dir, path), { recursive: true });
    const manifest = {
      name,
      version: "0.5.7",
      publishConfig: { access: "public" },
      ...(peerDependencies ? { peerDependencies } : {}),
    };
    writeFileSync(join(dir, path, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  const workspaces = manifests.map(({ path, name }) => {
    const key = path === "." ? "" : path;
    const entry = { name, ...(path === "." ? {} : { version: "0.5.7" }) };
    return `    ${JSON.stringify(key)}: ${JSON.stringify(entry)},`;
  });
  // Real bun.lock is JSONC-shaped: trailing commas, root entry without a version.
  writeFileSync(join(dir, "bun.lock"), `{\n  "lockfileVersion": 2,\n  "workspaces": {\n${workspaces.join("\n")}\n  },\n}\n`);
  return { dir, release: loadRelease(dir) };
}

describe("release gates", () => {
  it("bun.lock reader strips trailing commas without eating commas inside strings", () => {
    const text =
      '{\n  "lockfileVersion": 2,\n  "packages": {\n    "comma-pkg@1.0.0": ["comma-pkg@1.0.0", "", {}, "sha512-a,b,c"],\n  },\n  "workspaces": {\n    "": { "name": "@arnilo/prism" },\n    "packages/core": { "name": "@arnilo/prism-sample", "version": "0.5.7" },\n  },\n}\n';
    const lock = parseBunLock(text);
    assert.equal(lock.packages["comma-pkg@1.0.0"][3], "sha512-a,b,c", "comma inside a string must survive");
    assert.equal(lock.workspaces[""].version, undefined, "root entry has no version");
    assert.equal(lock.workspaces["packages/core"].version, "0.5.7");
  });
  it("parses local declarations, re-exports, star exports, and default", () => {
    const dir = fixture();
    writeFileSync(
      join(dir, "dist/mod.d.ts"),
      `export declare function foo(a: string): number;
export declare interface Bar { x: number }
export declare const BAZ: "baz";
export default function (): void;
`,
    );
    writeFileSync(
      join(dir, "dist/index.d.ts"),
      `export { foo, Bar as Renamed } from "./mod.js";
export * from "./mod.js";
export * as ns from "./mod.js";
`,
    );
    const surface = extractDeclaredSurface(join(dir, "dist"));
    for (const name of ["foo", "Bar", "BAZ", "default", "Renamed", "ns"]) assert.ok(surface.has(name), `missing ${name}`);
    assert.match(surface.get("foo"), /function foo\(a: string\): number/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("diffs removed, changed, and added names", () => {
    const baseline = parseSurface("a\texport declare function a(): void;\nb\texport declare const b: number;\n");
    const current = parseSurface("a\texport declare function a(x: number): void;\nc\texport declare const c: number;\n");
    const diff = diffSurface(current, baseline);
    assert.deepEqual(diff.removed, ["b"]);
    assert.deepEqual(diff.changed, ["a"]);
    assert.deepEqual(diff.added, ["c"]);
  });

  it("serializes deterministically", () => {
    const surface = new Map([
      ["z", "z-sig"],
      ["a", "a-sig"],
    ]);
    assert.equal(serializeSurface(surface), "a\ta-sig\nz\tz-sig\n");
    assert.equal(serializeSurface(parseSurface(serializeSurface(surface))), serializeSurface(surface));
  });

  // Plan 215 Task 28: the shape freeze. Fixtures are hand-written `.d.ts` trees (what tsc emits), so
  // these run without a declaration emit; `compat_detects_member_change` goes through the real gate.
  function declTree(files) {
    const dir = mkdtempSync(join(tmpdir(), "prism-shape-"));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return dir;
  }
  const surfaceOf = (files, exports = { ".": "./src/index.ts" }) => {
    const dir = declTree(files);
    try {
      return extractPackageSurface(dir, { name: "@arnilo/prism-fixture", exports });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("normalizer_is_stable", () => {
    const a = normalizeDeclaration(`export interface AgentConfig {
    /** The id. */
    readonly id?: string;
    // a comment with ; and { inside
    readonly disable?: AgentDisable;
    readonly hooks?: (hooks: HookRegistrar) => void;
}`);
    const b = normalizeDeclaration(
      "export interface AgentConfig { readonly hooks?: (hooks: HookRegistrar) => void; /* x; */ readonly disable?: AgentDisable;\n readonly id?: string }",
    );
    assert.equal(a, b);
    assert.equal(
      a,
      "interface AgentConfig { readonly disable?: AgentDisable; readonly hooks?: (hooks: HookRegistrar) => void; readonly id?: string; }",
    );
    // Strings keep their content: a `;`, `//` or `{` inside a literal is not structure.
    // A template literal type is built by concatenation so the fixture carries a literal `${`.
    const template = "`p-$" + "{string}`";
    assert.equal(
      normalizeDeclaration(`export type Url = "https://x.test/a;b" | ${template};`),
      `type Url = "https://x.test/a;b" | ${template}`,
    );
    assert.equal(normalizeDeclaration("export declare enum Kind {\n  B = 1,\n  A = 0\n}"), "enum Kind { A = 0, B = 1 }");
  });

  it("compat_resolves_reexports", () => {
    const { surface, missing } = surfaceOf(
      {
        "src/index.d.ts":
          'export { type AgentConfig } from "./agent.js";\nexport * from "./net/index.js";\nimport { helper } from "./util.js";\nexport { helper as renamed };\nexport type { Runner } from "./util.js";\nexport { ModelProvider } from "@arnilo/prism";\n',
        "src/agent.d.ts": "export interface AgentConfig {\n    readonly name?: string;\n}\n",
        "src/util.d.ts":
          "export declare function helper(a: string): void;\nexport declare function helper(a: number): void;\nexport declare class Runner {\n    run(): void;\n}\n",
        "src/net/index.d.ts": "export declare const pinned: () => void;\n",
      },
      { ".": "./src/index.ts", "./net": "./src/net/index.ts", "./schema.json": "./schema.json" },
    );
    assert.deepEqual(missing, []);
    assert.equal(surface.get(". AgentConfig"), "interface AgentConfig { readonly name?: string; }");
    assert.equal(surface.get(". renamed"), "function helper(a: number): void; function helper(a: string): void");
    assert.equal(surface.get(". Runner"), "class Runner { run(): void; }; [type-only export]");
    assert.equal(surface.get(". ModelProvider"), 'reexport ModelProvider from "@arnilo/prism"');
    // Keyed by entry: the same declaration under two entries is two names, so a move is a removal plus an addition.
    assert.equal(surface.get(". pinned"), "const pinned: () => void");
    assert.equal(surface.get("./net pinned"), "const pinned: () => void");
  });

  it("compat_detects_type_alias_change", () => {
    const before = surfaceOf({ "src/index.d.ts": 'export type ToolCapabilityKind = "read" | "write" | "execute";\n' }).surface;
    const after = surfaceOf({ "src/index.d.ts": 'export type ToolCapabilityKind = "read" | "write";\n' }).surface;
    const diff = diffSurface(after, before);
    assert.deepEqual(diff.changed, [". ToolCapabilityKind"]);
    assert.match(diff.diffs.get(". ToolCapabilityKind"), /^- type ToolCapabilityKind = "read" \| "write" \| "execute"$/m);
    // Widening a host-constructed union breaks too: only producer-only types may grow.
    const widened = surfaceOf({ "src/index.d.ts": 'export type ToolCapabilityKind = "read" | "write" | "execute" | "admin";\n' }).surface;
    assert.deepEqual(diffSurface(widened, before).changed, [". ToolCapabilityKind"]);
  });

  it("compat_allows_optional_member_add", () => {
    const before = "interface AgentConfig { readonly name?: string; }";
    assert.equal(
      classifyChange(". AgentConfig", before, "interface AgentConfig { readonly id?: string; readonly name?: string; }"),
      "compatible",
    );
    assert.equal(
      classifyChange(". AgentConfig", before, "interface AgentConfig { readonly id: string; readonly name?: string; }"),
      "breaking",
    );
    assert.equal(classifyChange(". AgentConfig", before, "interface AgentConfig { readonly name: string; }"), "breaking");
    // A new overload is additive; a removed one is not.
    const one = "function f(a: string): void";
    const two = "function f(a: number): void; function f(a: string): void";
    assert.equal(classifyChange(". f", one, two), "compatible");
    assert.equal(classifyChange(". f", two, one), "breaking");
    // A value export that becomes type-only is a break.
    assert.equal(classifyChange(". C", "class C {}", "class C {}; [type-only export]"), "breaking");
    const diff = diffSurface(
      new Map([[". AgentConfig", "interface AgentConfig { readonly id?: string; readonly name?: string; }"]]),
      new Map([[". AgentConfig", before]]),
    );
    assert.deepEqual(diff.changed, []);
    assert.deepEqual(diff.compatible, [". AgentConfig"]);
  });

  it("compat_allows_producer_union_growth", () => {
    const before = 'type AgentEventPayload = { type: "a"; } | { type: "b"; }';
    const after = 'type AgentEventPayload = { type: "a"; } | { type: "b"; } | { type: "c"; }';
    assert.equal(classifyChange(". AgentEventPayload", before, after), "compatible");
    assert.equal(classifyChange(". AgentEventPayload", after, before), "breaking", "a removed event member breaks");
    assert.equal(
      classifyChange(". OtherUnion", before.replace("AgentEventPayload", "OtherUnion"), after.replace("AgentEventPayload", "OtherUnion")),
      "breaking",
    );
  });

  it("compat_detects_member_change", () => {
    const root = mkdtempSync(join(import.meta.dirname, "..", ".gate-fixture-"));
    try {
      writeFileSync(
        join(root, "tsconfig.packages.json"),
        `${JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true } })}\n`,
      );
      const path = "packages/alpha";
      mkdirSync(join(root, path, "src"), { recursive: true });
      const manifest = { name: "@arnilo/prism-alpha", version: "1.0.0", exports: { ".": "./src/index.ts" } };
      writeFileSync(join(root, path, "package.json"), `${JSON.stringify(manifest)}\n`);
      const source = (members) =>
        `export interface AgentDisable { readonly tools?: boolean }\nexport interface AgentConfig {\n${members}\n}\n`;
      writeFileSync(join(root, path, "src", "index.ts"), source("  readonly disable?: AgentDisable;\n  readonly name?: string;"));
      const release = { root, packages: [{ path, manifest }], validate: () => {}, validateIndependent: () => {} };
      runGates({ release, version: "1.0.0", skipTarball: true, updateBaseline: true });
      // Adding an optional member passes as compatible.
      writeFileSync(
        join(root, path, "src", "index.ts"),
        source("  readonly disable?: AgentDisable;\n  readonly id?: string;\n  readonly name?: string;"),
      );
      runGates({ release, version: "1.0.0", skipTarball: true });
      // Removing `disable` fails and names the member.
      writeFileSync(join(root, path, "src", "index.ts"), source("  readonly name?: string;"));
      assert.throws(
        () => runGates({ release, version: "1.0.0", skipTarball: true }),
        /compat: @arnilo\/prism-alpha changed: AgentConfig .*fix or pass --allow-break/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("compat_coding_surface_has_no_plan189_removals", () => {
    const read = (name) => readFileSync(join(import.meta.dirname, "..", BASELINE_DIR, baselineName(name)), "utf8");
    const names = (text) =>
      new Set(
        text
          .split("\n")
          .filter(Boolean)
          .map((line) => line.slice(0, line.indexOf("\t")).split(" ").pop()),
      );
    const coding = names(
      read("@arnilo/prism-tools")
        .split("\n")
        .filter((line) => line.startsWith("./coding "))
        .join("\n"),
    );
    for (const removed of [
      "repo_list",
      "repo_search",
      "git_branch",
      "git_apply",
      "git_worktree",
      "fuzzyFindText",
      "normalizeForFuzzyMatch",
      "serializeToolResultJson",
    ]) {
      assert.ok(!coding.has(removed), `plan 189 removed ${removed}`);
    }
    for (const kept of ["compileGlob", "createBackgroundProcesses"]) assert.ok(coding.has(kept), `missing ${kept}`);
    // Internal to `agent/edit.ts` and not reachable from the package's only entry: the old union extractor froze it by accident.
    assert.ok(!coding.has("generateChangedLinePreview"));
    // `shell_output` and `diagnostics` are tool names registered inside `createCodingTools`, not exports: the
    // tool-registration tests own them, the shape baseline does not.
    const kernel = names(read("@arnilo/prism"));
    assert.ok(kernel.has("serializeToolResultText"));
    // Plan 267 Task 5: off the public entries (kernel-internal only).
    assert.ok(!kernel.has("OMITTED_TOOL_RESULT_IMAGE_NOTE"));
    assert.ok(!kernel.has("serializeToolResultJson"));
    // Every live package's baseline is in the per-entry shape format (legacy-registry baselines stay frozen literals).
    for (const pkg of loadRelease(join(import.meta.dirname, "..")).packages) {
      const first = read(pkg.manifest.name).split("\n")[0];
      assert.match(first, /^\.\S* \S+\t/, `${pkg.manifest.name} baseline is not keyed by entry`);
    }
  });

  it("tarball deny list blocks review/plan/map content and allows clean packs", () => {
    assert.throws(() => assertTarballAllowDeny("pkg", ["dist/index.js", "docs/review-coverage-2026.md"]), /denied paths/);
    assert.throws(() => assertTarballAllowDeny("pkg", ["docs/_evidence/release-0.2.7-evidence.md"]), /denied paths/);
    assert.throws(() => assertTarballAllowDeny("pkg", ["docs/release-0.2.7-evidence.md"]), /denied paths/);
    assert.throws(() => assertTarballAllowDeny("pkg", ["docs/api-page-template.md"]), /denied paths/);
    assert.throws(() => assertTarballAllowDeny("pkg", ["plans/079.md"]), /denied paths/);
    assert.throws(() => assertTarballAllowDeny("pkg", ["dist/index.js.map"]), /denied paths/);
    assert.throws(() => assertTarballAllowDeny("pkg", ["dist/__tests__/x.test.js"]), /denied paths/);
    assert.ok(assertTarballAllowDeny("pkg", ["dist/index.js", "docs/index.md", "README.md", "CHANGELOG.md"]));
  });

  it("tarball deny list rejects unexpected file types and credential material", () => {
    for (const path of [
      "dist/native.node",
      "vendor/libcrypto.so",
      "bin/tool.exe",
      "dist/credentials.pem",
      "config/service-account.key",
      "cert/server.p12",
    ]) {
      assert.throws(() => assertTarballAllowDeny("pkg", [path]), /denied paths/, `${path} must be denied`);
    }
    assert.ok(assertTarballAllowDeny("pkg", ["dist/index.d.ts", "package.json", "LICENSE"]));
  });

  it("publish_uses_npm_oidc_with_prepacked_tarball", () => {
    const pkg = { path: "packages/core", manifest: { name: "@arnilo/prism-sample" } };
    const args = publishArgs(pkg, "0.13.0");
    assert.equal(args[0], "publish");
    assert.ok(args[1].endsWith("/arnilo-prism-sample-0.13.0.tgz"), `must name the prepacked tarball: ${args[1]}`);
    // npm reads a bare `dir/file.tgz` as a GitHub shorthand and refuses it (v0.13.0 run 43070804747).
    assert.ok(/^(\.\/|\.\.\/|\/)/.test(args[1]), `npm needs a path prefix to read a local file: ${args[1]}`);
    assert.equal(publishArgs(pkg, "0.13.0", { artifactsDir: "/abs/out" })[1], "/abs/out/arnilo-prism-sample-0.13.0.tgz");
    assert.ok(!args.includes("--provenance"), "local publishing has no OIDC provenance");
    assert.ok(publishArgs(pkg, "0.13.0", { provenance: true }).includes("--provenance"), "CI publishes attested bytes with npm OIDC");
    assert.ok(!args.some((arg) => arg.includes("packages/core")), "must never publish a package directory");
    assert.ok(publishArgs(pkg, "0.13.0", { dryRun: true }).includes("--dry-run"));
    assert.deepEqual(publishArgs(pkg, "0.13.0", { registry: "https://example.test" }).slice(-2), ["--registry", "https://example.test"]);
    assert.equal(tarballName("@arnilo/prism", "0.13.0"), "arnilo-prism-0.13.0.tgz");
  });

  it("baseline names are filesystem-safe", () => {
    assert.equal(baselineName("@arnilo/prism"), "arnilo__prism.txt");
    assert.equal(baselineName("@arnilo/prism-browser"), "arnilo__prism-browser.txt");
  });

  it("parseDeclarationFile ignores comment-free multi-line signatures by collapsing", () => {
    const dir = fixture();
    const file = join(dir, "dist/x.d.ts");
    writeFileSync(file, "export declare function multi(\n  a: string,\n  b: number\n): Promise<void>;\n");
    const { locals } = parseDeclarationFile(file);
    assert.match(locals.get("multi"), /multi\( a: string, b: number \): Promise<void>/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("lockfile drift is reported: workspace version mismatch and a missing path", () => {
    const { dir, release } = lockstepFixture();
    const lockPath = join(dir, "bun.lock");
    const original = readFileSync(lockPath, "utf8");
    writeFileSync(lockPath, original.replace('"version":"0.5.7"', '"version":"0.5.6"'));
    assert.throws(() => validateRelease(release, "0.5.7"), /bun\.lock packages\/core version is 0\.5\.6, expected 0\.5\.7/);
    writeFileSync(lockPath, original.replace('    "packages/core": {"name":"@arnilo/prism-sample","version":"0.5.7"},\n', ""));
    assert.throws(() => validateRelease(release, "0.5.7"), /bun\.lock missing packages\/core/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("lockstep range gate accepts exact and caret pins at the cut version", () => {
    const exact = lockstepFixture({ range: "0.5.7" });
    assert.deepEqual(runGates({ release: exact.release, version: "0.5.7", skipTarball: true }), {
      version: "0.5.7",
      updated: false,
      packages: 3,
    });
    rmSync(exact.dir, { recursive: true, force: true });

    const caret = lockstepFixture({ range: "^0.5.7" });
    assert.equal(runGates({ release: caret.release, version: "0.5.7", skipTarball: true }).packages, 3);
    rmSync(caret.dir, { recursive: true, force: true });
  });

  it("lockstep range gate rejects a skewed range that still satisfies semver", () => {
    const { dir, release } = lockstepFixture({ range: "^0.5.5" });
    // Positive control: the old satisfaction check accepts the skew, so a
    // rejection here can only come from the exact-pin lockstep gate.
    assert.ok(satisfiesInternalRange("^0.5.5", "0.5.7"), "lax check would have accepted ^0.5.5");
    assert.throws(
      () => runGates({ release, version: "0.5.7", skipTarball: true }),
      /ranges: @arnilo\/prism peerDependencies\.@arnilo\/prism-sample is \^0\.5\.5, expected 0\.5\.7[\s\S]*@arnilo\/prism-memory-core peerDependencies\.@arnilo\/prism is \^0\.5\.5, expected 0\.5\.7/,
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("compat baselines are current for every package with a built dist/", () => {
    // The release gate's compat leg, runnable without the coverage-evidence preflight
    // (`bun scripts/release.mjs gate` stops at checkReleaseEvidence before reaching it).
    // A stale baseline is a red gate, so this suite fails here rather than at release time.
    const release = loadRelease(join(import.meta.dirname, ".."));
    const stale = [];
    for (const pkg of release.packages) {
      const distDir = join(release.root, pkg.path, "dist");
      if (!existsSync(distDir)) continue; // manifest-only profiles ship no code
      const baselinePath = join(release.root, BASELINE_DIR, baselineName(pkg.manifest.name));
      const diff = diffSurface(
        extractPackageSurface(join(release.root, pkg.path), pkg.manifest).surface,
        parseSurface(readFileSync(baselinePath, "utf8")),
      );
      if (!diff.removed.length && !diff.changed.length) continue;
      if (pkg.experimental) continue; // plan 215 Task 2: the gate reports an experimental drift and never fails on it
      stale.push(
        `${pkg.manifest.name} ${[
          diff.removed.length ? `removed: ${diff.removed.join(", ")}` : "",
          diff.changed.length ? `changed: ${diff.changed.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("; ")}`,
      );
    }
    assert.equal(
      stale.length,
      0,
      `compat baseline stale — review the removals against their owning plans, then run\n  bun scripts/release.mjs gate --version <line> --update-baseline\n${stale.join("\n")}`,
    );
  });

  it("gate_refuses_non_bun_runtime", () => {
    const root = join(import.meta.dirname, "..");
    const result = spawnSync("node", ["scripts/release.mjs", "gate"], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1, `node must exit 1; got ${result.status}\n${result.stderr}`);
    assert.match(result.stderr, /bun scripts\/release\.mjs gate/);
  });

  // Two source-export packages whose TypeScript does not compile, plus the shared
  // packages config. A single gate run must name both, not stop at the first emit.
  function emitFixture() {
    const root = mkdtempSync(join(import.meta.dirname, "..", ".gate-fixture-"));
    writeFileSync(
      join(root, "tsconfig.packages.json"),
      `${JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true } })}\n`,
    );
    const packages = [];
    for (const name of ["alpha", "beta"]) {
      const path = `packages/${name}`;
      mkdirSync(join(root, path, "src"), { recursive: true });
      const manifest = { name: `@arnilo/prism-${name}`, version: "1.0.0", exports: { ".": "./src/index.ts" } };
      writeFileSync(join(root, path, "package.json"), `${JSON.stringify(manifest)}\n`);
      writeFileSync(join(root, path, "src", "index.ts"), 'export const broken: number = "not a number";\n');
      packages.push({ path, manifest });
    }
    const release = { root, packages, byName: new Map(), validate: () => {}, validateIndependent: () => {} };
    release.byName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]));
    return { root, release };
  }

  it("gate_collects_every_emit_failure", () => {
    const { root, release } = emitFixture();
    try {
      let error;
      try {
        runGates({ release, version: "1.0.0", skipTarball: true });
      } catch (caught) {
        error = caught;
      }
      assert.ok(error, "the gate must fail when a declaration emit fails");
      assert.match(error.message, /@arnilo\/prism-alpha declaration emit failed/);
      assert.match(error.message, /@arnilo\/prism-beta declaration emit failed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Plan 215 Task 2: two source-export packages with the same surface and a baseline that carries a
  // removed export and a changed signature. Only the experimental one may drift without failing.
  function compatFixture() {
    const root = mkdtempSync(join(import.meta.dirname, "..", ".gate-fixture-"));
    writeFileSync(
      join(root, "tsconfig.packages.json"),
      `${JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true } })}\n`,
    );
    const packages = [];
    for (const [name, experimental] of [
      ["alpha", false],
      ["beta", true],
    ]) {
      const path = `packages/${name}`;
      mkdirSync(join(root, path, "src"), { recursive: true });
      const manifest = {
        name: `@arnilo/prism-${name}`,
        version: experimental ? "1.0.0-experimental.0" : "1.0.0",
        exports: { ".": "./src/index.ts" },
      };
      writeFileSync(join(root, path, "package.json"), `${JSON.stringify(manifest)}\n`);
      writeFileSync(join(root, path, "src", "index.ts"), "export const kept: number = 1;\nexport const moved: number = 2;\n");
      packages.push({ path, manifest, experimental });
    }
    const release = { root, packages, byName: new Map(), validate: () => {}, validateIndependent: () => {} };
    release.byName = new Map(packages.map((pkg) => [pkg.manifest.name, pkg]));
    // Record the real surface as the baseline, then make it disagree with the source.
    runGates({ release, version: "1.0.0", skipTarball: true, updateBaseline: true });
    for (const pkg of packages) {
      const file = join(root, BASELINE_DIR, baselineName(pkg.manifest.name));
      const text = readFileSync(file, "utf8").replace(/^\. moved\t.*$/m, ". moved\tconst moved: string");
      writeFileSync(file, `${text}. gone\tconst gone: number\n`);
    }
    return { root, release, packages };
  }

  it("compat_experimental_changes_never_fail", () => {
    const { root, release, packages } = compatFixture();
    try {
      // Both packages carry the same drift (one removal, one changed signature). The stable one fails the gate.
      assert.throws(
        () => runGates({ release, version: "1.0.0", skipTarball: true }),
        (error) => {
          assert.match(error.message, /compat: @arnilo\/prism-alpha removed: gone; changed: moved/);
          assert.doesNotMatch(error.message, /prism-beta/, "the experimental package is not a failure");
          return true;
        },
      );
      // The experimental package alone is reported in its own section and passes.
      const report = runGates({ release, version: "1.0.0", skipTarball: true, packageName: "@arnilo/prism-beta" });
      assert.deepEqual(report.experimental, ["@arnilo/prism-beta removed: gone; changed: moved"]);
      // The same package is a failure once it leaves the experimental list.
      packages[1].experimental = false;
      assert.throws(
        () => runGates({ release, version: "1.0.0", skipTarball: true, packageName: "@arnilo/prism-beta" }),
        /compat: @arnilo\/prism-beta removed: gone; changed: moved/,
      );
      // A missing baseline still fails an experimental package: baselines are kept, not skipped.
      packages[1].experimental = true;
      rmSync(join(root, BASELINE_DIR, baselineName("@arnilo/prism-beta")));
      assert.throws(
        () => runGates({ release, version: "1.0.0", skipTarball: true, packageName: "@arnilo/prism-beta" }),
        /compat: missing baseline .*arnilo__prism-beta\.txt/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("gate_cleans_types_dir", () => {
    const { root, release } = emitFixture();
    try {
      try {
        runGates({ release, version: "1.0.0", skipTarball: true });
      } catch {
        // expected: both emits fail
      }
      for (const name of ["alpha", "beta"]) {
        assert.equal(existsSync(join(root, "packages", name, ".types")), false, `${name} .types/ must be removed`);
        assert.equal(existsSync(join(root, "packages", name, ".types-tsconfig.json")), false, `${name} temp tsconfig must be removed`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("gate_tarball_lists_with_bun", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-pack-fixture-"));
    try {
      const pkgDir = join(root, "pkg");
      mkdirSync(join(pkgDir, "dist"), { recursive: true });
      mkdirSync(join(pkgDir, "__tests__"), { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        `${JSON.stringify({ name: "fixture-pkg", version: "1.0.0", files: ["dist", "__tests__"] })}\n`,
      );
      writeFileSync(join(pkgDir, "dist", "index.js"), "export {};\n");
      writeFileSync(join(pkgDir, "__tests__", "x.test.js"), "// test\n");
      const paths = packedFilePaths(root, "pkg");
      assert.ok(
        paths.some((path) => path.includes("__tests__")),
        `expected the packed test file in ${paths.join(", ")}`,
      );
      assert.throws(() => assertTarballAllowDeny("fixture-pkg", paths), /denied paths/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("gate_rejects_duplicate_lock_keys", () => {
    const text =
      '{\n  "workspaces": {\n    "packages/core": { "name": "@arnilo/prism-sample", "version": "1.0.0" },\n    "packages/core": { "name": "@arnilo/prism-sample", "version": "1.0.0" },\n  },\n}\n';
    assert.throws(() => parseBunLock(text), /duplicate keys: packages\/core/);
  });

  it("release_workflow_publishes_attested_tarballs", () => {
    const yml = readFileSync(join(import.meta.dirname, "..", ".github/workflows/release.yml"), "utf8");
    assert.match(yml, /bun scripts\/release\.mjs pack --destination release-artifacts/);
    assert.match(yml, /subject-path: release-artifacts\/\*\.tgz/);
    assert.match(yml, /bun run release:publish/);
    assert.ok(!/\bnpm (pack|publish|sbom)\b/.test(yml), "the release job must invoke no npm");
  });

  it("release_workflow_runs_no_npm", () => {
    const yml = readFileSync(join(import.meta.dirname, "..", ".github/workflows/release.yml"), "utf8");
    const commands = yml
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && /\bnpm\s/.test(line));
    assert.deepEqual(commands, [], `release.yml must run no npm command: ${commands.join(" | ")}`);
  });

  it("sbom_from_bun_lock_passes_license_policy", () => {
    const root = join(import.meta.dirname, "..");
    const policy = JSON.parse(readFileSync(join(root, "security/license-policy.json"), "utf8"));
    const sbom = buildSbom(root);
    const result = verifySbom(sbom, policy);
    assert.ok(result.packages > 100, `expected the installed tree, got ${result.packages}`);
    const undeclared = {
      ...sbom,
      packages: [...sbom.packages, { name: "fixture-no-license", versionInfo: "1.0.0", licenseDeclared: "NOASSERTION" }],
    };
    assert.throws(() => verifySbom(undeclared, policy), /fixture-no-license/);
  });

  // Plan 173 Task 7: the reference host's scenario suite is a release gate leg, runs after
  // client-neutrality, and stays offline (no secret env, no skipped scenario).
  const APP = join(import.meta.dirname, "..", "apps", "prism-agent");
  const appManifest = JSON.parse(readFileSync(join(APP, "package.json"), "utf8"));

  it("release_gate_runs_reference_host_scenarios", () => {
    const leg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).scripts["release:gate"];
    const neutrality = leg.indexOf("check-client-neutrality.mjs");
    const app = leg.indexOf("--filter @arnilo/prism-agent test");
    const gate = leg.indexOf("release.mjs gate");
    assert.ok(neutrality !== -1, "release:gate must run check-client-neutrality");
    assert.ok(app !== -1, "release:gate must run the reference host suite");
    assert.ok(app > neutrality, "the reference host leg must run after check-client-neutrality");
    assert.ok(gate > app, "the reference host leg must run before release.mjs gate");
    assert.equal(appManifest.scripts.test, "bun ../../scripts/with-build-lock.mjs --shared bun test --parallel=4 --timeout=0 src");
    const workspace = STAGES.find((stage) => stage.name === "workspace suites");
    assert.ok(
      workspace?.parallel?.some((leaf) => leaf.name === "apps/prism-agent"),
      "run-all-tests must cover apps/prism-agent through the workspace glob",
    );
  });

  it("reference_host_hermetic_suite_has_no_skips", () => {
    const offenders = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name === "live-provider-journey.test.ts")
          continue; // Live service evidence has its own opt-in gate.
        else if (entry.name.endsWith(".ts") && /\b(?:test|it|describe)\.skip\s*\(/.test(readFileSync(path, "utf8"))) {
          offenders.push(relative(join(import.meta.dirname, ".."), path));
        }
      }
    };
    walk(join(APP, "src", "__tests__"));
    assert.deepEqual(offenders, [], `reference-host scenarios must fail, not skip: ${offenders.join(", ")}`);
  });

  it("reference_host_suite_reads_no_secret_env", () => {
    const leg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).scripts["release:gate"];
    const secretEnv = /PRISM_[A-Z0-9_]*(?:KEY|TOKEN|SECRET)|API_KEY/;
    assert.doesNotMatch(leg, secretEnv, "the release:gate leg must set no secret env");
    assert.doesNotMatch(appManifest.scripts.test, secretEnv, "the app test script must read no secret env");
  });

  // Plan 174 Task 10: the kernel size budget is step 4 of runGates, and the constraint
  // tests ride the root suite stage `release:gate` runs.
  const REPO = join(import.meta.dirname, "..");
  const repoScripts = () => JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).scripts;
  const publishableNames = () => {
    const manifest = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    return [
      manifest.name,
      ...publishableWorkspaceDirs(REPO, manifest.workspaces).map((dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name),
    ];
  };

  // Plan 174 Task 11: the gate must cover the whole publishable set, not the set someone
  // remembered to list.
  it("release_gate_covers_every_publishable_workspace", () => {
    const expected = publishableNames().sort();
    assert.ok(expected.length >= 7, `expected the publishable set, found ${expected.length}`);
    const release = loadRelease(REPO);
    assert.deepEqual(
      release.packages.map((pkg) => pkg.manifest.name).sort(),
      expected,
      "loadRelease must name exactly the publishable workspaces plus the root",
    );

    // Negative control: a workspace the globs gain is picked up with no list to edit.
    const dir = mkdtempSync(join(tmpdir(), "prism-gate-set-"));
    try {
      mkdirSync(join(dir, "packages", "sample"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        `${JSON.stringify({ name: "@arnilo/prism", version: "1.0.0", private: true, workspaces: ["packages/*"] }, null, 2)}\n`,
      );
      writeFileSync(
        join(dir, "packages", "sample", "package.json"),
        `${JSON.stringify({ name: "@arnilo/prism-sample", version: "1.0.0" }, null, 2)}\n`,
      );
      writeFileSync(
        join(dir, "bun.lock"),
        `{\n  "lockfileVersion": 2,\n  "workspaces": {\n    "": { "name": "@arnilo/prism" },\n  },\n}\n`,
      );
      assert.deepEqual(
        loadRelease(dir)
          .packages.map((pkg) => pkg.manifest.name)
          .sort(),
        ["@arnilo/prism", "@arnilo/prism-sample"],
        "a newly globbed workspace must enter the release set",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("release_gate_runs_driver_process_adapter_conformance_and_vendor_neutrality", () => {
    const leg = repoScripts()["release:gate"];
    const order = [
      "release-skip-manifest.mjs",
      "check-client-neutrality.mjs",
      "--filter @arnilo/prism-agent test",
      "--filter @arnilo/prism-hosts test",
      "examples/adapters/conformance.ts",
      "src/__tests__/driver-kit-vendor-neutral.test.ts",
      "src/__tests__/kernel-constraints.test.ts",
      "release.mjs gate",
    ];
    let cursor = -1;
    for (const part of order) {
      const at = leg.indexOf(part);
      assert.ok(at === -1 ? false : at > cursor, `release:gate must run ${part} after the previous leg, and only once`);
      cursor = at;
    }
    assert.equal(leg.match(/release\.mjs gate/g)?.length, 1, "release:gate runs the gate once, last");
    // The conformance leg is the reference-adapter run, so it must fail the gate when a leg fails.
    const conformance = readFileSync(join(REPO, "examples", "adapters", "conformance.ts"), "utf8");
    assert.match(conformance, /process\.exitCode = 1/, "the adapter conformance leg must exit non-zero on failure");
    for (const file of [
      "src/__tests__/driver-kit-vendor-neutral.test.ts",
      "src/__tests__/kernel-constraints.test.ts",
      "examples/adapters/conformance.ts",
    ])
      assert.ok(existsSync(join(REPO, file)), `${file} is a release:gate leg and must exist`);
  });

  // Plan 174 Task 11: a baseline for a workspace that no longer exists is dead weight in the
  // release path — but the 0.3.3 legacy-registry record reads one per retired/folded/draft
  // entry (`scripts/package-map.mjs` `retiredPackages`), so those are freeze literals.
  it("no_compat_baseline_without_workspace", () => {
    const live = new Set(publishableNames());
    // The 0.3.3 baseline union: retained 7 + retired 55 + office drafts 3 (the sets
    // `package-map.test.mjs` builds from the map). Those baselines are the symbol
    // source for the legacy-registry records, so they are freeze literals, not orphans.
    const legacy = new Set([
      ...CONSOLIDATION_SPEC.activePackages.map((entry) => entry.name),
      ...CONSOLIDATION_SPEC.retiredPackages.map((entry) => entry.name),
      ...CONSOLIDATION_SPEC.officeDrafts.map((entry) => entry.name),
    ]);
    const files = readdirSync(join(REPO, BASELINE_DIR)).filter((file) => file.endsWith(".txt"));
    const orphans = files.filter((file) => {
      const name = `@arnilo/${file.slice("arnilo__".length, -4)}`;
      return !live.has(name) && !legacy.has(name);
    });
    assert.deepEqual(orphans, [], `compat baseline with no live workspace and no legacy-registry record:\n${orphans.join("\n")}`);
    const missing = [...live].map(baselineName).filter((file) => !files.includes(file));
    assert.deepEqual(missing, [], `every publishable workspace needs a compat baseline:\n${missing.join("\n")}`);
  });

  it("kernel_budget_breach_fails_gate", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-kernel-budget-"));
    mkdirSync(join(root, "src"), { recursive: true });
    // No types/main/exports, so the compat phase has nothing to diff and the pack is the only work.
    writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "@arnilo/prism", version: "1.0.0" })}\n`);
    const pkg = { path: ".", manifest: JSON.parse(readFileSync(join(root, "package.json"), "utf8")) };
    const release = { root, packages: [pkg], byName: new Map([[pkg.manifest.name, pkg]]), validate: () => {} };
    const kernelBudget = {
      packedBytes: { ceiling: 1 },
      unpackedBytes: { ceiling: 1e9 },
      fileCount: { ceiling: 1e6 },
      rootExports: { ceiling: 1e6 },
      sourceLines: { ceiling: 1e6 },
    };
    try {
      assert.throws(
        () => runGates({ release, version: "1.0.0", kernelBudget }),
        /kernel packedBytes grew: measured \d+ vs ceiling 1 \(\+\d+\)/,
      );
      // Positive control: the same run passes when the ceiling fits, so the failure above is the budget.
      assert.ok(runGates({ release, version: "1.0.0", kernelBudget: { ...kernelBudget, packedBytes: { ceiling: 1e9 } } }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("budget_overrun_rejected", () => {
    const root = mkdtempSync(join(tmpdir(), "prism-budget-overrun-"));
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, "scripts"), { recursive: true });
      mkdirSync(join(root, "packages", "extensions"), { recursive: true });
      writeFileSync(join(root, "src", "index.ts"), "export const alpha = 1;\nexport const beta = 2;\n");
      writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "@arnilo/prism", version: "1.0.0", files: ["src"] })}\n`);
      writeFileSync(
        join(root, "packages", "extensions", "package.json"),
        `${JSON.stringify({ name: "@arnilo/prism-extensions", version: "1.0.0" })}\n`,
      );
      writeFileSync(
        join(root, "scripts", "bundles.json"),
        `${JSON.stringify({
          bundles: [{ name: "@arnilo/prism-extensions", dir: "packages/extensions", line: "independent", subpaths: [] }],
        })}\n`,
      );
      const kernelPkg = { path: ".", manifest: JSON.parse(readFileSync(join(root, "package.json"), "utf8")) };
      const extPkg = {
        path: "packages/extensions",
        manifest: JSON.parse(readFileSync(join(root, "packages", "extensions", "package.json"), "utf8")),
      };
      const release = {
        root,
        packages: [kernelPkg, extPkg],
        byName: new Map([
          [kernelPkg.manifest.name, kernelPkg],
          [extPkg.manifest.name, extPkg],
        ]),
        validate: () => {},
        validateIndependent: () => {},
      };
      const looseKernel = {
        packedBytes: { ceiling: 1e9 },
        unpackedBytes: { ceiling: 1e9 },
        fileCount: { ceiling: 1e6 },
        rootExports: { ceiling: 1e6 },
        sourceLines: { ceiling: 1e6 },
      };
      const looseBundles = {
        extensions: {
          packedBytes: { baseline: 1e9, tolerance: 0.05 },
          unpackedBytes: { baseline: 1e9, tolerance: 0.05 },
        },
      };
      // Positive control: within every enforced bound passes.
      assert.ok(runGates({ release, version: "1.0.0", kernelBudget: looseKernel, bundleBudgets: looseBundles }));
      // Every one of the five kernel bounds fails closed when exceeded by 1.
      for (const metric of ["packedBytes", "unpackedBytes", "fileCount", "rootExports", "sourceLines"]) {
        assert.throws(
          () =>
            runGates({
              release,
              version: "1.0.0",
              kernelBudget: { ...looseKernel, [metric]: { ceiling: 1 } },
              bundleBudgets: looseBundles,
            }),
          new RegExp(`kernel ${metric} grew: measured \\d+ vs ceiling 1 \\(\\+\\d+\\)`),
          `kernel ${metric} overrun must fail runGates`,
        );
      }
      // Both bundle tarball bounds fail closed when exceeded past baseline * (1 + tolerance).
      for (const field of ["packedBytes", "unpackedBytes"]) {
        assert.throws(
          () =>
            runGates({
              release,
              version: "1.0.0",
              kernelBudget: looseKernel,
              bundleBudgets: {
                extensions: {
                  ...looseBundles.extensions,
                  [field]: { baseline: 1, tolerance: 0.05 },
                },
              },
            }),
          new RegExp(`tarball: @arnilo/prism-extensions: ${field} \\d+ exceeds bundle budget`),
          `bundle ${field} overrun must fail runGates`,
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("release_gate_reaches_the_kernel_budget_and_constraint_tests", () => {
    assert.match(repoScripts()["release:gate"], /release\.mjs gate/, "release:gate must reach runGates, whose step 4 is the kernel budget");
    const kernel = JSON.parse(readFileSync(join(REPO, "scripts", "budgets.json"), "utf8")).kernel;
    assert.deepEqual(
      ["packedBytes", "unpackedBytes", "fileCount", "rootExports", "sourceLines"].filter(
        (metric) => typeof kernel?.[metric]?.ceiling !== "number",
      ),
      [],
      "budgets.json kernel must record a ceiling per metric",
    );
    const stage = STAGES.find((entry) => entry.name === "root suites");
    assert.equal(stage?.args.at(-1), "src", "the root suite stage must cover src/");
    assert.ok(
      existsSync(join(REPO, "src", "__tests__", "kernel-constraints.test.ts")),
      "the kernel constraint tests must live in the root suite stage",
    );
  });
});

// Plan 224 Task 10: the per-bundle versioning decision for the 0.13.0 cut. A new bundle must take a
// versioning decision here before it can ship, so this fails when one is added without one.
describe("per-bundle versioning after 0.13", () => {
  it("independent_packages_after_0_13", () => {
    const data = JSON.parse(readFileSync("scripts/independent-packages.json", "utf8"));
    const kernel = "@arnilo/prism";
    const hosts = "@arnilo/prism-hosts";
    const published = new Set(loadRelease().packages.map((pkg) => pkg.manifest.name));
    const independent = new Set(data.packages);
    const experimental = new Set(data.experimental ?? []);
    // Plan 240 Task 7 (owner D1): the memory-system bundle joins the independent stable lines at 0.14.0.
    assert.deepEqual([...independent].sort(), [
      "@arnilo/prism-ai",
      "@arnilo/prism-extensions",
      "@arnilo/prism-memory-system",
      "@arnilo/prism-tools",
    ]);
    assert.deepEqual([...experimental], ["@arnilo/prism-knowledge"]);
    assert.ok(!independent.has(hosts), "hosts stays on the kernel line");
    assert.ok(!independent.has(kernel), "the kernel is the lockstep line");
    for (const name of experimental) assert.ok(published.has(name) && !independent.has(name), `${name} is an experimental bundle`);
    for (const name of published) {
      if (name === kernel || name === hosts || independent.has(name) || experimental.has(name)) continue;
      assert.fail(`${name} has no versioning decision: list it in scripts/independent-packages.json or keep it on the kernel line`);
    }
  });
});

// Plan 260.2 Task 9 (owner decision, Task 1): a package whose only change since the baseline tag is
// its own CHANGELOG.md (the release closure's dated sections) is unchanged and needs no bump.
describe("changelog-only package diffs", () => {
  it("changelog_only_diff_is_unchanged", () => {
    const { dir } = lockstepFixture();
    const git = (...args) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    };
    try {
      writeFileSync(join(dir, "packages/core/CHANGELOG.md"), "# Changelog\n");
      git("init", "-q");
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "base");
      git("tag", "v0.5.7");
      writeFileSync(join(dir, "packages/core/CHANGELOG.md"), "# Changelog\n\n## [0.5.7] - 2026-12-20\n");
      // The root package spans the whole tree, so it changes and is bumped; that is not under test.
      const rootManifest = join(dir, "package.json");
      writeFileSync(rootManifest, readFileSync(rootManifest, "utf8").replace('"version": "0.5.7"', '"version": "0.5.8"'));
      const names = (release) => changedPackages(release, { baseline: "v0.5.7" }).map((pkg) => pkg.manifest.name);
      assert.deepEqual(names(loadRelease(dir)), ["@arnilo/prism"]);
      assert.doesNotThrow(() => validateReleaseIndependent(loadRelease(dir), { baseline: "v0.5.7" }));
      writeFileSync(join(dir, "packages/core/index.js"), "export {};\n");
      git("add", "-A"); // git diff sees tracked files only; a release runs on a committed tree
      assert.deepEqual(names(loadRelease(dir)).sort(), ["@arnilo/prism", "@arnilo/prism-sample"]);
      assert.throws(
        () => validateReleaseIndependent(loadRelease(dir), { baseline: "v0.5.7" }),
        /@arnilo\/prism-sample changed since v0\.5\.7 .*bump required/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Plan 260.2 Task 10 (owner decision, 2026-12-21): `__tests__/` files are not packed either, so a
  // package whose changes are only its changelog and tests is unchanged too.
  it("tests_only_diff_is_unchanged", () => {
    const { dir } = lockstepFixture();
    const git = (...args) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    };
    try {
      mkdirSync(join(dir, "packages/core/src/__tests__"), { recursive: true });
      writeFileSync(join(dir, "packages/core/src/__tests__/a.test.js"), "// base\n");
      git("init", "-q");
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "base");
      git("tag", "v0.5.7");
      writeFileSync(join(dir, "packages/core/src/__tests__/a.test.js"), "// fixed\n");
      writeFileSync(join(dir, "packages/core/CHANGELOG.md"), "# Changelog\n");
      git("add", "-A");
      const rootManifest = join(dir, "package.json");
      writeFileSync(rootManifest, readFileSync(rootManifest, "utf8").replace('"version": "0.5.7"', '"version": "0.5.8"'));
      const names = (release) => changedPackages(release, { baseline: "v0.5.7" }).map((pkg) => pkg.manifest.name);
      assert.deepEqual(names(loadRelease(dir)), ["@arnilo/prism"]);
      assert.doesNotThrow(() => validateReleaseIndependent(loadRelease(dir), { baseline: "v0.5.7" }));
      writeFileSync(join(dir, "packages/core/src/__tests__.js"), "export {};\n");
      git("add", "-A"); // a shipped file whose name only starts like a test directory still counts
      assert.deepEqual(names(loadRelease(dir)).sort(), ["@arnilo/prism", "@arnilo/prism-sample"]);
      assert.throws(
        () => validateReleaseIndependent(loadRelease(dir), { baseline: "v0.5.7" }),
        /@arnilo\/prism-sample changed since v0\.5\.7 .*bump required/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Versioning and publish machinery on tmp fixtures: injected git/baseline seams, a fake registry, no network.
// From the retired phase30-release gate, which 0.16.0 repaired: the only cover of a resumed or mismatched publish.
function writeGraph(dir, pkgs) {
  const byPath = {};
  // Independent-line membership lives in release tooling data (scripts/independent-packages.json),
  // not in a manifest field, exactly as the real repository does it.
  const independent = new Set();
  for (const p of pkgs) {
    const manifest = {
      name: p.name,
      version: p.version,
      publishConfig: { access: "public" },
      ...(p.deps ? { dependencies: p.deps } : {}),
    };
    if (p.independent) independent.add(p.name);
    const rel = p.path === "." ? "package.json" : `${p.path}/package.json`;
    mkdirSync(join(dir, p.path), { recursive: true });
    writeFileSync(join(dir, rel), `${JSON.stringify(manifest, null, 2)}\n`);
    byPath[p.path === "." ? "" : p.path] = manifest;
  }
  // Bun lockfile shape (scripts/bun-lock.mjs): the root entry (`""`) carries no version.
  const workspaces = {};
  for (const [path, manifest] of Object.entries(byPath)) {
    workspaces[path] = path === "" ? { name: manifest.name } : { name: manifest.name, version: manifest.version };
  }
  const lock = { lockfileVersion: 1, workspaces };
  writeFileSync(join(dir, "bun.lock"), `${JSON.stringify(lock, null, 2)}\n`);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts", "independent-packages.json"), `${JSON.stringify({ packages: [...independent] })}\n`);
  return loadRelease(dir);
}

const CORE = "@arnilo/prism-core";
const CODING = "@arnilo/prism-coding-agent";
const ROOT = "@arnilo/prism";

function three(dir, { coreV, codingV, rootV, coreRange = "^0.3.0", codingRange = "^0.3.0" }) {
  return writeGraph(dir, [
    { path: "packages/core", name: CORE, version: coreV },
    { path: "packages/coding-agent", name: CODING, version: codingV, deps: { [CORE]: coreRange } },
    { path: ".", name: ROOT, version: rootV, deps: { [CORE]: coreRange, [CODING]: codingRange } },
  ]);
}

// Injectables: per-package changed flag + baseline version. No git required.
function seams(changedSet, baseline) {
  const gitDiff = (_root, _tag, path) => changedSet.has(path);
  const baselineVersion = () => baseline;
  return { gitDiff, baselineVersion, baseline: "v0.3.0" };
}

describe("release machinery: semver helpers", () => {
  it("satisfiesInternalRange: exact, caret, tilde on 0.x", () => {
    assert.ok(satisfiesInternalRange("^0.3.0", "0.3.0"));
    assert.ok(satisfiesInternalRange("^0.3.0", "0.3.9"));
    assert.ok(!satisfiesInternalRange("^0.3.0", "0.4.0"));
    assert.ok(!satisfiesInternalRange("^0.3.0", "0.2.9"));
    assert.ok(satisfiesInternalRange("~0.3.5", "0.3.9"));
    assert.ok(!satisfiesInternalRange("~0.3.5", "0.4.0"));
    assert.ok(satisfiesInternalRange("0.3.0", "0.3.0"));
    assert.ok(!satisfiesInternalRange("0.3.0", "0.3.1"));
    assert.ok(!satisfiesInternalRange("0.2.9", "0.3.0"), "exact 0.2.9 must not satisfy 0.3.0");
  });

  it("incrementVersion: patch/minor/major", () => {
    assert.equal(incrementVersion("0.3.0", "patch"), "0.3.1");
    assert.equal(incrementVersion("0.3.9", "minor"), "0.4.0");
    assert.equal(incrementVersion("0.3.0", "major"), "1.0.0");
    assert.throws(() => incrementVersion("not-a-version", "patch"));
    assert.throws(() => incrementVersion("0.3.0", "bogus"));
  });
});

describe("release machinery: explicit lockstep mode", () => {
  it("all-at-0.2.9 validates; mixed fails lockstep", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    const release = three(dir, { coreV: "0.2.9", codingV: "0.2.9", rootV: "0.2.9", coreRange: "0.2.9", codingRange: "0.2.9" });
    const order = validateRelease(release, "0.2.9");
    assert.deepEqual(order.map((p) => p.manifest.name).sort(), [CODING, CORE, ROOT].sort());
    const mixed = three(mkdtempSync(join(tmpdir(), "prism-rel-")), {
      coreV: "0.2.9",
      codingV: "0.3.0",
      rootV: "0.2.9",
      coreRange: "0.2.9",
      codingRange: "0.2.9",
    });
    assert.throws(() => validateRelease(mixed, "0.2.9"), /version is 0\.3\.0, expected 0\.2\.9/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("release machinery: independent version lines (plan 140)", () => {
  it("a lockstep cut validates and orders without the independent-line package", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    const release = writeGraph(dir, [
      { path: "packages/core", name: CORE, version: "0.3.1" },
      // The app owns its own line: 0.4.0 here, and it is not a 0.3.x participant.
      { path: "packages/app", name: "@arnilo/prism-app", version: "0.4.0", independent: true, deps: { [CORE]: "^0.3.0" } },
      { path: ".", name: ROOT, version: "0.3.1", deps: { [CORE]: "^0.3.1", "@arnilo/prism-app": "^0.4.0" } },
    ]);
    const order = validateRelease(release, "0.3.1").map((pkg) => pkg.manifest.name);
    assert.ok(!order.includes("@arnilo/prism-app"), "an independent package never ships with a lockstep cut");
    assert.deepEqual(order.slice(-1), [ROOT], "the root still publishes last");
    rmSync(dir, { recursive: true, force: true });
  });

  it("a lockstep cut still fails on a real lockstep drift", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    const release = writeGraph(dir, [
      { path: "packages/core", name: CORE, version: "0.3.0" },
      { path: "packages/app", name: "@arnilo/prism-app", version: "0.4.0", independent: true },
      { path: ".", name: ROOT, version: "0.3.0", deps: { [CORE]: "^0.3.0" } },
    ]);
    assert.throws(() => validateRelease(release, "0.3.1"), /expected 0\.3\.1/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("release machinery: independent validate", () => {
  it("mixed versions with ^0.3.0 peers validate when changed package bumped", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    const release = three(dir, { coreV: "0.3.0", codingV: "0.3.1", rootV: "0.3.0" });
    // coding-agent changed (0.3.1 is a bump from baseline 0.3.0); core + root unchanged at 0.3.0.
    const order = validateReleaseIndependent(release, seams(new Set(["packages/coding-agent"]), "0.3.0"));
    assert.deepEqual(order.map((p) => p.manifest.name).sort(), [CODING, CORE, ROOT].sort());
    rmSync(dir, { recursive: true, force: true });
  });

  it("unsatisfied peer range (^0.3.0 vs core 0.4.0) fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    const release = three(dir, { coreV: "0.4.0", codingV: "0.3.1", rootV: "0.3.0" });
    // core + coding changed (valid bumps from 0.3.0 baseline); ranges still fail vs core 0.4.0.
    assert.throws(
      () => validateReleaseIndependent(release, seams(new Set(["packages/core", "packages/coding-agent"]), "0.3.0")),
      /does not satisfy/,
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("changed package without a bump fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    const release = three(dir, { coreV: "0.3.0", codingV: "0.3.0", rootV: "0.3.0" });
    // coding-agent changed but version still 0.3.0 == baseline.
    assert.throws(
      () => validateReleaseIndependent(release, seams(new Set(["packages/coding-agent"]), "0.3.0")),
      /changed since.*but version is still 0\.3\.0 \(bump required\)/,
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("unchanged package with a new version fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    const release = three(dir, { coreV: "0.3.0", codingV: "0.3.1", rootV: "0.3.0" });
    // coding-agent unchanged but version 0.3.1 != baseline 0.3.0.
    assert.throws(
      () => validateReleaseIndependent(release, seams(new Set(), "0.3.0")),
      /unchanged since.*but version is 0\.3\.1 \(was 0\.3\.0\)/,
    );
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("release machinery: independent publish", () => {
  function fakeRegistry(published) {
    // published: Map<`${name}@${version}`, manifest | undefined>
    return async (url) => {
      const m = url.match(/\/([^/]+)\/([^/]+)$/);
      const name = decodeURIComponent(m[1]);
      const version = decodeURIComponent(m[2]);
      const key = `${name}@${version}`;
      const entry = published.get(key);
      if (!entry) return { status: 404 };
      return { status: 200, ok: true, json: async () => entry };
    };
  }

  it("publishes unpublished only; resume skips same manifest; different fields throw", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    const release = three(dir, { coreV: "0.3.0", codingV: "0.3.1", rootV: "0.3.0" });
    const opts = seams(new Set(["packages/coding-agent"]), "0.3.0"); // only coding-agent changed and bumped

    const published = new Map();
    const publishedNames = [];
    const report = await runRelease({
      release,
      independent: true,
      independentOptions: opts,
      mode: "publish",
      dryRun: true,
      fetcher: fakeRegistry(published),
      publisher: (pkg) => {
        publishedNames.push(pkg.manifest.name);
        published.set(`${pkg.manifest.name}@${pkg.manifest.version}`, {
          name: pkg.manifest.name,
          version: pkg.manifest.version,
          dependencies: pkg.manifest.dependencies,
        });
      },
    });
    assert.deepEqual(publishedNames, [CODING]);
    assert.deepEqual(
      report.packages.map((p) => p.name),
      [CODING],
    );
    assert.equal(
      report.packages.every((p) => p.status === "dry-run" || p.status === "published"),
      true,
    );

    // Resume: every package already published with same fields -> all skipped, nothing republished.
    publishedNames.length = 0;
    const resume = await runRelease({
      release,
      independent: true,
      independentOptions: opts,
      mode: "publish",
      resume: true,
      dryRun: true,
      fetcher: fakeRegistry(published),
      publisher: (pkg) => {
        publishedNames.push(pkg.manifest.name);
      },
    });
    assert.equal(publishedNames.length, 0, "resume must not republish same-manifest packages");
    const codingStatus = resume.packages.find((p) => p.name === CODING).status;
    assert.equal(codingStatus, "skipped", "resume must skip already-published same-manifest package");

    // Different release fields -> throw (cannot republish with different deps).
    const tampered = new Map(published);
    tampered.set(`${CODING}@0.3.1`, { name: CODING, version: "0.3.1", dependencies: { [CORE]: "^0.2.9" } });
    await assert.rejects(
      () =>
        runRelease({
          release,
          independent: true,
          independentOptions: opts,
          mode: "publish",
          resume: true,
          dryRun: true,
          fetcher: fakeRegistry(tampered),
          publisher: () => {},
        }),
      /already exists on the registry/,
    );
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("release machinery: independent default", () => {
  it("defaults check/publish/gate to independent and requires explicit lockstep", () => {
    assert.equal(parseArgs(["check"]).independent, true);
    assert.equal(parseArgs(["publish"]).independent, true);
    assert.equal(parseArgs(["gate"]).independent, true);
    assert.equal(parseArgs(["check", "--lockstep", "--version", "0.3.0"]).independent, undefined);
    assert.throws(() => parseArgs(["check", "--version", "0.3.0"]), /--independent and --version are mutually exclusive/);
    assert.throws(() => parseArgs(["check", "--lockstep"]), /--lockstep requires --version/);
  });

  it("accepts caret ranges in explicit lockstep validation", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    three(dir, { coreV: "0.3.0", codingV: "0.3.0", rootV: "0.3.0" });
    const manifest = JSON.parse(readFileSync(join(dir, "packages/coding-agent/package.json"), "utf8"));
    manifest.dependencies[CORE] = "^0.3.0";
    writeFileSync(join(dir, "packages/coding-agent/package.json"), JSON.stringify(manifest));
    assert.doesNotThrow(() => validateRelease(loadRelease(dir), "0.3.0"));
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("release machinery: single-package bump", () => {
  it("bumpPackage increments only the named manifest", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-rel-"));
    const release = three(dir, { coreV: "0.3.0", codingV: "0.3.0", rootV: "0.3.0" });
    const result = bumpPackage(release, CODING, "patch");
    assert.equal(result.from, "0.3.0");
    assert.equal(result.to, "0.3.1");
    const coding = JSON.parse(readFileSync(join(dir, "packages/coding-agent/package.json"), "utf8"));
    const core = JSON.parse(readFileSync(join(dir, "packages/core/package.json"), "utf8"));
    assert.equal(coding.version, "0.3.1");
    assert.equal(core.version, "0.3.0", "untouched manifest must not change");
    assert.throws(() => bumpPackage(release, "@arnilo/nope", "patch"), /unknown package/);
    rmSync(dir, { recursive: true, force: true });
  });
});
