#!/usr/bin/env bun
// Runs each timing-sensitive test file in its own Bun process, one at a time, so an earlier
// file's heap, cache or workers cannot distort a later file's wall-clock ratio.
import { spawnSync } from "node:child_process";

let failed = 0;
for (const file of process.argv.slice(2).filter((arg) => !arg.startsWith("--"))) {
  console.log(`\n▶ timing file ${file}`);
  const result = spawnSync("bun", ["test", "--timeout=0", file], { stdio: "inherit" });
  if (result.status !== 0) failed += 1;
}
process.exitCode = failed === 0 ? 0 : 1;
