/** Standard exit codes for Prism CLI hosts. Hosts may define their own codes above 3. */
export const HOST_EXIT_CODES = Object.freeze({
  ok: 0,
  failed: 1,
  usage: 2,
  suspended: 3,
  sigint: 130,
  sigterm: 143,
} as const);

export type HostSignal = "SIGINT" | "SIGTERM";

/** Terminal run statuses mapped by `exitCodeFor`. */
export type HostTerminalStatus = "completed" | "stopped" | "failed" | "suspended" | "aborted";

/** 128 + the signal number: 130 for SIGINT, 143 for SIGTERM. */
export function signalExitCode(signal: HostSignal): number {
  return signal === "SIGINT" ? HOST_EXIT_CODES.sigint : HOST_EXIT_CODES.sigterm;
}

/**
 * Maps a kernel terminal status to a standard host exit code:
 * `suspended` → 3, `failed` / `aborted` / `undefined` → 1, `completed` / `stopped` → 0.
 */
export function exitCodeFor(terminal: HostTerminalStatus | undefined): number {
  if (terminal === "suspended") return HOST_EXIT_CODES.suspended;
  if (terminal === "failed" || terminal === "aborted" || terminal === undefined) return HOST_EXIT_CODES.failed;
  return HOST_EXIT_CODES.ok;
}

/** CLI usage or configuration error mapped to exit code 2 by `runHostCommand`. */
export class UsageError extends Error {
  readonly exitCode = HOST_EXIT_CODES.usage;
  constructor(message = "usage") {
    super(message);
    this.name = "UsageError";
  }
}
