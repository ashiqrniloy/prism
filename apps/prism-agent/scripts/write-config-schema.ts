/**
 * Writes `apps/prism-agent/prism-agent.schema.json` from `src/host/config-schema.ts` for editors.
 * `bun apps/prism-agent/scripts/write-config-schema.ts`; `--check` exits 1 when the file is stale.
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeHostConfigSchema } from "@arnilo/prism-hosts/kit";
import { hostConfigDefinition } from "../src/host/config-schema.js";

const target = fileURLToPath(new URL("../prism-agent.schema.json", import.meta.url));
if (process.argv.includes("--check")) {
  const dir = await mkdtemp(join(tmpdir(), "prism-agent-schema-"));
  try {
    const generatedPath = join(dir, "prism-agent.schema.json");
    await writeHostConfigSchema(hostConfigDefinition, generatedPath);
    const expected = await readFile(generatedPath, "utf8");
    const current = existsSync(target) ? await readFile(target, "utf8") : "";
    if (current !== expected) {
      process.stderr.write("prism-agent.schema.json is stale: run bun apps/prism-agent/scripts/write-config-schema.ts\n");
      process.exitCode = 1;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
} else {
  await writeHostConfigSchema(hostConfigDefinition, target);
}
