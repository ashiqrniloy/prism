import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostBuilderError, loadHostBuilderIndex, readExampleSource } from "../index.js";
import { hostBuilderIndexVersion } from "../indexes.js";

describe("host-builder indexes", () => {
  it("loads the shipped indexes lazily and describes the kernel", async () => {
    const api = await loadHostBuilderIndex("api");
    assert.equal(api.schemaVersion, 1);
    const kernel = api.packages.find((pkg) => pkg.name === "@arnilo/prism");
    const createAgent = kernel?.entries.find((entry) => entry.subpath === ".")?.exports.find((row) => row.name === "createAgent");
    assert.equal(createAgent?.kind, "function");
    assert.match(createAgent?.signature ?? "", /createAgent\(/);
    const errors = await loadHostBuilderIndex("errors");
    assert.ok(errors.codes.some((row) => row.code === "skill_conflict" && row.namespace === "short"));
    assert.equal(await loadHostBuilderIndex("api"), api, "a second load is cached");
  });

  it("serves an indexed example and refuses everything else", async () => {
    const source = await readExampleSource("examples/define-package.ts");
    assert.match(source, /definePackage/);
    for (const path of [
      "examples/nope.ts",
      "../../package.json",
      "/etc/passwd",
      "examples/../package.json",
      "examples/fixtures/hello-package/package.json",
    ]) {
      await assert.rejects(
        readExampleSource(path),
        (error: unknown) => error instanceof HostBuilderError && error.code === "ERR_PRISM_HOST_BUILDER_EXAMPLE",
        path,
      );
    }
  });

  it("fails with ERR_PRISM_HOST_BUILDER_INDEX on a missing or headerless index", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-host-builder-"));
    try {
      await assert.rejects(
        loadHostBuilderIndex("api", { dataDir: dir }),
        (error: unknown) => error instanceof HostBuilderError && error.code === "ERR_PRISM_HOST_BUILDER_INDEX",
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "api.json"), '{"packages":[]}');
      await assert.rejects(loadHostBuilderIndex("api", { dataDir: dir }), /no schemaVersion 1 header/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tampered_index_is_refused: a body that no longer hashes to contentHash fails with ERR_PRISM_HOST_BUILDER_INDEX", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-host-builder-"));
    const shipped = fileURLToPath(new URL("../../data/", import.meta.url));
    try {
      for (const name of ["api", "errors", "examples", "retired-names"])
        copyFileSync(join(shipped, `${name}.json`), join(dir, `${name}.json`));
      assert.equal((await loadHostBuilderIndex("errors", { dataDir: dir })).schemaVersion, 1, "an untouched copy loads");
      const text = readFileSync(join(dir, "api.json"), "utf8");
      assert.ok(text.includes('"createAgent"'));
      writeFileSync(join(dir, "api.json"), text.replace('"createAgent"', '"createAgentX"'));
      await assert.rejects(
        loadHostBuilderIndex("api", { dataDir: dir }),
        (error: unknown) =>
          error instanceof HostBuilderError &&
          error.code === "ERR_PRISM_HOST_BUILDER_INDEX" &&
          /does not match its contentHash/.test(error.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("indexes written for different Prism versions are refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-host-builder-"));
    const shipped = fileURLToPath(new URL("../../data/", import.meta.url));
    try {
      for (const name of ["api", "errors", "examples", "retired-names"])
        copyFileSync(join(shipped, `${name}.json`), join(dir, `${name}.json`));
      const version = await hostBuilderIndexVersion({ dataDir: dir });
      assert.equal(version, (await loadHostBuilderIndex("api")).prismVersion);
      const other = mkdtempSync(join(tmpdir(), "prism-host-builder-"));
      try {
        for (const name of ["api", "errors", "examples", "retired-names"])
          copyFileSync(join(dir, `${name}.json`), join(other, `${name}.json`));
        // The version is a header field, outside the hashed body, so this copy still passes its hash check.
        const errors = readFileSync(join(other, "errors.json"), "utf8").replace(`"prismVersion": "${version}"`, '"prismVersion": "0.0.1"');
        writeFileSync(join(other, "errors.json"), errors);
        await assert.rejects(hostBuilderIndexVersion({ dataDir: other }), /errors 0\.0\.1/);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
