import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createTrustStore, loadManifest, type ManifestTrustRequest, scopeDirs } from "../manifest/index.js";

async function tmp(label: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `prism-trust-store-${label}-`));
}

function request(path: string, digest: string): ManifestTrustRequest {
  return { path, digest, packages: [], slots: {} };
}

async function writeScope(path: string, manifest: unknown): Promise<{ text: string; digest: string }> {
  await mkdir(dirname(path), { recursive: true });
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path, text);
  return { text, digest: `sha256-${createHash("sha256").update(text).digest("hex")}` };
}

describe("persistent project trust store", () => {
  it("remembered_trust_skips_the_prompt", async () => {
    const root = await tmp("root");
    const path = join(await tmp("store"), "trust.json");
    const manifestPath = scopeDirs({ scope: "project", root }).manifestPath;
    const store = createTrustStore({ path });
    let asked = 0;
    const ask = async () => {
      asked++;
      return true;
    };
    const wrapped = store.trustProject(ask);
    assert.equal(await wrapped(request(manifestPath, "sha256-one")), true);
    assert.equal(asked, 1);
    assert.equal(await wrapped(request(manifestPath, "sha256-one")), true);
    assert.equal(asked, 1, "the remembered answer skipped the prompt");

    const entries = await store.list();
    assert.equal(entries.length, 1);
    assert.deepEqual({ root: entries[0]!.root, digest: entries[0]!.digest }, { root: await realpath(root), digest: "sha256-one" });
    assert.equal(typeof entries[0]!.decidedAt, "string");

    // A fresh store on the same file remembers as well.
    const again = createTrustStore({ path });
    assert.equal(await again.trustProject(() => assert.fail("not asked"))(request(manifestPath, "sha256-one")), true);
  });

  it("changed_manifest_asks_again", async () => {
    const root = await tmp("root");
    const path = join(await tmp("store"), "trust.json");
    const manifestPath = scopeDirs({ scope: "project", root }).manifestPath;
    const store = createTrustStore({ path });
    assert.equal(await store.trustProject(async () => true)(request(manifestPath, "sha256-one")), true);

    let asked = 0;
    const answerTwo = store.trustProject(async () => {
      asked++;
      return true;
    });
    assert.equal(await answerTwo(request(manifestPath, "sha256-two")), true);
    assert.equal(asked, 1, "a changed digest asks again");
    const entries = await store.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.digest, "sha256-two");

    // The old digest is no longer remembered after the replacement.
    let askedOld = 0;
    await store.trustProject(async () => {
      askedOld++;
      return false;
    })(request(manifestPath, "sha256-one"));
    assert.equal(askedOld, 1);
  });

  it("declined_answer_is_not_stored", async () => {
    const root = await tmp("root");
    const path = join(await tmp("store"), "trust.json");
    const store = createTrustStore({ path });
    let asked = 0;
    const answer = store.trustProject(async () => {
      asked++;
      return false;
    });
    const manifestPath = scopeDirs({ scope: "project", root }).manifestPath;
    assert.equal(await answer(request(manifestPath, "sha256-no")), false);
    assert.equal(asked, 1);
    assert.deepEqual(await store.list(), []);
    await assert.rejects(() => stat(path), { code: "ENOENT" }, "declining writes no file");
    assert.equal(await answer(request(manifestPath, "sha256-no")), false);
    assert.equal(asked, 2, "the declined manifest asks again");
  });

  it("trust_file_is_0600_and_bounded", async () => {
    const root = await tmp("root");
    const storeDir = await tmp("store");
    const path = join(storeDir, "trust.json");
    const entries = Array.from({ length: 1_000 }, (_, index) => ({
      root: `/projects/${index}`,
      digest: `sha256-${index}`,
      decidedAt: "2026-01-01T00:00:00.000Z",
    }));
    await writeFile(path, JSON.stringify({ version: 1, entries }));
    const store = createTrustStore({ path });
    let asked = 0;
    const manifestPath = scopeDirs({ scope: "project", root }).manifestPath;
    assert.equal(
      await store.trustProject(async () => {
        asked++;
        return true;
      })(request(manifestPath, "sha256-new")),
      true,
    );
    assert.equal(asked, 1);

    const listed = await store.list();
    assert.equal(listed.length, 1_000, "bounded to 1,000 entries");
    assert.equal(
      listed.some((entry) => entry.root === "/projects/0"),
      false,
      "oldest entry dropped",
    );
    assert.equal(listed.at(-1)?.root, await realpath(root));
    assert.equal(listed.at(-1)?.digest, "sha256-new");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const raw = JSON.parse(await readFile(path, "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.entries.length, 1_000);
  });

  it("corrupt_trust_file_is_empty_and_warns", async () => {
    const path = join(await tmp("store"), "trust.json");
    await writeFile(path, "{not json");
    const warnings: string[] = [];
    const store = createTrustStore({ path, onWarning: (message) => warnings.push(message) });
    assert.deepEqual(await store.list(), []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /trust\.json/);

    const root = await tmp("root");
    let asked = 0;
    const manifestPath = scopeDirs({ scope: "project", root }).manifestPath;
    assert.equal(
      await store.trustProject(async () => {
        asked++;
        return false;
      })(request(manifestPath, "sha256-x")),
      false,
    );
    assert.equal(asked, 1);
    assert.equal(warnings.length, 1, "reported once");
  });

  it("load_manifest_uses_the_remembered_digest", async () => {
    const root = await tmp("root");
    const home = await tmp("home");
    const path = join(home, "trust.json");
    const manifestPath = scopeDirs({ scope: "project", root }).manifestPath;
    const written = await writeScope(manifestPath, {
      version: 1,
      packages: [{ name: "@acme/missing", version: "^1.0.0", integrity: `sha512-${"A".repeat(86)}==`, capabilities: [] }],
    });
    const store = createTrustStore({ path });
    let asked = 0;
    const trustProject = store.trustProject(async (seen) => {
      asked++;
      assert.equal(seen.digest, written.digest);
      assert.equal(seen.path, manifestPath);
      return true;
    });
    const load = () =>
      loadManifest({ root, home, trustProject }).catch((error: { code?: string }) => {
        assert.equal(error.code, "package_missing");
      });
    await load();
    assert.equal(asked, 1);
    await load();
    assert.equal(asked, 1, "the second load reused the remembered digest");
    assert.equal((await store.list())[0]?.digest, written.digest);
  });
});
