import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { runManifestCommand } from "../src/cli-manifest.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUN = process.execPath;

for (const shape of ["cli", "worker", "server", "slack"]) {
  test(`new_host_${shape}_typechecks_and_passes_its_test`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `prism-template-${shape}-`));
    try {
      const run = (args) => {
        const result = Bun.spawnSync({ cmd: args, cwd: dir, timeout: 30_000 });
        assert.equal(result.exitCode, 0, result.stdout.toString() + result.stderr.toString());
      };
      const stderr = new PassThrough();
      let errors = "";
      stderr.on("data", (chunk) => {
        errors += chunk.toString();
      });
      const code = await runManifestCommand(["new", "host", shape, "demo-host", "--dir", dir, "--no-install"], {
        cwd: dir,
        stdout: new PassThrough(),
        stderr,
      });
      assert.equal(code, 0, errors);

      const modules = join(dir, "node_modules");
      mkdirSync(modules);
      for (const name of ["@arnilo", "@types", "bun-types", "typescript"]) {
        symlinkSync(join(ROOT, "node_modules", name), join(modules, name), "dir");
      }
      run([join(ROOT, "node_modules/.bin/tsc"), "--noEmit"]);
      run([BUN, "test"]);
      if (shape === "server") {
        run([
          BUN,
          "-e",
          `
          import { readFile, writeFile } from "node:fs/promises";
          import { startServer } from "./src/main.ts";
          process.env.PRISM_TEMPLATE_TEST_BEARER = "server-test-token";
          const config = JSON.parse(await readFile("./host.json", "utf8"));
          await writeFile("./probe.json", JSON.stringify({ ...config, port: 0, bearerToken: "env:PRISM_TEMPLATE_TEST_BEARER" }));
          const host = await startServer("./probe.json");
          try {
            const base = "http://127.0.0.1:" + host.server.port;
            for (const path of ["/healthz", "/readyz"]) {
              const response = await fetch(base + path);
              if (response.status !== 200) throw new Error(path + " returned " + response.status);
            }
          } finally {
            await host.close();
          }
        `,
        ]);
      }
      if (shape === "cli" || shape === "worker") {
        run([
          BUN,
          "-e",
          `
          import { loadHostConfig } from "@arnilo/prism-hosts/kit";
          import { configuredModel, createHostAgent } from "./src/agent.ts";
          import { Config } from "./src/config.ts";
          const loaded = await loadHostConfig(Config, "./host.json");
          const agent = await createHostAgent(loaded.config, configuredModel(loaded));
          await agent.dispose();
        `,
        ]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 65_000);
}
