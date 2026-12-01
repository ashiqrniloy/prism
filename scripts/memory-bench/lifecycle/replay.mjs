#!/usr/bin/env bun
/**
 * The lifecycle replay drove recorded ledgers through the session-consolidation pass (`fabric.consolidate`), which
 * plan 219 Task 3 retired with no alias: Rehearsal is the one door into long-term memory, and plan 219 Task 6 builds
 * the multi-session lifecycle fixture that replaces this replay. `replayLedgers` and the CLI fail closed with a named
 * error. `replayUsage`, the wire-usage reader the lifecycle suite and the labeller share, stays.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

export const LIFECYCLE_REPLAY_RETIRED =
  "LifecycleReplayRetired: the lifecycle replay drove session consolidation, retired by plan 219 Task 3; Rehearsal replaces it and plan 219 Task 6 builds the multi-session lifecycle fixture";

export async function replayUsage(proxies, ceiling) {
  let inputTokens = 0;
  for (const { proxy, usageLog } of proxies) {
    await proxy.drain();
    if (!existsSync(usageLog)) continue;
    const rows = (await readFile(usageLog, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    if (
      rows.some(
        (row) =>
          !Number.isSafeInteger(row.inputTokens) ||
          row.inputTokens < 0 ||
          (row.status >= 200 &&
            row.status < 300 &&
            (!row.rawUsage || !("input_tokens" in row.rawUsage || "prompt_tokens" in row.rawUsage))),
      )
    )
      throw new Error("MemoryBenchUsageMissing");
    inputTokens += rows.reduce((n, row) => n + row.inputTokens, 0);
  }
  if (inputTokens >= ceiling) throw new Error("LifecycleTokenCeiling");
  return inputTokens;
}

export async function replayLedgers() {
  throw new Error(LIFECYCLE_REPLAY_RETIRED);
}

if (import.meta.main) {
  console.error(LIFECYCLE_REPLAY_RETIRED);
  process.exitCode = 1;
}
