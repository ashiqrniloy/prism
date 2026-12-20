export type TerminalStatus = "completed" | "stopped" | "failed" | "suspended";

export type CitationVerdict = "passed" | "failed" | "pending";

/** 128 + the signal number: 130 for SIGINT, 143 for SIGTERM. The run was aborted, not finished. */
export function signalExitCode(signal: "SIGINT" | "SIGTERM"): number {
  return signal === "SIGINT" ? 130 : 143;
}

/**
 * Precedence 2 > 3 > 1 > 4 > 0. Codes 130/143 (a signal) override the table. Code 2 is a usage or config failure before this table.
 * A dropped continuation leaves the citation verdict `pending`, which is not code 4.
 */
export function exitCode(terminal: TerminalStatus | undefined, verify?: CitationVerdict): number {
  if (terminal === "suspended") return 3;
  if (terminal === "failed" || terminal === undefined) return 1;
  if (verify === "failed") return 4;
  return 0;
}

export function verdictOf(value: unknown): CitationVerdict | undefined {
  if (typeof value !== "object" || value === null || !("verdict" in value)) return undefined;
  const verdict = value.verdict;
  if (verdict === "passed" || verdict === "failed" || verdict === "pending") return verdict;
  return undefined;
}
