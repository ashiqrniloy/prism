/**
 * Packed-install consumer helper for the Phase 12 e2e journey fixtures
 * (plan 012 Task 3). Packs the requested first-party packages from the
 * current workspace tree and installs the tarballs into a fresh consumer
 * project, so the journey script runs against the exact packed manifest
 * graph — never workspace source paths.
 *
 * Plan 125 Task 2: the consumer simulation is Bun. Tarballs still come from
 * `bun pm pack`; install and execution are
 * Bun only. `--offline` cannot resolve third-party ranges from a cold cache
 * (bun needs cached manifests), so the retry is `--prefer-offline`: registry
 * metadata for externals only — first-party content always comes from the
 * tarballs, which the consumer lockfile records by path.
 *
 * `overrides` pin every packed name to its tarball: internal ranges like
 * unpublished internal ranges during a readiness gate, so
 * without the pin bun resolves them from the registry and the install fails.
 *
 * Plan 153 Task 4: the fixtures name their entry points, and the helper packs
 * their first-party closure too — a dependency such as
 * `@arnilo/prism-extensions/store-sqlite` reaching `@arnilo/prism-extensions/store-codecs`, or
 * a retired family package reaching it for the Postgres tree, cannot resolve from
 * the registry either, and a fixture should not have to re-list every internal
 * edge a package grows.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { activeBundles } from "../bundles.mjs";
import { expandWorkspaceDirs, readManifest } from "../package-truth.mjs";

export const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

/**
 * The requested packages plus every workspace package their `dependencies`/`peerDependencies`
 * name, so a packed consumer can satisfy an internal range locally.
 */
export function withFirstPartyClosure(packages) {
  const rootManifest = readManifest(join(repoRoot, "package.json"));
  const manifests = [".", ...expandWorkspaceDirs(repoRoot, rootManifest.workspaces).map((dir) => relative(repoRoot, dir))].map((dir) => ({
    dir,
    manifest: readManifest(join(repoRoot, dir, "package.json")),
  }));
  const dirByName = new Map(manifests.map(({ dir, manifest }) => [manifest.name, dir]));
  const bundles = activeBundles(repoRoot);
  const seen = new Map(
    packages.map((pkg) => {
      const bundle = bundles.find((bundle) => pkg.name === bundle.name || pkg.name.startsWith(`${bundle.name}/`));
      const owner = bundle ? { dir: bundle.dir, name: bundle.name } : pkg;
      return [owner.name, owner];
    }),
  );
  const queue = [...seen.values()];
  while (queue.length > 0) {
    const pkg = queue.shift();
    const { dependencies = {}, peerDependencies = {} } = JSON.parse(readFileSync(join(repoRoot, pkg.dir, "package.json"), "utf8"));
    for (const name of [...Object.keys(dependencies), ...Object.keys(peerDependencies)]) {
      if (seen.has(name)) continue;
      const dir = dirByName.get(name);
      if (!dir) continue; // external dependency: resolved from the registry
      const entry = { dir, name };
      seen.set(name, entry);
      queue.push(entry);
    }
  }
  return [...seen.values()];
}

/**
 * Pack `packages` ({dir, name}) and their first-party closure, then install into a fresh consumer dir. With
 * `closure: false` only the requested packages are packed, and `dependencies` (for example the unchanged bundles of
 * a patch at their published versions) resolve from the registry.
 */
export function createPackedConsumer(requested, dependencies = {}, { closure = true } = {}) {
  const packages = closure ? withFirstPartyClosure(requested) : requested;
  const staging = mkdtempSync(join(tmpdir(), "prism-e2e-pack-"));
  const consumer = mkdtempSync(join(tmpdir(), "prism-e2e-consumer-"));
  for (const pkg of packages) {
    const r = spawnSync("bun", ["pm", "pack", "--destination", staging], {
      cwd: join(repoRoot, pkg.dir),
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(`bun pm pack failed for ${pkg.name}:\n${r.stdout}\n${r.stderr}`);
  }
  const tarballs = readdirSync(staging)
    .filter((f) => f.endsWith(".tgz"))
    .map((f) => join(staging, f));
  const overrides = Object.fromEntries(
    packages.map((pkg) => {
      const manifest = JSON.parse(readFileSync(join(repoRoot, pkg.dir, "package.json"), "utf8"));
      const tgz = `${manifest.name.replace(/^@/, "").replace(/\//g, "-")}-${manifest.version}.tgz`;
      return [pkg.name, `file:${join(staging, tgz)}`];
    }),
  );
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ name: "prism-e2e-consumer", type: "module", overrides, dependencies }, null, 2),
  );
  let install = spawnSync(
    "bun",
    ["install", ...tarballs, "--ignore-scripts", "--offline", "--no-audit", "--no-fund", "--no-update-notifier"],
    {
      cwd: consumer,
      encoding: "utf8",
    },
  );
  if (install.status !== 0) {
    // Cold cache fallback: same tarballs, registry metadata allowed for externals only.
    install = spawnSync(
      "bun",
      ["install", ...tarballs, "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund", "--no-update-notifier"],
      {
        cwd: consumer,
        encoding: "utf8",
      },
    );
  }
  const cleanup = () => {
    rmSync(staging, { recursive: true, force: true });
    rmSync(consumer, { recursive: true, force: true });
  };
  return {
    consumer,
    tarballNames: tarballs.map((f) => f.split("/").pop()),
    installStatus: install.status,
    installOut: install.stdout + install.stderr,
    cleanup,
  };
}

/** Installed version of a first-party package inside the consumer. */
export function installedVersion(consumer, name) {
  return JSON.parse(readFileSync(join(consumer, "node_modules", name.split("/").slice(0, 2).join("/"), "package.json"), "utf8")).version;
}

/** Probe: resolved specifier path inside the consumer (must not be the repo). */
export function resolveFromConsumer(consumer, specifier) {
  const r = spawnSync("bun", ["-e", `import('${specifier}').then(() => console.log(import.meta.resolve('${specifier}')))`], {
    cwd: consumer,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`resolve probe failed for ${specifier}:\n${r.stdout}\n${r.stderr}`);
  return r.stdout.trim();
}
