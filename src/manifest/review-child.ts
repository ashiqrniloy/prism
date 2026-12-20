/**
 * The review import of `install`, run in a child `bun` process (plan 253 Task 11). The parent starts it with
 * an allowlisted environment (no registry tokens), so a package's top-level code runs here, never in the
 * process that holds them. Arguments: `<packagesDir> <name> <integrity> <scope> <resultFile>`. The outcome is
 * written to the result file as JSON, so module code that prints to stdout cannot corrupt it.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { importDefinition } from "./definition.js";
import { ManifestError } from "./errors.js";

/** What the child writes to its result file. */
type ReviewChildResult =
  | { readonly ok: true; readonly name: string; readonly version: string; readonly capabilities: readonly string[] }
  | { readonly ok: false; readonly code: string; readonly message: string };

async function main(argv: readonly string[]): Promise<void> {
  const [packagesDir, name, integrity, scope, resultFile] = argv;
  if (!packagesDir || !name || !integrity || (scope !== "user" && scope !== "project") || !resultFile) {
    process.exitCode = 2;
    return;
  }
  let result: ReviewChildResult;
  try {
    const definition = await importDefinition(packagesDir, { name, integrity }, scope);
    result = { ok: true, name: definition.name, version: definition.version, capabilities: [...(definition.capabilities ?? [])] };
  } catch (error) {
    result =
      error instanceof ManifestError
        ? { ok: false, code: error.code, message: error.message }
        : { ok: false, code: "import_failed", message: `Package ${name} (${scope}) could not be imported.` };
  }
  writeFileSync(resultFile, JSON.stringify(result), { mode: 0o600 });
}

// Runs only when spawned as a script, never when imported.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
  // Module code may leave timers or handles open; the review is done once the result is written.
  process.exit(process.exitCode ?? 0);
}
