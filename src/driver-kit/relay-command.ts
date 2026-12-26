import { existsSync } from "node:fs";
import { devNull } from "node:os";
import { fileURLToPath } from "node:url";
import { DriverError } from "./errors.js";

/** The vendor starts the relay in the repository it works on, whose `bunfig.toml` and `.env` Bun would read first. */
const BUN_ISOLATION = ["--no-env-file", `--config=${devNull}`] as const;

/**
 * The command that runs the kernel's own `prism` CLI: `[process.execPath, …flags, <cli path>]`, where the flags make
 * Bun skip the current directory's `bunfig.toml` and `.env` (Node reads neither and gets none). A driver appends
 * `relay hook --run <dir>` or `relay mcp --run <dir>`. The path comes from this module's URL, never from `PATH` or `cwd`.
 * In the source layout there is no `cli.js`, so it falls back to `cli.ts`, which only Bun can run.
 */
export function relayCommand(): readonly string[] {
  const built = fileURLToPath(new URL("../cli.js", import.meta.url));
  const isBun = /(^|[\\/])bun(\.exe)?$/i.test(process.execPath);
  if (existsSync(built)) return isBun ? [process.execPath, ...BUN_ISOLATION, built] : [process.execPath, built];
  const source = fileURLToPath(new URL("../cli.ts", import.meta.url));
  if (!existsSync(source)) throw new DriverError("driver_unavailable", "the kernel's cli entry was not found next to the driver kit");
  if (!isBun) {
    throw new DriverError(
      "driver_unavailable",
      "the kernel runs from source here, and only Bun can run its cli.ts; build the kernel or run under Bun",
    );
  }
  return [process.execPath, ...BUN_ISOLATION, source];
}
