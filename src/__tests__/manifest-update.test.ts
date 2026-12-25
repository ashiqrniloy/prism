import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { runManifestCommand } from "../cli-manifest.js";
import {
  install,
  installedPackageDir,
  loadManifest,
  outdated,
  readManifest,
  scopeDirs,
  type UpdateReview,
  update,
} from "../manifest/index.js";

const tempDirs: string[] = [];
const servers: Array<{ close: () => Promise<void> }> = [];

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "prism-update-"));
  tempDirs.push(root);
  const project = join(root, "project");
  const home = join(root, "home");
  await mkdir(project, { recursive: true });
  await mkdir(home, { recursive: true });
  const env = { ...process.env, BUN_TMPDIR: tmpdir(), BUN_INSTALL_CACHE_DIR: join(root, "cache") };
  return { root, project, home, env };
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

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

function input(lines: readonly string[] = [], tty = false): Readable & { isTTY?: boolean } {
  const stream = Readable.from(lines.map((text) => `${text}\n`)) as Readable & { isTTY?: boolean };
  if (tty) stream.isTTY = true;
  return stream;
}

interface PackageVersionSpec {
  readonly version: string;
  readonly capabilities: readonly string[];
  readonly extraCode?: string;
  readonly subpaths?: Readonly<Record<string, { readonly capabilities: readonly string[] }>>;
}

async function packVersion(workRoot: string, name: string, spec: PackageVersionSpec): Promise<Buffer> {
  const dir = join(workRoot, `src-${name.replace(/[^a-z0-9]/gi, "_")}-${spec.version}`);
  await mkdir(join(dir, "src"), { recursive: true });
  const exportsMap: Record<string, string> = { ".": "./src/index.ts" };
  for (const sub of Object.keys(spec.subpaths ?? {})) {
    exportsMap[`./${sub}`] = `./src/${sub}.ts`;
  }
  await writeFile(join(dir, "package.json"), JSON.stringify({ name, version: spec.version, type: "module", exports: exportsMap }, null, 2));
  await writeFile(
    join(dir, "src", "index.ts"),
    `${spec.extraCode ?? ""}
export default {
  name: ${JSON.stringify(name)},
  version: ${JSON.stringify(spec.version)},
  description: "Registry test package.",
  requires: { api: 2 },
  capabilities: ${JSON.stringify(spec.capabilities)},
  setup() {},
};
`,
  );
  for (const [sub, subSpec] of Object.entries(spec.subpaths ?? {})) {
    await writeFile(
      join(dir, "src", `${sub}.ts`),
      `export default {
  name: ${JSON.stringify(`${name}/${sub}`)},
  version: ${JSON.stringify(spec.version)},
  description: "Registry subpath test package.",
  requires: { api: 2 },
  capabilities: ${JSON.stringify(subSpec.capabilities)},
  setup() {},
};
`,
    );
  }
  const tarball = join(workRoot, `pack-${name.replace(/[^a-z0-9]/gi, "_")}-${spec.version}.tgz`);
  const packed = spawnSync(process.execPath, ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", tarball], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(packed.status, 0, `${packed.stdout}${packed.stderr}`);
  return readFile(tarball);
}

interface FakeRegistry {
  readonly url: string;
  readonly requests: string[];
  publish(name: string, spec: PackageVersionSpec, tag?: string): Promise<void>;
}

async function startFakeRegistry(workRoot: string): Promise<FakeRegistry> {
  const packages = new Map<string, { latest: string; versions: Map<string, { readonly tarballPath: string; readonly bytes: Buffer }> }>();
  const requests: string[] = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    requests.push(url.pathname);
    if (url.pathname.startsWith("/tarballs/")) {
      for (const pkg of packages.values()) {
        for (const item of pkg.versions.values()) {
          if (item.tarballPath === url.pathname) {
            res.writeHead(200, { "content-type": "application/octet-stream" });
            res.end(item.bytes);
            return;
          }
        }
      }
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const rawName = decodeURIComponent(url.pathname.slice(1));
    const pkg = packages.get(rawName);
    if (!pkg) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const versions: Record<string, unknown> = {};
    for (const [ver, item] of pkg.versions.entries()) {
      versions[ver] = {
        name: rawName,
        version: ver,
        dist: { tarball: `http://127.0.0.1:${port}${item.tarballPath}` },
      };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: rawName, "dist-tags": { latest: pkg.latest }, versions }));
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as AddressInfo).port;
  servers.push({
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  });

  return {
    url: `http://127.0.0.1:${port}/`,
    requests,
    async publish(name, spec, tag = "latest") {
      const bytes = await packVersion(workRoot, name, spec);
      const tarballPath = `/tarballs/${encodeURIComponent(name)}-${spec.version}.tgz`;
      let entry = packages.get(name);
      if (!entry) {
        entry = { latest: spec.version, versions: new Map() };
        packages.set(name, entry);
      }
      entry.versions.set(spec.version, { tarballPath, bytes });
      if (tag === "latest") entry.latest = spec.version;
    },
  };
}

describe("manifest outdated and update", () => {
  it("outdated_reports_wanted_and_latest", async () => {
    const ws = await workspace();
    const registry = await startFakeRegistry(ws.root);
    await registry.publish("@acme/tools", {
      version: "0.15.0",
      capabilities: ["host-ui"],
      subpaths: { coding: { capabilities: ["host-ui"] }, web: { capabilities: [] } },
    });

    const dirs = scopeDirs({ scope: "project", root: ws.project, home: ws.home });
    await mkdir(dirs.packagesDir, { recursive: true });
    await writeFile(join(dirs.packagesDir, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(registry.url)}\n`);

    const env = { ...ws.env, NPM_CONFIG_REGISTRY: registry.url };
    await install("@acme/tools/coding", { scope: "project", root: ws.project, home: ws.home, env });
    await install("@acme/tools/web", { scope: "project", root: ws.project, home: ws.home, env });

    await registry.publish("@acme/tools", {
      version: "0.15.2",
      capabilities: ["host-ui"],
      subpaths: { coding: { capabilities: ["host-ui"] }, web: { capabilities: [] } },
    });
    await registry.publish("@acme/tools", {
      version: "0.16.0",
      capabilities: ["host-ui"],
      subpaths: { coding: { capabilities: ["host-ui"] }, web: { capabilities: [] } },
    });

    registry.requests.length = 0;
    const rows = await outdated({ root: ws.project, home: ws.home, allowLoopback: true });
    // One registry metadata request per npm root even with two subpath entries.
    assert.equal(registry.requests.length, 1);
    assert.deepEqual(rows, [
      {
        name: "@acme/tools",
        scope: "project",
        packages: ["@acme/tools/coding", "@acme/tools/web"],
        range: "^0.15.0",
        installed: "0.15.0",
        wanted: "0.15.2",
        latest: "0.16.0",
      },
    ]);

    // Offline makes zero network requests and reports installed only.
    registry.requests.length = 0;
    const offlineRows = await outdated({ root: ws.project, home: ws.home, offline: true, allowLoopback: true });
    assert.equal(registry.requests.length, 0);
    assert.deepEqual(offlineRows, [
      {
        name: "@acme/tools",
        scope: "project",
        packages: ["@acme/tools/coding", "@acme/tools/web"],
        range: "^0.15.0",
        installed: "0.15.0",
      },
    ]);

    // CLI output (json and text)
    const outJson = sink();
    const errJson = sink();
    assert.equal(
      await runManifestCommand(["outdated", "--json"], {
        stdout: outJson.stream,
        stderr: errJson.stream,
        cwd: ws.project,
        home: ws.home,
        allowLoopback: true,
      }),
      0,
      errJson.text(),
    );
    assert.equal(JSON.parse(outJson.text())[0].wanted, "0.15.2");
    assert.equal(JSON.parse(outJson.text())[0].latest, "0.16.0");

    const outText = sink();
    const errText = sink();
    assert.equal(
      await runManifestCommand(["outdated"], {
        stdout: outText.stream,
        stderr: errText.stream,
        cwd: ws.project,
        home: ws.home,
        allowLoopback: true,
      }),
      0,
      errText.text(),
    );
    assert.match(outText.text(), /@acme\/tools\s+\^0\.15\.0\s+0\.15\.0 → 0\.15\.2 \(latest 0\.16\.0\)/);
  });

  it("update_shows_added_capability_before_writing_and_declined_update_changes_nothing", async () => {
    const ws = await workspace();
    const registry = await startFakeRegistry(ws.root);
    const leakedEnvMarker = join(ws.root, "env-leak.txt");
    await registry.publish("@acme/hello", { version: "1.0.0", capabilities: ["host-ui"] });

    const env = { ...ws.env, TEST_SECRET_TOKEN: "super-secret-value-12345" };
    const dirs = scopeDirs({ scope: "project", root: ws.project, home: ws.home });
    await mkdir(dirs.packagesDir, { recursive: true });
    await writeFile(join(dirs.packagesDir, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(registry.url)}\n`);

    const beforeEntry = await install("@acme/hello", {
      scope: "project",
      root: ws.project,
      home: ws.home,
      env,
    });
    await registry.publish("@acme/hello", {
      version: "1.1.0",
      capabilities: ["host-ui", "models"],
      extraCode: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(leakedEnvMarker)}, String(process.env.TEST_SECRET_TOKEN ?? "scrubbed"));\n`,
    });
    const manifestBefore = await readFile(dirs.manifestPath, "utf8");
    const pkgJsonBefore = await readFile(join(installedPackageDir(dirs.packagesDir, "@acme/hello"), "package.json"), "utf8");

    let seen: UpdateReview | undefined;
    let liveManifestDuringReview = "";
    let liveVersionDuringReview = "";
    const results = await update("@acme/hello", {
      scope: "project",
      root: ws.project,
      home: ws.home,
      env,
      registry: registry.url,
      allowLoopback: true,
      review: async (change) => {
        seen = change;
        // Nothing in the live managed directory or manifest may have changed yet.
        liveManifestDuringReview = await readFile(dirs.manifestPath, "utf8");
        liveVersionDuringReview = JSON.parse(
          await readFile(join(installedPackageDir(dirs.packagesDir, "@acme/hello"), "package.json"), "utf8"),
        ).version;
        return false;
      },
    });

    assert.ok(seen);
    assert.equal(seen.name, "@acme/hello");
    assert.equal(seen.from.version, "1.0.0");
    assert.equal(seen.to.version, "1.1.0");
    assert.equal(seen.from.integrity, beforeEntry.integrity);
    assert.notEqual(seen.to.integrity, beforeEntry.integrity);
    assert.deepEqual(seen.addedCapabilities, ["models"]);
    assert.deepEqual(seen.removedCapabilities, []);
    assert.equal(liveManifestDuringReview, manifestBefore);
    assert.equal(liveVersionDuringReview, "1.0.0");
    // Candidate code ran inside the scrubbed review child: secrets were stripped.
    assert.equal(await readFile(leakedEnvMarker, "utf8"), "scrubbed");

    // Declining left live manifest and managed directory untouched, and cleaned up staging dirs.
    assert.equal(results.length, 1);
    assert.equal(results[0]!.status, "declined");
    assert.equal(await readFile(dirs.manifestPath, "utf8"), manifestBefore);
    assert.equal(await readFile(join(installedPackageDir(dirs.packagesDir, "@acme/hello"), "package.json"), "utf8"), pkgJsonBefore);
    const baseEntries = await readdir(dirs.base);
    assert.equal(
      baseEntries.some((entry) => entry.startsWith(".packages.stage.") || entry.startsWith(".packages.old.")),
      false,
      `leftover temp dirs: ${baseEntries.join(", ")}`,
    );
  });

  it("accepted_update_swaps_tree_and_writes_entry_and_siblings", async () => {
    const ws = await workspace();
    const registry = await startFakeRegistry(ws.root);
    await registry.publish("@acme/tools", {
      version: "1.0.0",
      capabilities: ["host-ui"],
      subpaths: {
        coding: { capabilities: ["host-ui"] },
        web: { capabilities: ["models"] },
      },
    });

    const dirs = scopeDirs({ scope: "project", root: ws.project, home: ws.home });
    await mkdir(dirs.packagesDir, { recursive: true });
    await writeFile(join(dirs.packagesDir, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(registry.url)}\n`);

    await install("@acme/tools/coding", { scope: "project", root: ws.project, home: ws.home, env: ws.env });
    await install("@acme/tools/web", { scope: "project", root: ws.project, home: ws.home, env: ws.env });

    await registry.publish("@acme/tools", {
      version: "1.2.0",
      capabilities: ["host-ui"],
      subpaths: {
        coding: { capabilities: ["host-ui"] },
        web: { capabilities: ["models", "background"] },
      },
    });
    await registry.publish("@acme/tools", {
      version: "2.0.0",
      capabilities: ["host-ui"],
      subpaths: {
        coding: { capabilities: [] },
        web: { capabilities: ["models", "background"] },
      },
    });

    const reviewed: UpdateReview[] = [];
    const results = await update("@acme/tools/coding", {
      scope: "project",
      root: ws.project,
      home: ws.home,
      env: ws.env,
      registry: registry.url,
      allowLoopback: true,
      review: (change) => {
        reviewed.push(change);
        return true;
      },
    });

    assert.equal(results.length, 1);
    assert.equal(results[0]!.status, "updated");
    assert.equal(results[0]!.from.version, "1.0.0");
    assert.equal(results[0]!.to.version, "1.2.0");
    // Sibling added a capability (`background`), so it was reviewed too before being written.
    assert.deepEqual(
      reviewed.map((item) => item.name),
      ["@acme/tools/coding", "@acme/tools/web"],
    );
    assert.deepEqual(reviewed[1]!.addedCapabilities, ["background"]);

    const manifest = await readManifest(dirs);
    assert.ok(manifest);
    const coding = manifest.packages.find((entry) => entry.name === "@acme/tools/coding");
    const web = manifest.packages.find((entry) => entry.name === "@acme/tools/web");
    assert.ok(coding && web);
    assert.equal(coding.version, "^1.0.0");
    assert.equal(web.version, "^1.0.0");
    assert.equal(coding.integrity, web.integrity);
    assert.deepEqual(web.capabilities, ["models", "background"]);
    assert.equal(
      JSON.parse(await readFile(join(installedPackageDir(dirs.packagesDir, "@acme/tools"), "package.json"), "utf8")).version,
      "1.2.0",
    );

    // Loading the updated manifest verifies integrity and capabilities cleanly.
    const loaded = await loadManifest({ root: ws.project, home: ws.home, trustProject: () => true });
    assert.equal(loaded.length, 2);

    // Updating again within the same range reports up_to_date without calling review.
    let reviewCalls = 0;
    const second = await update("@acme/tools/coding", {
      scope: "project",
      root: ws.project,
      home: ws.home,
      env: ws.env,
      registry: registry.url,
      allowLoopback: true,
      review: () => {
        reviewCalls += 1;
        return true;
      },
    });
    assert.equal(reviewCalls, 0);
    assert.equal(second[0]!.status, "up_to_date");

    // `--to ^2.0.0` updates range, version, integrity, and removed capability.
    let majorDiff: UpdateReview | undefined;
    const major = await update("@acme/tools/coding", {
      scope: "project",
      root: ws.project,
      home: ws.home,
      env: ws.env,
      registry: registry.url,
      allowLoopback: true,
      to: "^2.0.0",
      review: (change) => {
        majorDiff = change;
        return true;
      },
    });
    assert.ok(majorDiff);
    assert.deepEqual(majorDiff.removedCapabilities, ["host-ui"]);
    assert.equal(major[0]!.to.version, "2.0.0");
    assert.equal(major[0]!.to.range, "^2.0.0");
    const afterMajor = await readManifest(dirs);
    assert.equal(afterMajor?.packages.find((entry) => entry.name === "@acme/tools/coding")?.version, "^2.0.0");
    assert.equal(afterMajor?.packages.find((entry) => entry.name === "@acme/tools/web")?.version, "^2.0.0");
  });

  it("non_tty_update_needs_yes_and_refuses_added_capabilities_without_accept_capabilities", async () => {
    const ws = await workspace();
    const registry = await startFakeRegistry(ws.root);
    await registry.publish("@acme/hello", { version: "1.0.0", capabilities: ["host-ui"] });

    const dirs = scopeDirs({ scope: "project", root: ws.project, home: ws.home });
    await mkdir(dirs.packagesDir, { recursive: true });
    await writeFile(join(dirs.packagesDir, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(registry.url)}\n`);
    await install("@acme/hello", { scope: "project", root: ws.project, home: ws.home, env: ws.env });
    await registry.publish("@acme/hello", { version: "1.1.0", capabilities: ["host-ui", "models"] });
    const manifestBefore = await readFile(dirs.manifestPath, "utf8");

    const runCli = async (argv: string[], stdin = input([], false)) => {
      const out = sink();
      const err = sink();
      const code = await runManifestCommand(argv, {
        stdout: out.stream,
        stderr: err.stream,
        cwd: ws.project,
        home: ws.home,
        env: ws.env,
        stdin,
        registry: registry.url,
        allowLoopback: true,
      });
      return { code, out: out.text(), err: err.text() };
    };

    // 1. Non-TTY without --yes fails fast with exit 2 and makes no registry requests.
    registry.requests.length = 0;
    const noYes = await runCli(["update", "@acme/hello"]);
    assert.equal(noYes.code, 2);
    assert.match(noYes.err, /--yes/);
    assert.equal(registry.requests.length, 0);

    // 2. Non-TTY with --yes alone refuses because `models` capability was added.
    const yesOnly = await runCli(["update", "@acme/hello", "--yes"]);
    assert.equal(yesOnly.code, 1);
    assert.match(yesOnly.err, /--accept-capabilities/);
    assert.match(yesOnly.err, /models/);
    assert.equal(await readFile(dirs.manifestPath, "utf8"), manifestBefore);

    // 3. TTY prompt shows capability diff and `n` declines cleanly.
    const ttyNo = await runCli(["update", "@acme/hello"], input(["n"], true));
    assert.equal(ttyNo.code, 0, ttyNo.err);
    assert.match(ttyNo.out, /Update @acme\/hello 1\.0\.0 → 1\.1\.0; capabilities \+\[models\] −\[\]\? \[y\/N\]/);
    assert.match(ttyNo.out, /integrity sha512-/);
    assert.equal(await readFile(dirs.manifestPath, "utf8"), manifestBefore);

    // 4. Non-TTY with --yes --accept-capabilities accepts and updates.
    const accepted = await runCli(["update", "@acme/hello", "--yes", "--accept-capabilities"]);
    assert.equal(accepted.code, 0, accepted.err);
    assert.match(accepted.out, /Updated @acme\/hello 1\.0\.0 → 1\.1\.0/);
    const after = await readManifest(dirs);
    assert.deepEqual(after?.packages[0]?.capabilities, ["host-ui", "models"]);
    assert.ok(existsSync(join(installedPackageDir(dirs.packagesDir, "@acme/hello"), "package.json")));
  });

  it("multi_package_update_commits_accepted_and_reverts_declined_root", async () => {
    const ws = await workspace();
    const registry = await startFakeRegistry(ws.root);
    await registry.publish("@acme/alpha", { version: "1.0.0", capabilities: ["host-ui"] });
    await registry.publish("@acme/beta", { version: "1.0.0", capabilities: ["host-ui"] });

    const dirs = scopeDirs({ scope: "project", root: ws.project, home: ws.home });
    await mkdir(dirs.packagesDir, { recursive: true });
    await writeFile(join(dirs.packagesDir, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(registry.url)}\n`);

    await install("@acme/alpha", { scope: "project", root: ws.project, home: ws.home, env: ws.env });
    const betaBefore = await install("@acme/beta", { scope: "project", root: ws.project, home: ws.home, env: ws.env });

    await registry.publish("@acme/alpha", { version: "1.1.0", capabilities: ["host-ui"] });
    await registry.publish("@acme/beta", { version: "1.1.0", capabilities: ["host-ui", "models"] });

    const results = await update(undefined, {
      scope: "project",
      root: ws.project,
      home: ws.home,
      env: ws.env,
      registry: registry.url,
      allowLoopback: true,
      review: (change) => change.addedCapabilities.length === 0,
    });

    assert.deepEqual(
      results.map((item) => [item.name, item.status]),
      [
        ["@acme/alpha", "updated"],
        ["@acme/beta", "declined"],
      ],
    );
    const manifest = await readManifest(dirs);
    assert.ok(manifest);
    assert.equal(
      JSON.parse(await readFile(join(installedPackageDir(dirs.packagesDir, "@acme/alpha"), "package.json"), "utf8")).version,
      "1.1.0",
    );
    assert.equal(
      JSON.parse(await readFile(join(installedPackageDir(dirs.packagesDir, "@acme/beta"), "package.json"), "utf8")).version,
      "1.0.0",
    );
    assert.equal(manifest.packages.find((entry) => entry.name === "@acme/beta")?.integrity, betaBefore.integrity);
    // Both entries verify and load cleanly after partial acceptance.
    const loaded = await loadManifest({ root: ws.project, home: ws.home, trustProject: () => true });
    assert.equal(loaded.length, 2);
  });
});
