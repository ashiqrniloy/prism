import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error stdlib-only bundle tooling.
import { activeBundles } from "../../scripts/bundles.mjs";
// @ts-expect-error stdlib-only release tooling.
import { loadRelease } from "../../scripts/release.mjs";
// @ts-expect-error stdlib-only release gate scripts intentionally ship as runnable JavaScript.
import { assertTarballAllowDeny } from "../../scripts/release-gates.mjs";
import { createAgent, KERNEL_API_LEVEL } from "../index.js";
import { parseRange, parseVersion, satisfies } from "../packages/semver.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

// Plan 071 Task 1 (plan 070 FA 10): the release version has one source — the root
// manifest, which the lockstep cut rewrites first — so every claim surface in this
// suite derives from it instead of hardcoding the cut. `scripts/version-literal-gate.test.mjs`
// asserts the same surfaces (manifests, caret ranges, lockfile, version constant).
/** The kernel peer window every native package admits: the whole 0.x line, floored at the API-level cut. */
const KERNEL_PEER = "^0.17.0";
/**
 * A code package on the lockstep line pins the core at the caret of the current version. A package
 * that owns its version line (scripts/independent-packages.json) pins the same 0.x line at a floor:
 * a lockstep cut that rewrote it would change an already-published manifest, and the next release
 * --resume would then refuse because the local manifest no longer matches the registry's.
 */
const independentFile = JSON.parse(readFileSync(join(repoRoot, "scripts", "independent-packages.json"), "utf8")) as {
  packages: string[];
  experimental?: string[];
};
const INDEPENDENT_LINES = new Set(independentFile.packages);
/** The experimental memory line (plan 215 Task 2): independent too, but on `x.y.z-experimental.N` and the kernel window peer. */
const EXPERIMENTAL_LINES = new Set(independentFile.experimental ?? []);
// Plan 224 Phase 11: an independent bundle still peers the kernel's 0.x API window (docs/compatibility.md),
// the same as every code package; only its pins into other independent lines are cut-line claims.
const corePin = (owner: string, range: string | undefined): string | undefined => {
  if (!INDEPENDENT_LINES.has(owner)) return range;
  assert.equal(range, KERNEL_PEER, `${owner} must peer the core with the kernel's minor, got ${range}`);
  return range;
};

// ponytail: data-driven guard; one entry per published package, drive every assertion from this list
const packages: Array<{
  dir: string;
  name: string;
  isCore?: boolean;
  isSubpaths?: boolean;
  isMeta?: boolean;
  /** Publishes TypeScript source (`./src/index.ts`) instead of `dist`. */
  sourceExport?: boolean;
  /** Also publishes a TypeScript `bin/` entrypoint (source package). */
  sourceBin?: boolean;
  /** Ships generated reference data under `data/`, including verbatim example sources (plan 215 Task 14). */
  shipsData?: boolean;
}> = loadRelease(repoRoot)
  .packages.filter((pkg: { manifest: { private?: boolean } }) => !pkg.manifest.private)
  .map((pkg: { path: string; manifest: { name: string; bin?: unknown } }) => ({
    dir: pkg.path,
    name: pkg.manifest.name,
    isCore: pkg.path === ".",
    sourceExport: true,
    sourceBin: !!pkg.manifest.bin,
    shipsData: pkg.path === "packages/hosts",
  }));

const deniedPatterns: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /__tests__\//, label: "compiled tests" },
  { pattern: /\.map$/, label: "source maps" },
  { pattern: /\.tsbuildinfo$/, label: "tsbuildinfo" },
  { pattern: /^src\//, label: "source" },
  { pattern: /^plans\//, label: "plans" },
  { pattern: /^\.agents\//, label: "agents" },
  { pattern: /^roadmap\.md$/, label: "roadmap" },
  { pattern: /tsconfig/, label: "tsconfig" },
  { pattern: /^packages\//, label: "workspace packages" },
  { pattern: /^examples\//, label: "examples" },
];

function isSourceTs(path: string): boolean {
  return path.endsWith(".ts") && !path.endsWith(".d.ts");
}

const packCache = new Map<string, string[]>();

function getPackList(dir: string, name: string): string[] {
  const cached = packCache.get(dir);
  if (cached) return cached;
  const result = spawnSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: join(repoRoot, dir),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  assert.equal(result.status, 0, `npm pack --dry-run failed for ${name} (status ${result.status})`);
  // npm 12 emits an object keyed by package name; npm 11 and earlier emitted an array of entries.
  type PackEntry = { readonly files: readonly { readonly path: string }[] };
  const parsed = JSON.parse(result.stdout) as PackEntry[] | Record<string, PackEntry>;
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed);
  const files = (entries[0]?.files ?? []).map((file) => file.path);
  packCache.set(dir, files);
  return files;
}

function readPkg(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8"));
}

/**
 * Every publishable workspace's manifest, read from the root `workspaces` globs (the authority), plus
 * the root manifest itself. Private apps are excluded: nothing publishes them and they declare no
 * `@arnilo/prism` peer.
 */
function workspaceManifests(): Array<{ dir: string; manifest: Record<string, unknown> }> {
  const root = readPkg(".");
  const dirs = loadRelease(repoRoot)
    .packages.filter((pkg: { path: string }) => pkg.path !== ".")
    .map((pkg: { path: string }) => pkg.path);
  return [{ dir: ".", manifest: root }, ...dirs.map((dir: string) => ({ dir, manifest: readPkg(dir) }))];
}

describe("packaging guard", () => {
  for (const pkg of packages) {
    describe(pkg.name, () => {
      it("ships no tests, maps, source, plans, or internal files", () => {
        const files = getPackList(pkg.dir, pkg.name);
        const junk = files.filter((f) => {
          // Checked-in init templates intentionally include *.tmpl names that look like
          // tsconfig/tests; they are scaffold inputs, not package internals.
          if (f.startsWith("templates/")) return false;
          if (pkg.sourceExport && /(?:^|\/)src\//.test(f) && f.endsWith(".ts") && !f.includes("__tests__")) return false;
          if (pkg.sourceBin && /(?:^|\/)bin\//.test(f) && f.endsWith(".ts") && !f.includes("__tests__")) return false;
          if (pkg.shipsData && f.startsWith("host-builder/data/") && !deniedPatterns.some((d) => d.pattern.test(f))) return false;
          return deniedPatterns.some((d) => d.pattern.test(f)) || isSourceTs(f);
        });
        const labels = junk.map((f) => `${f} (${deniedPatterns.find((d) => d.pattern.test(f))?.label ?? "source .ts"})`);
        assert.deepEqual(junk, [], `${pkg.name} packs denied files: ${labels.join(", ")}`);
      });

      it("includes required release documentation", () => {
        const files = getPackList(pkg.dir, pkg.name);
        assert.ok(files.includes("README.md"), `${pkg.name} missing README.md in pack`);
        for (const required of pkg.isMeta ? ["CHANGELOG.md"] : ["LICENSE", "CHANGELOG.md"]) {
          assert.ok(files.includes(required), `${pkg.name} missing ${required} in pack`);
        }
      });

      it("ships every exports target as compiled output", () => {
        if (pkg.isMeta) return; // family/profile packages have no exports
        const files = getPackList(pkg.dir, pkg.name);
        const manifest = readPkg(pkg.dir);
        const exports = manifest.exports as Record<string, Record<string, string> | string>;
        for (const [subpath, target] of Object.entries(exports)) {
          // Plan 147/174: a TypeScript-source package points the subpath straight at the file it
          // publishes; a built package splits it into a `types` + `default` pair.
          const published = typeof target === "string" ? [target] : [target.types, target.default];
          for (const file of published) {
            if (!file) continue;
            const rel = file.replace(/^\.\//, "");
            assert.ok(files.includes(rel), `${pkg.name} exports ${subpath} (${file}) missing from pack`);
          }
        }
      });

      if (pkg.shipsData) {
        it("ships the generated indexes and example sources, and the bin", () => {
          const files = getPackList(pkg.dir, pkg.name);
          for (const file of [
            "host-builder/data/api.json",
            "host-builder/data/errors.json",
            "host-builder/data/examples.json",
            "host-builder/data/retired-names.json",
            "host-builder/data/examples/define-package.ts",
            "host-builder/bin/prism-host-builder.ts",
            "host-builder/skills/prism-host-builder/SKILL.md",
            ...["choosing", "layout", "recipes", "pitfalls", "security", "verification", "upgrading"].map(
              (name) => `host-builder/skills/prism-host-builder/references/${name}.md`,
            ),
          ]) {
            assert.ok(files.includes(file), `${pkg.name} missing ${file} in pack`);
          }
          assert.equal(
            files.some(
              (file) =>
                file.startsWith("host-builder/data/examples/fixtures/") || file.startsWith("host-builder/data/examples/example-workspace/"),
            ),
            false,
            "fixtures and workspaces stay out of the data",
          );
          // Plan 266 Task 9: `data/examples/**` is git-ignored and written by the package's `prepack`, which
          // `npm pack --dry-run` and `bun pm pack` both run, so every indexed path must still be packed.
          const index = JSON.parse(readFileSync(join(repoRoot, pkg.dir, "host-builder/data/examples.json"), "utf8")) as {
            readonly examples: readonly { readonly path: string }[];
            readonly support: readonly string[];
          };
          for (const path of [...index.examples.map((row) => row.path), ...index.support]) {
            assert.ok(files.includes(`host-builder/data/${path}`), `${pkg.name} missing generated host-builder/data/${path} in pack`);
          }
        });
      }

      if (pkg.isCore) {
        it("ships the docs hub, CLI bin, and package scaffold", () => {
          const files = getPackList(pkg.dir, pkg.name);
          assert.ok(files.includes("docs/index.md"), `${pkg.name} missing docs/index.md`);
          assert.ok(files.includes("src/cli.ts"), `${pkg.name} missing src/cli.ts`);
          assert.ok(files.includes("manifest/schema.json"), `${pkg.name} missing manifest/schema.json`);
          assert.equal(
            files.some((file) => file.startsWith("dist/")),
            false,
            `${pkg.name} must publish TypeScript source only, without a dist/ build output`,
          );
          for (const file of ["package.json", "src/index.ts", "package.test.ts", "README.md"]) {
            assert.ok(files.includes(`templates/package/${file}.tmpl`), `${pkg.name} missing templates/package/${file}.tmpl`);
          }
          assert.ok(files.includes("templates/README.md"), `${pkg.name} missing templates README`);
        });

        it("packed_kernel_ships_host_templates", () => {
          const files = getPackList(pkg.dir, pkg.name);
          assert.ok(files.includes("templates/provider/package.json.tmpl"), `${pkg.name} missing templates/provider`);
          const trees = new Set(
            files.filter((file) => file.startsWith("templates/") && file.split("/").length > 2).map((file) => file.split("/")[1]),
          );
          assert.deepEqual(
            [...trees].sort(),
            ["deploy", "host-cli", "host-server", "host-slack", "host-worker", "package", "provider"],
            `${pkg.name} ships unexpected template trees`,
          );
        });
      }

      it("declares license, repository, bugs, homepage, keywords, and sideEffects metadata", () => {
        const manifest = readPkg(pkg.dir);
        assert.ok(typeof manifest.license === "string" && manifest.license, `${pkg.name} missing license`);
        const repository = manifest.repository as { url?: string; directory?: string } | undefined;
        assert.ok(repository?.url, `${pkg.name} missing repository.url`);
        if (!pkg.isCore) {
          assert.ok(repository?.directory, `${pkg.name} missing repository.directory`);
        }
        const bugs = manifest.bugs as { url?: string } | undefined;
        assert.ok(bugs?.url, `${pkg.name} missing bugs.url`);
        assert.ok(typeof manifest.homepage === "string" && manifest.homepage, `${pkg.name} missing homepage`);
        assert.ok(Array.isArray(manifest.keywords) && (manifest.keywords as string[]).length > 0, `${pkg.name} missing keywords`);
        assert.ok(manifest.sideEffects === false || Array.isArray(manifest.sideEffects), `${pkg.name} missing sideEffects`);
        assert.equal(
          (manifest.publishConfig as { access?: string } | undefined)?.access,
          "public",
          `${pkg.name} missing publishConfig.access: public (scoped packages default to restricted)`,
        );
      });

      if (!pkg.isCore && !pkg.isMeta) {
        it("makes @arnilo/prism a required (non-optional) peer dependency", () => {
          const manifest = readPkg(pkg.dir);
          const peers = manifest.peerDependencies as Record<string, string> | undefined;
          corePin(pkg.name, peers?.["@arnilo/prism"]);
          if (!INDEPENDENT_LINES.has(pkg.name)) {
            assert.equal(
              peers?.["@arnilo/prism"],
              KERNEL_PEER,
              `${pkg.name} @arnilo/prism peer must be ${KERNEL_PEER}, got ${peers?.["@arnilo/prism"]}`,
            );
          }
          const meta = manifest.peerDependenciesMeta as Readonly<Record<string, { readonly optional?: boolean }>> | undefined;
          assert.ok(!meta?.["@arnilo/prism"]?.optional, `${pkg.name} must not mark the @arnilo/prism peer optional`);
        });
      }

      if (pkg.isCore) {
        it("core package is named @arnilo/prism", () => {
          const manifest = readPkg(pkg.dir);
          assert.equal(manifest.name, "@arnilo/prism", `core package name must be @arnilo/prism`);
        });
      }
    });
  }

  it("the research package ships its four bundled skills", () => {
    const research = packages.find((pkg) => pkg.name === "@arnilo/prism-tools");
    assert.ok(research, "prism-tools-research missing from packaging package list");
    const files = getPackList(research.dir, research.name);
    for (const skill of ["research-scoping", "source-triage", "research-synthesis", "research-report"]) {
      assert.ok(files.includes(`research/skills/${skill}/SKILL.md`), `research package missing ${skill}`);
    }
  });

  it("packed_tarball_includes_skills: web, browser and delegate ship their bundled skill", () => {
    const shipped = [
      ["@arnilo/prism-tools", "web-research", "web/skills"],
      ["@arnilo/prism-tools", "browser-automation", "browser/skills"],
      ["@arnilo/prism-extensions", "delegating-work", "delegate/skills"],
    ] as const;
    for (const [name, skill, folder] of shipped) {
      const pkg = packages.find((entry) => entry.name === name);
      assert.ok(pkg, `${name} missing from packaging package list`);
      assert.ok(getPackList(pkg.dir, pkg.name).includes(`${folder}/${skill}/SKILL.md`), `${name} tarball missing ${skill}`);
      assert.ok((readPkg(pkg.dir).files as string[] | undefined)?.includes(folder), `${name} manifest files must include ${folder}`);
    }
  });

  it("the computer-use package ships its local skill", () => {
    const desktop = packages.find((pkg) => pkg.name === "@arnilo/prism-tools");
    assert.ok(desktop, "prism-tools-computer-use missing from packaging package list");
    const files = getPackList(desktop.dir, desktop.name);
    assert.ok(files.includes("computer-use/skills/computer-use-linux/SKILL.md"), "desktop package missing bundled skill");
    const manifest = readPkg(desktop.dir);
    assert.ok((manifest.files as string[] | undefined)?.includes("computer-use/skills"), "desktop package manifest must include skills");
  });

  it("hosts bundle publishes channel source and keeps each adapter isolated", () => {
    const manifest = readPkg("packages/hosts");
    const exportsMap = manifest.exports as Record<string, string>;
    assert.deepEqual(
      Object.keys(exportsMap)
        .filter((key) => key === "./channels" || key.startsWith("./channels/"))
        .sort(),
      [
        "./channels",
        "./channels/discord",
        "./channels/email",
        "./channels/google-chat",
        "./channels/signal",
        "./channels/slack",
        "./channels/teams",
        "./channels/telegram",
        "./channels/twilio",
      ],
    );
    assert.ok((manifest.peerDependencies as Record<string, string>)["@arnilo/prism"]);
    assert.deepEqual(Object.keys(manifest.dependencies ?? {}).sort(), ["@arnilo/prism-extensions", "postal-mime"]);
    const files = getPackList("packages/hosts", "@arnilo/prism-hosts");
    for (const required of [
      "channels/src/index.ts",
      "channels/src/telegram.ts",
      "channels/src/signal.ts",
      "channels/src/slack.ts",
      "channels/src/discord.ts",
      "channels/src/discord-gateway.ts",
      "channels/src/teams/index.ts",
      "channels/src/teams/adapter.ts",
      "channels/src/google-chat/index.ts",
      "channels/src/google-chat/adapter.ts",
      "channels/src/twilio/index.ts",
      "channels/src/twilio/adapter.ts",
      "channels/src/email/index.ts",
      "channels/src/email/adapter.ts",
    ]) {
      assert.ok(files.includes(required), `channels pack missing ${required}`);
    }
    assert.equal(
      files.filter((file) => file.startsWith("channels/")).some((file) => file.includes("__tests__") || file.includes("fixtures")),
      false,
      "channels tarball must not ship tests or fixtures",
    );
    const telegram = readFileSync(join(repoRoot, "packages/hosts/channels/src/telegram.ts"), "utf8");
    assert.equal(telegram.includes("./signal.js") || telegram.includes("node:net"), false, "telegram must not load signal or Unix sockets");
    const slack = readFileSync(join(repoRoot, "packages/hosts/channels/src/slack.ts"), "utf8");
    assert.equal(
      slack.includes("./signal.js") || slack.includes("./telegram.js") || slack.includes("node:net"),
      false,
      "slack must not load another adapter or Unix sockets",
    );
    for (const file of ["discord.ts", "discord-gateway.ts"]) {
      const discord = readFileSync(join(repoRoot, "packages/hosts/channels/src", file), "utf8");
      assert.equal(
        discord.includes("./signal.js") ||
          discord.includes("./telegram.js") ||
          discord.includes("./slack.js") ||
          discord.includes("node:net"),
        false,
        `${file} must not load another adapter or Unix sockets`,
      );
    }
    const adapterDirs = ["teams", "google-chat", "twilio", "email"];
    for (const dir of adapterDirs) {
      const others = ["slack", "discord", "signal", "telegram", ...adapterDirs].filter((name) => name !== dir).join("|");
      // Twilio sends its reply commands through Signal's formatter (`signal-wire.ts`), which opens no socket.
      const foreign = new RegExp(`\\.\\./(?:${others})(?:\\.js|/|-(?!wire\\.js))`);
      for (const file of files.filter((name) => name.startsWith(`channels/src/${dir}/`))) {
        const source = readFileSync(join(repoRoot, "packages/hosts", file), "utf8");
        assert.equal(foreign.test(source), false, `${file} must not load another adapter`);
        // Only the email transport speaks a raw socket protocol; the others send through `pinnedFetch`.
        if (file !== "channels/src/email/smtp.ts") {
          assert.equal(source.includes("node:net"), false, `${file} must not open raw sockets`);
          assert.equal(source.includes("postal-mime") && dir !== "email", false, `${file} must not load the mail parser`);
        }
      }
    }
    const root = readFileSync(join(repoRoot, "packages/hosts/channels/src/index.ts"), "utf8");
    for (const dir of adapterDirs) assert.equal(root.includes(`./${dir}/`), false, `the channels root must not load the ${dir} adapter`);
  });

  it("hosts reducer publishes its browser-safe source and README without optional peers", () => {
    const manifest = readPkg("packages/hosts");
    assert.equal((manifest.exports as Record<string, string>)["./reducer"], "./reducer/src/index.ts");
    const files = getPackList("packages/hosts", "@arnilo/prism-hosts");
    for (const required of ["reducer/src/index.ts", "reducer/src/reduce.ts", "reducer/src/types.ts", "reducer/README.md"]) {
      assert.ok(files.includes(required), `reducer pack missing ${required}`);
    }
    assert.equal(
      files.some((file) => file.startsWith("reducer/src/__tests__/")),
      false,
      "reducer tarball must not ship tests",
    );
    const source = readFileSync(join(repoRoot, "packages/hosts/reducer/src/reduce.ts"), "utf8");
    assert.match(source, /import type \{[^}]+\} from "@arnilo\/prism";/);
    assert.doesNotMatch(source, /import \{[^}]+\} from "@arnilo\/prism";/);
  });

  it("extensions schedules publishes its source and README without tests or a cron dependency", () => {
    const manifest = readPkg("packages/extensions");
    assert.equal((manifest.exports as Record<string, string>)["./schedules"], "./schedules/src/index.ts");
    // npm includes a nested LICENSE automatically in some versions; it is legal and not a shipped source change.
    const files = getPackList("packages/extensions", "@arnilo/prism-extensions").filter(
      (file) => file.startsWith("schedules/") && file !== "schedules/LICENSE",
    );
    assert.deepEqual(files.sort(), [
      "schedules/README.md",
      "schedules/src/config.ts",
      "schedules/src/cron.ts",
      "schedules/src/index.ts",
      "schedules/src/runner.ts",
    ]);
    assert.equal(manifest.dependencies, undefined, "the extensions bundle installs nothing");
  });

  it("tools-browser publishes the browser source surface and the web-tools workspace is gone", () => {
    assert.equal(existsSync(join(repoRoot, "packages/web-tools")), false, "the web-tools workspace is deleted");

    const browser = readPkg("packages/tools");
    assert.equal(
      (browser.exports as Record<string, string>)["./browser"],
      "./browser/src/index.ts",
      "tools-browser publishes TypeScript source",
    );
    const peers = browser.peerDependencies as Record<string, string>;
    const meta = browser.peerDependenciesMeta as Record<string, { optional?: boolean }>;
    assert.equal(peers["playwright-core"], "1.63.0", "tools-browser pins the playwright-core peer");
    assert.equal(meta["playwright-core"]?.optional, true, "playwright-core must stay an optional peer");
    const files = getPackList("packages/tools", "@arnilo/prism-tools");
    for (const required of ["src/index.ts", "src/tools.ts", "src/manager.ts", "src/config.ts"]) {
      assert.ok(files.includes(`browser/${required}`), `tools-browser pack missing ${required}`);
    }
    assert.equal(
      files.some((file) => file.includes("__tests__")),
      false,
      "tools-browser tarball must not ship tests",
    );
  });

  it("experimental memory and knowledge bundles publish source without retired CLI or fixtures", () => {
    assert.equal(readPkg("packages/memory").name, "@arnilo/prism-memory-system");
    assert.equal(readPkg("packages/knowledge").name, "@arnilo/prism-knowledge");
    const wiki = readPkg("packages/knowledge");
    assert.equal(wiki.bin, undefined, "the wiki CLI stays retired");
    const wikiFiles = getPackList("packages/knowledge", "@arnilo/prism-knowledge");
    assert.ok(wikiFiles.includes("wiki/src/index.ts"));
    assert.equal(
      wikiFiles.some((file) => file.startsWith("wiki/skills/") || file.startsWith("wiki/src/cli")),
      false,
    );
    for (const dir of ["packages/memory", "packages/knowledge"]) {
      const files = getPackList(dir, readPkg(dir).name as string);
      assert.equal(
        files.some((file) => /(^|\/)(dist|\.wiki|fixtures|__tests__)\//.test(file) || /\.(?:js|map|d\.ts)$/.test(file)),
        false,
      );
    }
  });

  it("kernel_tarball_has_no_dist_and_no_tests", () => {
    // Plan 174 Task 8: the kernel publishes TypeScript source, so the tarball carries `src/**`
    // (tests and fixtures excluded) plus the emitted manifest schema — never a `dist/` output.
    const files = getPackList(".", "@arnilo/prism");
    assert.equal(
      files.some((file) => file.startsWith("dist/")),
      false,
      `kernel tarball must not ship dist/, got ${files.filter((f) => f.startsWith("dist/")).join(", ")}`,
    );
    assert.equal(
      files.some((file) => file.includes("__tests__") || file.includes("/fixtures/")),
      false,
      `kernel tarball must not ship tests or fixtures, got ${files.filter((f) => f.includes("__tests__") || f.includes("/fixtures/")).join(", ")}`,
    );
    assert.ok(files.includes("src/index.ts"), "kernel tarball missing src/index.ts");
    assert.ok(files.includes("manifest/schema.json"), "kernel tarball missing manifest/schema.json");
    // Plan 215 Task 26: the network plumbing and artifact records ship as their own subpaths.
    for (const entry of ["src/net/index.ts", "src/artifacts/index.ts", "src/artifacts/artifacts.ts", "src/pinned-fetch.ts"]) {
      assert.ok(files.includes(entry), `kernel tarball missing ${entry}`);
    }
    assertTarballAllowDeny("@arnilo/prism", files);
  });

  function validateProviderPackageRequirements(
    pkgDir: string,
    vendor: string,
    liveMatrixSuites: ReadonlyArray<{ id: string; status: string }>,
  ): string[] {
    const missing: string[] = [];

    // 1. Non-empty src/__tests__/wire/
    const wireDir = join(pkgDir, "src/__tests__/wire");
    if (!existsSync(wireDir) || readdirSync(wireDir).length === 0) {
      missing.push("non-empty src/__tests__/wire/");
    }

    // 2. live.test.ts calling runProviderLiveScenarios or runSystemOneLiveScenarios
    const liveTestPath = join(pkgDir, "src/__tests__/live.test.ts");
    if (!existsSync(liveTestPath)) {
      missing.push("src/__tests__/live.test.ts");
    } else {
      const liveContent = readFileSync(liveTestPath, "utf8");
      if (!/\b(runProviderLiveScenarios|runSystemOneLiveScenarios)\b/.test(liveContent)) {
        missing.push("live.test.ts calling runProviderLiveScenarios or runSystemOneLiveScenarios");
      }
    }

    // 3. Package test calling providerConformance({ recordings }) or systemOneConformance
    const testsDir = join(pkgDir, "src/__tests__");
    let hasConformance = false;
    if (existsSync(testsDir)) {
      const testFiles = readdirSync(testsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && (e.name.endsWith(".ts") || e.name.endsWith(".js")) && e.name !== "live.test.ts")
        .map((e) => join(testsDir, e.name));
      for (const testFile of testFiles) {
        const content = readFileSync(testFile, "utf8");
        if (/\b(providerConformance|systemOneConformance)\b/.test(content)) {
          hasConformance = true;
          break;
        }
      }
    }
    if (!hasConformance) {
      missing.push("package test calling providerConformance({ recordings }) or systemOneConformance");
    }

    // 4. Active providers/<vendor> row in scripts/live-matrix.json
    const activeRow = liveMatrixSuites.find((s) => s.id === `providers/${vendor}` && s.status === "active");
    if (!activeRow) {
      missing.push(`active providers/${vendor} row in scripts/live-matrix.json`);
    }

    return missing;
  }

  it("only_supported_provider_packages_exist", () => {
    // Plan 182 Task 2 & Plan 183 Task 6: the provider directory set equals {hyper, laya, opencode-go, typesafe}.
    // Each provider package must satisfy the supported-provider gate:
    // non-empty wire/, live.test.ts, package conformance test, and an active row in scripts/live-matrix.json.
    const providerDirs = readdirSync(join(repoRoot, "packages/providers"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    // A provider is shipped when it has a manifest. Plan 204 Task 4 lands the sign-in client under
    // packages/providers/openai-codex/src before the shell exists; Task 5 adds the manifest, and this
    // list grows with it.
    const bundle = activeBundles(repoRoot).find((bundle: { dir: string }) => bundle.dir === "packages/providers");
    const shipped = bundle.subpaths.map((row: { dir: string }) => row.dir).sort();
    assert.deepEqual(shipped, [
      "anthropic",
      "bedrock",
      "commandcode",
      "hyper",
      "kilo",
      "laya",
      "liquid",
      "litellm",
      "ollama-cloud",
      "openai-codex",
      "opencode-go",
      "openrouter",
      "typesafe",
    ]);
    for (const vendor of providerDirs.filter((name) => !shipped.includes(name)))
      assert.equal(
        existsSync(join(repoRoot, "packages/providers", vendor, "src/index.ts")),
        false,
        `${vendor} has no manifest, so it may not expose a provider entry point`,
      );

    const liveMatrix = JSON.parse(readFileSync(join(repoRoot, "scripts/live-matrix.json"), "utf8")) as {
      suites: Array<{ id: string; status: string }>;
    };

    for (const vendor of shipped) {
      const pkgDir = join(repoRoot, "packages/providers", vendor);
      const pkgName = `@arnilo/prism-ai/${vendor}`;
      const entry = packages.find((pkg) => pkg.name === bundle.name);
      assert.ok(entry, `${pkgName} missing from packaging package list`);

      const files = getPackList(entry.dir, entry.name);
      assert.ok(files.includes(`${vendor}/src/index.ts`), `${vendor} pack missing src/index.ts`);
      const manifest = readPkg(entry.dir);
      assert.equal((manifest.exports as Record<string, string>)[`./${vendor}`], `./${vendor}/src/index.ts`);
      assert.equal(
        (manifest.peerDependencies as Record<string, string>)["@arnilo/prism"],
        KERNEL_PEER,
        `${pkgName} must peer @arnilo/prism@${KERNEL_PEER}`,
      );
      assert.equal(
        (manifest.dependencies as Record<string, string> | undefined)?.["@arnilo/prism-providers"],
        undefined,
        "a standalone provider package must not depend on the family",
      );

      const missing = validateProviderPackageRequirements(pkgDir, vendor, liveMatrix.suites);
      assert.deepEqual(missing, [], `provider package ${vendor} is missing required supported-provider gate items: ${missing.join(", ")}`);
    }

    assert.ok(!existsSync(join(repoRoot, "packages/prism-providers")), "the retired @arnilo/prism-providers workspace must be deleted");
  });

  it("provider_package_requires_recordings_live_suite_and_matrix_row", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "provider-gate-fixture-"));
    try {
      const vendor = "test-vendor";
      const pkgDir = join(tempDir, vendor);
      const makeFixture = (overrides?: {
        omitWire?: boolean;
        emptyWire?: boolean;
        omitLive?: boolean;
        invalidLive?: boolean;
        omitConformance?: boolean;
        omitMatrixRow?: boolean;
        inactiveMatrixRow?: boolean;
      }) => {
        rmSync(pkgDir, { recursive: true, force: true });
        mkdirSync(join(pkgDir, "src/__tests__"), { recursive: true });

        if (!overrides?.omitWire) {
          const wireDir = join(pkgDir, "src/__tests__/wire");
          mkdirSync(wireDir, { recursive: true });
          if (!overrides?.emptyWire) {
            writeFileSync(join(wireDir, "sample.json"), "{}");
          }
        }

        if (!overrides?.omitLive) {
          writeFileSync(
            join(pkgDir, "src/__tests__/live.test.ts"),
            overrides?.invalidLive
              ? `import { test } from "bun:test"; test("noop", () => {});`
              : `import { runProviderLiveScenarios } from "@arnilo/prism/testing";\nrunProviderLiveScenarios({});`,
          );
        }

        writeFileSync(
          join(pkgDir, "src/__tests__/package.test.ts"),
          overrides?.omitConformance
            ? `import { test } from "bun:test"; test("noop", () => {});`
            : `import { providerConformance } from "@arnilo/prism/provider-kit";\nawait providerConformance();`,
        );

        const suites: Array<{ id: string; status: string }> = [];
        if (!overrides?.omitMatrixRow) {
          suites.push({
            id: `providers/${vendor}`,
            status: overrides?.inactiveMatrixRow ? "planned" : "active",
          });
        }
        return suites;
      };

      // 1. Valid fixture passes cleanly
      const validSuites = makeFixture();
      assert.deepEqual(validateProviderPackageRequirements(pkgDir, vendor, validSuites), []);

      // 2. Missing wire directory fails
      const omitWireSuites = makeFixture({ omitWire: true });
      assert.ok(
        validateProviderPackageRequirements(pkgDir, vendor, omitWireSuites).some((m) => m.toLowerCase().includes("wire")),
        "missing wire directory must be caught",
      );

      // 3. Empty wire directory fails
      const emptyWireSuites = makeFixture({ emptyWire: true });
      assert.ok(
        validateProviderPackageRequirements(pkgDir, vendor, emptyWireSuites).some((m) => m.toLowerCase().includes("wire")),
        "empty wire directory must be caught",
      );

      // 4. Missing live.test.ts fails
      const omitLiveSuites = makeFixture({ omitLive: true });
      assert.ok(
        validateProviderPackageRequirements(pkgDir, vendor, omitLiveSuites).some((m) => m.toLowerCase().includes("live.test.ts")),
        "missing live.test.ts must be caught",
      );

      // 5. live.test.ts not calling scenario runners fails
      const invalidLiveSuites = makeFixture({ invalidLive: true });
      assert.ok(
        validateProviderPackageRequirements(pkgDir, vendor, invalidLiveSuites).some((m) => m.toLowerCase().includes("live.test.ts")),
        "live.test.ts not calling scenario runners must be caught",
      );

      // 6. Missing conformance test fails
      const omitConformanceSuites = makeFixture({ omitConformance: true });
      assert.ok(
        validateProviderPackageRequirements(pkgDir, vendor, omitConformanceSuites).some((m) => m.toLowerCase().includes("conformance")),
        "missing conformance suite call must be caught",
      );

      // 7. Missing live matrix row fails
      const omitMatrixSuites = makeFixture({ omitMatrixRow: true });
      assert.ok(
        validateProviderPackageRequirements(pkgDir, vendor, omitMatrixSuites).some((m) => m.toLowerCase().includes("live-matrix.json")),
        "missing live matrix row must be caught",
      );

      // 8. Inactive live matrix row fails
      const inactiveMatrixSuites = makeFixture({ inactiveMatrixRow: true });
      assert.ok(
        validateProviderPackageRequirements(pkgDir, vendor, inactiveMatrixSuites).some((m) => m.toLowerCase().includes("live-matrix.json")),
        "inactive live matrix row must be caught",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("retired provider family workspace is deleted, not shimmed", () => {
    // Plan 152 Task 8: the umbrella had no importable surface after Task 6; the last
    // step is deleting it. `scripts/provider-*.test.mjs` and the per-package suites
    // carry the cross-vendor conformance that used to live in its __tests__.
    assert.ok(!existsSync(join(repoRoot, "packages/prism-providers")), "packages/prism-providers must not exist");
    assert.ok(
      !existsSync(join(repoRoot, "packages/prism-providers/package.json")),
      "the retired family must not keep a manifest (no alias workspace)",
    );
  });

  it("process driver publishes the isolated testing subpath", () => {
    assert.equal(
      (readPkg("packages/hosts").exports as Record<string, string>)["./driver-process/testing"],
      "./driver-process/src/testing.ts",
    );
  });

  it("work package exports the family subpaths behind one root barrel", () => {
    const manifest = readPkg("packages/tools");
    const exports = manifest.exports as Record<string, string>;
    assert.deepEqual(
      Object.keys(exports)
        .filter((key) => key === "./work" || key.startsWith("./work/"))
        .map((key) => (key === "./work" ? "." : key.replace("./work/", "./")))
        .sort(),
      [
        ".",
        "./connectors",
        "./connectors/drafts",
        "./connectors/google-workspace",
        "./connectors/microsoft365",
        "./diagrams",
        "./document-extraction",
        "./document-reader",
        "./documents",
        "./sandbox",
        "./sheets",
        "./skills",
        "./tools",
      ],
    );
    assert.equal(exports["./work"], "./work/src/index.ts", "the root barrel holds the definePackage entry");
    const files = getPackList("packages/tools", "@arnilo/prism-tools");
    for (const required of [
      "src/connectors/index.ts",
      "src/connectors/drafts.ts",
      "src/connectors/google-workspace.ts",
      "src/connectors/microsoft365.ts",
      "src/documents/index.ts",
      "src/sheets/index.ts",
      "src/diagrams/index.ts",
      "src/document-extraction/index.ts",
      "docling/ocr.py",
      "src/document-reader/index.ts",
      "src/sandbox/index.ts",
      "src/skills/index.ts",
      "src/tools/index.ts",
      "vendor/hermes-agent/skills/productivity/docx/SKILL.md",
      "vendor/hermes-agent/skills/productivity/xlsx/SKILL.md",
      "vendor/hermes-agent/skills/productivity/powerpoint/SKILL.md",
      "vendor/hermes-agent/skills/productivity/pdf/SKILL.md",
    ]) {
      assert.ok(files.includes(`work/${required}`), `work pack missing ${required}`);
    }
    const connectors = readFileSync(join(repoRoot, "packages/tools/work/src/connectors/index.ts"), "utf8");
    assert.doesNotMatch(connectors, /office-open|\.\.\/documents/, "connectors subpath must not load document dependencies");
  });

  it("retired_family_workspaces_are_deleted", () => {
    const retired: ReadonlyArray<readonly [string, string]> = [
      ["packages/prism-core", "@arnilo/" + "prism-core"],
      ["packages/prism-" + "coding-tools", "@arnilo/prism-" + "coding-tools"],
      ["packages/" + "agent-sdk", "@arnilo/prism-" + "agent-sdk"],
      ["packages/hosts/" + "acp-agent", "@arnilo/prism-" + "acp-agent"],
      ["packages/prism-providers", "@arnilo/prism-providers"],
    ];
    const root = readPkg(".");
    const workspaceJson = JSON.stringify(root.workspaces);
    const manifests = packages.map((pkg) => readPkg(pkg.dir));
    for (const [dir, name] of retired) {
      assert.equal(existsSync(join(repoRoot, dir)), false, `${dir} must be deleted`);
      const slug = name.slice("@arnilo/".length);
      assert.equal(workspaceJson.includes(slug), false, `root workspaces still name ${name}`);
      for (const manifest of manifests) {
        assert.equal(JSON.stringify(manifest).includes(name), false, `${String(manifest.name)} still names the retired package ${name}`);
      }
    }
  });

  it("independent_packages_list_names_only_live_workspaces", () => {
    const live = new Set(packages.map((pkg) => pkg.name));
    for (const name of independentFile.packages) assert.ok(live.has(name), `independent-packages.json names a missing workspace: ${name}`);
  });

  it("experimental_list_names_workspace_packages", () => {
    const live = new Set(packages.map((pkg) => pkg.name));
    assert.ok(EXPERIMENTAL_LINES.size > 0, "independent-packages.json carries the experimental list");
    for (const name of EXPERIMENTAL_LINES) {
      assert.ok(live.has(name), `independent-packages.json experimental names a missing workspace: ${name}`);
      assert.ok(!INDEPENDENT_LINES.has(name), `${name} is listed as both independent and experimental`);
    }
  });

  it("work move has no forbidden runtime package edges", () => {
    const work = readPkg("packages/tools");
    for (const manifest of [work]) {
      const runtime = {
        ...(manifest.dependencies as Record<string, string> | undefined),
        ...(manifest.peerDependencies as Record<string, string> | undefined),
      };
      assert.equal(runtime["@arnilo/prism-tools/work"], undefined, "core must not runtime-depend on work");
      assert.equal(runtime["@arnilo/" + "prism-core"], undefined, "work must not runtime-depend on core");
      assert.equal(runtime["@arnilo/prism-" + "coding-tools"], undefined, "work must not runtime-depend on coding tools");
    }
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() && entry.name !== "__tests__"
          ? walk(join(dir, entry.name))
          : entry.name.endsWith(".js") || entry.name.endsWith(".ts")
            ? [join(dir, entry.name)]
            : [],
      );
    for (const dir of [join(repoRoot, "packages/tools/work/src")]) {
      for (const file of walk(dir)) {
        const text = readFileSync(file, "utf8");
        // The trailing delimiter keeps `@arnilo/prism-extensions/workflows` (a different, allowed package) out of the match.
        assert.doesNotMatch(
          text,
          /(?:from\s+|import\s*(?:\(\s*)?)["']@arnilo\/prism-(?:core|coding-tools|work)["'/]/,
          `${file} has a forbidden runtime package edge`,
        );
      }
    }
  });

  it("workspace_tree_resolves_under_bun", () => {
    // Plan 164 Task 8.4 took npm out of the release path, so this replaces `npm ls --all --depth=0`.
    // It is stricter about what actually broke the gate: a retired workspace used to leave a
    // dangling `node_modules/@arnilo/*` symlink behind, which made npm exit non-zero.
    const workspaces = workspaceManifests();
    assert.equal(workspaces.length, loadRelease(repoRoot).packages.length, "workspace globs match release units");

    // A declared dependency must resolve from its own workspace: `dependencies` always, peers unless
    // the manifest marks them optional (optional peers and optionalDependencies may be absent —
    // `@arnilo/prism-tools/coding`'s `e2b` peer is one, and npm only warned about those).
    const unresolved: string[] = [];
    for (const { dir, manifest } of workspaces) {
      const optionalPeers = new Set(
        Object.entries((manifest.peerDependenciesMeta as Record<string, { optional?: boolean }> | undefined) ?? {})
          .filter(([, meta]) => meta?.optional === true)
          .map(([name]) => name),
      );
      const required = {
        ...(manifest.dependencies as Record<string, string> | undefined),
        ...Object.fromEntries(
          Object.entries((manifest.peerDependencies as Record<string, string> | undefined) ?? {}).filter(
            ([name]) => !optionalPeers.has(name),
          ),
        ),
      };
      for (const name of Object.keys(required)) {
        // `createRequire` is Node's own resolution algorithm and is what npm used to walk here;
        // it keeps this check runtime-agnostic (no `Bun` global, no `npm` subprocess).
        const resolve = createRequire(join(repoRoot, dir, "package.json")).resolve;
        try {
          resolve(`${name}/package.json`);
        } catch {
          try {
            resolve(name);
          } catch {
            unresolved.push(`${manifest.name} -> ${name}`);
          }
        }
      }
    }
    assert.deepEqual(unresolved, [], `workspace dependencies must resolve:\n${unresolved.join("\n")}`);

    // And every `@arnilo` link must be a working link to a live publishable workspace.
    const scopeDir = join(repoRoot, "node_modules", "@arnilo");
    const live = new Set([...workspaces.map(({ manifest }) => manifest.name), "@arnilo/prism-agent"]);
    const stale = readdirSync(scopeDir).filter(
      (link) => link !== "prism" && (!existsSync(join(scopeDir, link)) || !live.has(`@arnilo/${link}`)),
    );
    assert.deepEqual(stale, [], `node_modules/@arnilo must hold a working link per live workspace and nothing else: ${stale.join(", ")}`);
  });

  it("plan 054 Task 7: every retired name has legacy-registry metadata and a successor/recipe anchor", () => {
    const evidence = readFileSync(join(repoRoot, "docs/_evidence/package-map.md"), "utf8");
    const guide = readFileSync(join(repoRoot, "docs/history/migrate-to-0.4.md"), "utf8");
    const section = evidence.split("## 8. Legacy Registry Plan & Deprecation Commands (55 Packages)")[1];
    assert.ok(section, "evidence carries the legacy registry command block");
    // GitHub heading slugs of the migration guide (code fences ignored).
    const anchors = new Set<string>();
    let inFence = false;
    for (const line of guide.split("\n")) {
      if (line.startsWith("```")) inFence = !inFence;
      if (inFence) continue;
      const h = /^#{1,6}\s+(.+?)\s*$/.exec(line);
      if (h)
        anchors.add(
          h[1]
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s-]/gu, "")
            .trim()
            .replace(/\s+/g, "-"),
        );
    }
    assert.ok(anchors.size > 0, "guide headings parsed");
    const tagCommands = [...section.matchAll(/^npm dist-tag add (@arnilo\/prism-[a-z0-9-]+)@([0-9.]+) legacy$/gm)];
    const deprecateCommands = [...section.matchAll(/^npm deprecate (@arnilo\/prism-[a-z0-9-]+)@"<0\.4\.0" "(.*)"$/gm)];
    assert.equal(tagCommands.length, 55, "55 legacy dist-tag commands (one per retired name)");
    assert.equal(deprecateCommands.length, 55, "55 <0.4.0 deprecation commands");
    const tagNames = new Set(tagCommands.map((m) => m[1]));
    const deprecateNames = new Set(deprecateCommands.map((m) => m[1]));
    assert.equal(tagNames.size, 55, "retired names are distinct in tag commands");
    assert.deepEqual(deprecateNames, tagNames, "tag and deprecate cover the same names");
    for (const [, name, version] of tagCommands) {
      assert.match(version, /^\d+\.\d+\.\d+$/, `final version is exact: ${name}`);
    }
    for (const [, name, message] of deprecateCommands) {
      assert.ok(message.startsWith("Legacy 0.3 "), `legacy status: ${name}`);
      assert.ok(message.includes("Prism 0.4+:"), `successor/recipe clause: ${name}`);
      const url = message.match(/https:\/\/github\.com\/ashiqrniloy\/prism\/blob\/main\/docs\/migrate-to-0\.4\.md#([\w-]+)$/);
      assert.ok(url, `guide URL with anchor: ${name}`);
      assert.ok(anchors.has(url[1]), `anchor exists in guide: ${name} -> #${url[1]}`);
    }
  });

  it("the private reference host is not a published package", () => {
    assert.equal(
      packages.some((pkg) => pkg.name === "@arnilo/prism-agent"),
      false,
    );
  });

  it("plan 054 Task 8: the historical migration guide preserves office subpaths", () => {
    const work = readPkg("packages/tools");
    const exports = Object.keys(work.exports as Record<string, unknown>).sort();
    assert.ok(["./work/diagrams", "./work/documents", "./work/sheets"].every((subpath) => exports.includes(subpath)));
    const guide = readFileSync(join(repoRoot, "docs/history/migrate-to-0.4.md"), "utf8");
    assert.ok(guide.includes("### Office suite"), "migration guide missing Office suite heading");
    for (const spec of ["@arnilo/prism-office/documents", "@arnilo/prism-office/sheets", "@arnilo/prism-office/diagrams"]) {
      assert.ok(guide.includes(spec), `migration guide missing ${spec}`);
    }
    const truth = JSON.parse(readFileSync(join(repoRoot, "scripts/package-truth.json"), "utf8")) as { counts: { publishable: number } };
    assert.equal(truth.counts.publishable, packages.length, "package truth must report every packaged manifest");
  });

  it("0.4 package set — 61 manifests in lockstep, no shims, family roots stay inert", () => {
    const root = readPkg(".");
    const names = packages.map((pkg) => pkg.name).sort();
    assert.equal(names.length, 7, "plan 224 Tasks 4–8: six bundles and the kernel");
    assert.ok(names.includes("@arnilo/prism-tools"), "work package must be present");
    assert.ok(!names.includes("@arnilo/prism-office"), "office package must be absent");
    // Plan 140 Task 1: the SDK is on its own version line (0.1.x).
    const independentLines = new Set<string>([...INDEPENDENT_LINES, ...EXPERIMENTAL_LINES]);
    for (const name of EXPERIMENTAL_LINES) {
      const version = readPkg(packages.find((p) => p.name === name)?.dir ?? "missing").version as string;
      assert.match(version, /^\d+\.\d+\.\d+-experimental\.\d+$/, `${name} must carry the experimental prerelease, got ${version}`);
    }
    for (const pkg of packages.filter((p) => !independentLines.has(p.name))) {
      // Plan 055/066/070 cut history lives in CHANGELOG.md; here the invariant is the
      // lockstep itself: every active manifest at the root version (plan 071 Task 1).
      assert.equal(readPkg(pkg.dir).version, root.version, `${pkg.name} must be at the root lockstep version ${root.version}`);
    }
    const retired = ["@arnilo/prism-base", "@arnilo/prism-sdk", "@arnilo/prism-all", "@arnilo/prism-browser"];
    for (const name of retired) {
      assert.ok(!names.includes(name), `retired ${name} must not be a workspace package`);
    }
    for (const dir of ["packages/tools"]) {
      const exports = Object.keys((readPkg(dir).exports as Record<string, unknown>) ?? {});
      assert.ok(exports.includes("./work"), `${dir} must expose the definePackage root barrel`);
    }
  });

  it("prism_code_package_is_gone: the lab workspace and its build script are deleted", () => {
    assert.ok(!existsSync(join(repoRoot, "packages/prism-code")), "packages/prism-code must not exist");
    assert.ok(!(readPkg(".").workspaces as string[]).includes("packages/prism-code"), "workspaces must not list packages/prism-code");
    const scripts = readPkg(".").scripts as Record<string, string>;
    assert.ok(!String(scripts.build).includes("@arnilo/prism-code"), "build must not name @arnilo/prism-code");
    assert.ok(!packages.some((pkg) => pkg.name === "@arnilo/prism-code"), "the package set must not include @arnilo/prism-code");
    assert.ok(
      !existsSync(join(repoRoot, "scripts/build-prism-code-binaries.mjs")),
      "the lab-exclusive binary build script must be deleted",
    );
  });

  // Plan 175 Task 7: the version cut rewrites every `requires.prism` and internal range to the
  // 0.13.0 line. These two guards fail on a stale 0.12 pin, a pre-release range, or a missed source.
  const packageSourceFiles = (): string[] => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist") continue;
          walk(join(dir, entry.name));
        } else if (entry.name.endsWith(".ts")) files.push(join(dir, entry.name));
      }
    };
    walk(join(repoRoot, "packages"));
    return files;
  };

  it("every_package_declares_api_level", () => {
    const declared = new Map<string, string>();
    let prismOnly = 0;
    for (const file of packageSourceFiles().filter((file) => !file.includes("/__tests__/"))) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/requires:\s*\{\s*api:\s*([0-9]+|KERNEL_API_LEVEL)/g)) {
        declared.set(`${file}:${match.index}`, match[1] === "KERNEL_API_LEVEL" ? "4" : match[1]);
      }
      prismOnly += [...text.matchAll(/requires:\s*\{\s*prism:/g)].length;
    }
    // The `definePackage` entries (not the `"*"` test fixtures) must declare the level.
    assert.ok(declared.size >= 28, `every definePackage requires.api must be scanned, found ${declared.size}`);
    // Plan 278 Task 11: 0.17.0 is a breaking kernel release, at kernel API level 4.
    const stale = [...declared.entries()].filter(([, api]) => api !== "4");
    assert.deepEqual(stale, [], "every definePackage requires.api must be 4");
    assert.equal(prismOnly, 0, "no source may gate on requires.prism alone; declare requires.api");
  });

  it("first_party_levels_match", async () => {
    assert.equal(KERNEL_API_LEVEL, 4);
    const collect = (roots: readonly string[], filter: (path: string) => boolean): string[] => {
      const files: string[] = [];
      const walk = (dir: string): void => {
        if (!existsSync(dir)) return;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "data") continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (filter(full)) files.push(full);
        }
      };
      for (const root of roots) walk(join(repoRoot, root));
      return files;
    };

    const checkedFiles = [
      ...packageSourceFiles().filter((file) => !file.includes("/__tests__/")),
      join(repoRoot, "templates/package/src/index.ts.tmpl"),
      ...collect(["examples"], (f) => /\.(?:ts|js|mjs)$/.test(f)),
      ...collect(["apps/prism-agent/src"], (f) => f.endsWith(".ts") && !f.includes("/__tests__/")),
      join(repoRoot, "scripts/package-skills-conformance.mjs"),
      join(repoRoot, "scripts/memory-bench/replay.mjs"),
      ...collect(["scripts/host-builder-evals/solutions", "scripts/host-builder-evals/workspaces"], (f) => f.endsWith(".ts")),
    ];

    const staleLevels: string[] = [];
    const deepImports: string[] = [];
    let count = 0;
    for (const file of checkedFiles) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/requires:\s*\{[^}]*\bapi:\s*([0-9]+|KERNEL_API_LEVEL)/g)) {
        count += 1;
        const level = match[1] === "KERNEL_API_LEVEL" ? String(KERNEL_API_LEVEL) : match[1];
        if (level !== "4") staleLevels.push(`${file.slice(repoRoot.length + 1)} -> api: ${level}`);
      }
      if (!file.startsWith(join(repoRoot, "packages/")) && !file.startsWith(join(repoRoot, "scripts/"))) {
        for (const match of text.matchAll(/from\s+["'](@arnilo\/prism[^"']*\/src\/[^"']+)["']/g)) {
          deepImports.push(`${file.slice(repoRoot.length + 1)} -> ${match[1]}`);
        }
      }
    }
    assert.ok(count >= 50, `expected >= 50 first-party requires.api declarations, found ${count}`);
    assert.deepEqual(staleLevels, [], `stale requires.api declarations found:\n${staleLevels.join("\n")}`);
    assert.deepEqual(deepImports, [], `deep imports found:\n${deepImports.join("\n")}`);

    // Exercise the generated package scaffold template on a live agent to confirm API 4 loads.
    const scratch = mkdtempSync(join(repoRoot, "node_modules", ".prism-api4-template-"));
    try {
      const rendered = readFileSync(join(repoRoot, "templates/package/src/index.ts.tmpl"), "utf8").replaceAll(
        "{{name}}",
        "@acme/generated-api4",
      );
      const modPath = join(scratch, "index.ts");
      writeFileSync(modPath, rendered);
      const mod = (await import(`${modPath}?t=${Date.now()}`)) as {
        default: Parameters<typeof createAgent>[0]["packages"] extends readonly (infer T)[] | undefined ? T : never;
      };
      const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [mod.default] });
      try {
        const entry = agent.inspect().packages.find((p) => p.name === "@acme/generated-api4");
        assert.equal(entry?.status, "loaded");
      } finally {
        await agent.dispose();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("peer_ranges_are_wide", () => {
    for (const pkg of packages.filter((entry) => !entry.isCore && !entry.isMeta)) {
      const range = (readPkg(pkg.dir).peerDependencies as Record<string, string> | undefined)?.["@arnilo/prism"];
      assert.equal(range, KERNEL_PEER, `${pkg.name} peer must be ${KERNEL_PEER}, got ${range}`);
      const parsed = parseRange(range);
      assert.ok(satisfies(parseVersion("0.17.0") as never, parsed), `${pkg.name} must admit kernel 0.17.0`);
      assert.equal(satisfies(parseVersion("1.0.0") as never, parsed), false, `${pkg.name} must reject kernel 1.0.0`);
    }
  });

  it("no_prerelease_or_0_12_range_in_manifests", () => {
    const manifests: Array<Record<string, unknown>> = [{ file: "package.json", ...readPkg(".") }];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist") continue;
          walk(join(dir, entry.name));
        } else if (entry.name === "package.json") {
          manifests.push({
            file: join(dir, entry.name),
            ...(JSON.parse(readFileSync(join(dir, entry.name), "utf8")) as Record<string, unknown>),
          });
        }
      }
    };
    walk(join(repoRoot, "packages"));
    const offenders: string[] = [];
    for (const manifest of manifests) {
      for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        for (const [name, range] of Object.entries((manifest[field] as Record<string, string> | undefined) ?? {})) {
          if (!name.startsWith("@arnilo/")) continue;
          if (String(range).includes("0.13.0-0")) offenders.push(`${manifest.file} ${field}.${name}=${range}`);
          if (String(range).startsWith("^0.12")) offenders.push(`${manifest.file} ${field}.${name}=${range}`);
        }
      }
    }
    for (const file of packageSourceFiles()) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/requires:\s*\{\s*prism:\s*"([^"]+)"/g)) {
        if (match[1].includes("0.13.0-0") || match[1].startsWith("^0.12")) offenders.push(`${file} requires.prism=${match[1]}`);
      }
    }
    assert.deepEqual(offenders, [], "no manifest or requires.prism may name 0.13.0-0 or the 0.12 line");
  });
});
