/**
 * Writes `apps/prism-agent/prism-agent.schema.json` from `src/host/config-schema.ts` for editors.
 * `bun apps/prism-agent/scripts/write-config-schema.ts`; `--check` exits 1 when the file is stale.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hostConfigSchemaFile } from "../src/host/config-schema.js";

const target = fileURLToPath(new URL("../prism-agent.schema.json", import.meta.url));
const text = hostConfigSchemaFile();
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current !== text) {
    process.stderr.write("prism-agent.schema.json is stale: run bun apps/prism-agent/scripts/write-config-schema.ts\n");
    process.exitCode = 1;
  }
} else {
  writeFileSync(target, text);
}
