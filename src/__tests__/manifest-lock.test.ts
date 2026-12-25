import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assignSlot,
  configure,
  install,
  ManifestError,
  readManifest,
  remove,
  restore,
  scopeDirs,
  setEnabled,
  update,
} from "../manifest/index.js";
import { withScopeLock } from "../manifest/lock.js";
import { delay } from "../util/time.js";

const fixture = new URL("./fixtures/manifest/hello-package/", import.meta.url);
const tempDirs: string[] = [];

async function project() {
  const root = await mkdtemp(join(tmpdir(), "prism-lock-"));
  tempDirs.push(root);
  const env = { ...process.env, BUN_TMPDIR: tmpdir(), BUN_INSTALL_CACHE_DIR: join(root, "cache") };
  return { root, home: join(root, "home"), env };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function writeFixturePackage(dir: string, version: string, capabilities: readonly string[] = ["host-ui"]): Promise<void> {
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "@acme/hello", version, type: "module", exports: { ".": "./src/index.ts" } }, null, 2),
  );
  await writeFile(
    join(dir, "src", "index.ts"),
    `export default {
  name: "@acme/hello",
  version: ${JSON.stringify(version)},
  description: "Manifest fixture package.",
  requires: { api: 2 },
  capabilities: ${JSON.stringify(capabilities)},
  config: {
    type: "object",
    properties: {
      greeting: { type: "string", default: "hello" },
      apiKey: { type: "string", "x-prism-secret": true },
    },
  },
  setup() {},
};
`,
  );
}

describe("manifest scope lock", () => {
  it("held_lock_times_out_with_lock_held", async () => {
    const loc = await project();
    const dirs = scopeDirs({ scope: "project", root: loc.root, home: loc.home });
    await mkdir(dirs.base, { recursive: true });
    const lockPath = join(dirs.base, ".lock");
    await writeFile(lockPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });

    await assert.rejects(
      withScopeLock(dirs, async () => "never", { lockWaitMs: 60 }),
      (error: unknown) => {
        assert.ok(error instanceof ManifestError);
        assert.equal(error.code, "lock_held");
        assert.match(error.message, new RegExp(`pid ${process.pid}`));
        return true;
      },
    );
    // The holder's lock file was not deleted by the timed-out contender.
    assert.ok(existsSync(lockPath));
  });

  it("stale_lock_is_taken_over", async () => {
    const loc = await project();
    const dirs = scopeDirs({ scope: "project", root: loc.root, home: loc.home });
    await mkdir(dirs.base, { recursive: true });
    const lockPath = join(dirs.base, ".lock");
    // Spawn and wait for a short-lived child so we get a guaranteed dead PID.
    const proc = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
    const deadPid = proc.pid;
    assert.ok(typeof deadPid === "number" && deadPid > 0);

    await writeFile(lockPath, `${JSON.stringify({ pid: deadPid, startedAt: "2020-01-01T00:00:00.000Z" })}\n`, { mode: 0o600 });

    let insidePid: number | undefined;
    const result = await withScopeLock(
      dirs,
      async () => {
        const content = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number; startedAt: string };
        insidePid = content.pid;
        assert.equal(typeof content.startedAt, "string");
        return "acquired";
      },
      { lockWaitMs: 500 },
    );
    assert.equal(result, "acquired");
    assert.equal(insidePid, process.pid);
    // Lock is released once the callback finishes.
    assert.equal(existsSync(lockPath), false);
  });

  it("every_manifest_writer_honors_the_scope_lock", async () => {
    const loc = await project();
    const dirs = scopeDirs({ scope: "project", root: loc.root, home: loc.home });
    const src = join(loc.root, "src-v1");
    await cp(fixture, src, { recursive: true });
    await install(`file:${src}`, { scope: "project", root: loc.root, home: loc.home, env: loc.env });

    const lockPath = join(dirs.base, ".lock");
    await writeFile(lockPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    const common = { scope: "project" as const, root: loc.root, home: loc.home, env: loc.env, lockWaitMs: 50 };

    await assert.rejects(install(`file:${src}`, common), { code: "lock_held" });
    await assert.rejects(remove("@acme/hello", common), { code: "lock_held" });
    await assert.rejects(configure("@acme/hello", { greeting: "hi" }, { ...common, trustProject: () => true }), { code: "lock_held" });
    await assert.rejects(setEnabled("@acme/hello", false, common), { code: "lock_held" });
    await assert.rejects(assignSlot("store", "@acme/hello", common), { code: "lock_held" });
    await assert.rejects(restore(common), { code: "lock_held" });
    await assert.rejects(update("@acme/hello", { ...common, packFrom: src, review: () => true }), { code: "lock_held" });
  });

  it("concurrent_configure_and_update_both_land", async () => {
    const loc = await project();
    const v1 = join(loc.root, "pkg-v1");
    const v2 = join(loc.root, "pkg-v2");
    await writeFixturePackage(v1, "1.2.3", ["host-ui"]);
    await writeFixturePackage(v2, "1.2.4", ["host-ui"]);

    const base = { scope: "project" as const, root: loc.root, home: loc.home, env: loc.env };
    const installed = await install(`file:${v1}`, base);

    let reviewEntered!: () => void;
    const inReview = new Promise<void>((resolve) => {
      reviewEntered = resolve;
    });
    let releaseReview!: () => void;
    const allowFinish = new Promise<void>((resolve) => {
      releaseReview = resolve;
    });

    const updatePromise = update("@acme/hello", {
      ...base,
      packFrom: v2,
      review: async () => {
        reviewEntered();
        await allowFinish;
        return true;
      },
    });

    await inReview;
    // Start configure while update holds the scope lock; it must wait rather than race or overwrite.
    let configureDone = false;
    const configurePromise = configure(
      "@acme/hello",
      { greeting: "bonjour" },
      { ...base, trustProject: () => true, lockWaitMs: 5_000 },
    ).then(() => {
      configureDone = true;
    });

    await delay(60);
    assert.equal(configureDone, false, "configure must wait until update releases the scope lock");

    releaseReview();
    const [updated] = await Promise.all([updatePromise, configurePromise]);
    assert.equal(updated.length, 1);
    assert.equal(updated[0]!.status, "updated");
    assert.equal(updated[0]!.to.version, "1.2.4");

    const dirs = scopeDirs(base);
    const manifest = await readManifest(dirs);
    assert.ok(manifest);
    const entry = manifest.packages.find((record) => record.name === "@acme/hello");
    assert.ok(entry);
    assert.notEqual(entry.integrity, installed.integrity);
    assert.equal(entry.integrity, updated[0]!.to.integrity);
    assert.deepEqual(entry.config, { greeting: "bonjour" });
  });
});
