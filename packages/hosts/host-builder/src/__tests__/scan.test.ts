import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { HostBuilderError, loadHostBuilderIndex } from "../index.js";
import { MAX_SCAN_FILES, MAX_SCAN_HITS, scanRetired } from "../scan.js";
import { createHostBuilderMcpServer } from "../server.js";
import { cleanup, projectRoot, tempDir, write } from "./fixture.js";

const BIN = join(import.meta.dirname, "../../bin/prism-host-builder.ts");
const REPO = join(import.meta.dirname, "../../../../..");

afterEach(cleanup);

async function retiredIndex() {
  return loadHostBuilderIndex("retired-names");
}

describe("prism_scan_retired", () => {
  it("scan_finds_retired_package_import_with_successor", async () => {
    const root = tempDir("host-builder-scan-");
    write(
      root,
      "src/agent.ts",
      [
        'import { createAgent } from "@arnilo/prism";',
        'import { show } from "@arnilo/prism-provider-anthropic";',
        'import { createAgentSession } from "@arnilo/prism";',
        'import "@arnilo/prism/node/config";',
        'const code = "ERR_PRISM_A2A";',
      ].join("\n"),
    );
    const result = await scanRetired({ root, index: await retiredIndex() });
    assert.equal(result.truncated, false);
    assert.equal(result.files, 1);
    const pkg = result.hits.find((hit) => hit.kind === "package");
    assert.deepEqual(pkg, {
      file: "src/agent.ts",
      line: 2,
      name: "@arnilo/prism-provider-anthropic",
      kind: "package",
      useInstead: "@arnilo/prism-ai/anthropic",
    });
    const exported = result.hits.find((hit) => hit.kind === "export");
    assert.equal(exported?.name, "createAgentSession");
    assert.equal(exported?.line, 3);
    assert.match(exported?.useInstead ?? "", /agent\.session/);
    const subpath = result.hits.find((hit) => hit.kind === "subpath");
    assert.equal(subpath?.name, "@arnilo/prism/node/config");
    assert.equal(subpath?.line, 4);
    const error = result.hits.find((hit) => hit.kind === "error");
    assert.deepEqual(error, { file: "src/agent.ts", line: 5, name: "ERR_PRISM_A2A", kind: "error" });
  });

  it("scan_skips_node_modules_and_managed_dir", async () => {
    const root = tempDir("host-builder-scan-skip-");
    write(root, "node_modules/pkg/index.js", 'import "@arnilo/prism-provider-anthropic";\n');
    write(root, "dist/bundle.js", 'import "@arnilo/prism-provider-anthropic";\n');
    write(root, ".prism/packages/pkg/src/index.ts", 'import "@arnilo/prism-provider-anthropic";\n');
    write(root, "src/kept.ts", 'import "@arnilo/prism-provider-anthropic";\n');
    const result = await scanRetired({ root, index: await retiredIndex() });
    assert.deepEqual(
      result.hits.map((hit) => hit.file),
      ["src/kept.ts"],
    );
    assert.equal(result.files, 1);
  });

  it("retired_map_is_current: the committed map matches its sources and --check passes", async () => {
    const index = await retiredIndex();
    assert.equal(index.schemaVersion, 1);
    assert.ok(index.packages.includes("@arnilo/prism-core"));
    assert.equal(index.successors["@arnilo/prism-provider-anthropic"], "@arnilo/prism-ai/anthropic");
    assert.ok(index.subpaths.includes("@arnilo/prism/node/config"));
    assert.ok(index.exports.some((entry) => entry.name === "createAgentSession"));
    assert.ok(index.errorCodes.includes("ERR_PRISM_A2A"));
    assert.ok(index.cliFlags.includes("--agents-config"));
    assert.ok(index.tools.some((tool) => tool.name === "repo_search"));
    assert.deepEqual(
      index.table.find((row) => row.retired === "defineAgent"),
      { retired: "defineAgent", useInstead: "createAgent" },
    );
    assert.ok(index.table.some((row) => row.retired === "createExtensionKernel"));
    assert.ok(index.table.some((row) => row.retired === "instructionInjectors"));
    const check = spawnSync(process.execPath, ["scripts/host-builder-index.mjs", "--check"], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(check.status, 0, check.stderr || check.stdout);
    assert.match(check.stdout, /host-builder-index: fresh/);
  });

  it("scan_bounds_are_enforced: hit and file limits stop with truncated and note", async () => {
    assert.equal(MAX_SCAN_FILES, 10_000);
    assert.equal(MAX_SCAN_HITS, 1_000);
    const index = await retiredIndex();
    const root = tempDir("host-builder-scan-bounds-");
    write(root, "src/many.ts", Array.from({ length: 8 }, (_, i) => `export const ERR_${i} = "ERR_PRISM_A2A";`).join("\n"));
    const capped = await scanRetired({ root, index, maxHits: 5 });
    assert.equal(capped.hits.length, 5);
    assert.equal(capped.truncated, true);
    assert.equal(capped.note, "hit limit 5 reached");

    const filesRoot = tempDir("host-builder-scan-files-");
    for (const name of ["a.ts", "b.ts", "c.ts"]) write(filesRoot, `src/${name}`, 'throw "ERR_PRISM_A2A";\n');
    const fileCapped = await scanRetired({ root: filesRoot, index, maxFiles: 2 });
    assert.equal(fileCapped.hits.length, 2);
    assert.equal(fileCapped.files, 2);
    assert.equal(fileCapped.truncated, true);
    assert.equal(fileCapped.note, "file limit 2 reached");
  });

  it("scan paths outside the project root are refused", async () => {
    const root = tempDir("host-builder-scan-contained-");
    write(root, "src/ok.ts", 'throw "ERR_PRISM_A2A";\n');
    await assert.rejects(
      scanRetired({ root, paths: ["../outside.ts"], index: await retiredIndex() }),
      (error: unknown) =>
        error instanceof HostBuilderError &&
        error.code === "ERR_PRISM_HOST_BUILDER_ENTRY" &&
        /resolves outside the project root/.test(error.message),
    );
  });

  it("the MCP tool and CLI both report hits and refuse paths outside the root", async () => {
    const root = await projectRoot();
    write(root, "src/agent.ts", 'import "@arnilo/prism-provider-anthropic";\n');
    const server = createHostBuilderMcpServer({ root });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "scan-test", version: "1" });
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const result = await client.callTool({ name: "prism_scan_retired", arguments: { paths: ["src"] } });
      const text = (result.content as Array<{ text: string }>).map((part) => part.text).join("");
      const body = JSON.parse(text) as { hits: Array<Record<string, unknown>> };
      assert.equal(body.hits[0]?.file, "src/agent.ts");
      assert.equal(body.hits[0]?.name, "@arnilo/prism-provider-anthropic");
      const refused = await client.callTool({ name: "prism_scan_retired", arguments: { paths: ["../outside"] } });
      assert.equal(refused.isError, true);
      const refusedText = (refused.content as Array<{ text: string }>).map((part) => part.text).join("");
      assert.match(refusedText, /ERR_PRISM_HOST_BUILDER_ENTRY/);
      assert.match(refusedText, /resolves outside the project root/);
    } finally {
      await client.close();
      await server.close();
    }

    const cli = spawnSync(process.execPath, [BIN, "scan", root], { encoding: "utf8", timeout: 30_000 });
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stdout, /src\/agent\.ts:1 @arnilo\/prism-provider-anthropic \(package\) → @arnilo\/prism-ai\/anthropic/);
    const empty = tempDir("host-builder-scan-clean-");
    write(empty, "src/ok.ts", "export const ok = 1;\n");
    const clean = spawnSync(process.execPath, [BIN, "scan", empty], { encoding: "utf8", timeout: 30_000 });
    assert.equal(clean.status, 0, clean.stderr || clean.stdout);
    assert.equal(clean.stdout, "");
  });
});
