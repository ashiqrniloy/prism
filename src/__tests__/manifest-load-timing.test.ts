// Serial timing stage (scripts/run-all-tests.mjs SERIAL_ROOT_FILES): a wall-clock ratio, measured alone.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPackageClosure, installedPackageDir, loadManifest, scopeDirs, writeManifest } from "../manifest/index.js";

describe("manifest load timing", () => {
  it("manifest_load_time_with_shared_tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-load-timing-"));
    const home = await mkdtemp(join(tmpdir(), "prism-load-timing-home-"));
    const dirs = scopeDirs({ scope: "project", root });
    // A ~3.6 MB shared dependency tree: 120 files of 30 KB.
    const shared = installedPackageDir(dirs.packagesDir, "shared-tree");
    await mkdir(join(shared, "lib"), { recursive: true });
    await writeFile(join(shared, "package.json"), JSON.stringify({ name: "shared-tree", version: "1.0.0" }));
    for (let i = 0; i < 120; i += 1) await writeFile(join(shared, "lib", `f${i}.js`), `// ${i}\n${"x".repeat(30_000)}\n`);
    const roots = ["@acme/r1", "@acme/r2", "@acme/r3", "@acme/r4"];
    for (const name of roots) {
      const dir = installedPackageDir(dirs.packagesDir, name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name,
          version: "1.0.0",
          type: "module",
          exports: { ".": "./index.js" },
          dependencies: { "shared-tree": "1.0.0" },
        }),
      );
      await writeFile(
        join(dir, "index.js"),
        `export default { name: ${JSON.stringify(name)}, version: "1.0.0", requires: { api: 3 }, setup() {} };\n`,
      );
    }
    const packages = [];
    for (const name of roots) {
      const integrity = await hashPackageClosure(dirs.packagesDir, name, "project");
      packages.push({ name, version: "1.0.0", integrity, capabilities: [], config: {}, enabled: true, optional: false });
    }
    await writeManifest(dirs, { version: 1, packages } as never);
    const options = { root, home, scopes: ["project" as const], trustProject: () => true };
    await loadManifest(options); // warm the import cache and the page cache

    // Today's cost: each root hashes its whole closure on its own, one after another.
    const before = async () => {
      for (const name of roots) await hashPackageClosure(dirs.packagesDir, name, "project");
    };
    const best = async (run: () => Promise<unknown>) => {
      let min = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 5; i += 1) {
        const start = performance.now();
        await run();
        min = Math.min(min, performance.now() - start);
      }
      return min;
    };
    assert.equal((await loadManifest(options)).length, 4);
    const baseline = await best(before);
    const now = await best(() => loadManifest(options));
    assert.ok(now <= baseline * 0.4, `loadManifest ${now.toFixed(1)} ms > 40% of ${baseline.toFixed(1)} ms`);
  });
});
