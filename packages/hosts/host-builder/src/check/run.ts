import type { CheckSettings } from "./inspect.js";
import { type CheckOutcome, runCheck } from "./runner.js";
import type { RunHostInput } from "./script.js";
import type { CheckTarget } from "./targets.js";

export interface RunHostToolResult {
  readonly name: string;
  readonly ok: boolean;
  readonly denied: boolean;
  readonly reason?: string;
}

/** What one scripted mock run reports: status, settled tool calls, pending ids and event count. */
export interface RunHostReport {
  readonly status: string;
  readonly toolResults: readonly RunHostToolResult[];
  readonly suspended?: readonly string[];
  readonly events: number;
  /** `"memory"` when the factory used the supplied in-memory store; `"factory"` when its own store was used. */
  readonly store: "memory" | "factory";
}

/** Runs the host's agent factory on a scripted mock provider in a child process, opens one session and runs the prompt. */
export function runHost(settings: CheckSettings, target: CheckTarget, input: RunHostInput): Promise<CheckOutcome<RunHostReport>> {
  return runCheck<RunHostReport>({
    ...settings,
    kind: "run",
    file: target.file,
    exportName: target.exportName,
    input,
  });
}
