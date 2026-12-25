import { exitCodeFor, HOST_EXIT_CODES, type HostTerminalStatus } from "@arnilo/prism-hosts/cli";

export type TerminalStatus = HostTerminalStatus;

export type CitationVerdict = "passed" | "failed" | "pending";

/**
 * Precedence 2 > 3 > 1 > 4 > 0. Codes 130/143 (a signal) override the table. Code 2 is a usage or config failure before this table.
 * A dropped continuation leaves the citation verdict `pending`, which is not code 4.
 */
export function exitCode(terminal: TerminalStatus | undefined, verify?: CitationVerdict): number {
  const base = exitCodeFor(terminal);
  if (base !== HOST_EXIT_CODES.ok) return base;
  if (verify === "failed") return 4;
  return HOST_EXIT_CODES.ok;
}

export function verdictOf(value: unknown): CitationVerdict | undefined {
  if (typeof value !== "object" || value === null || !("verdict" in value)) return undefined;
  const verdict = value.verdict;
  if (verdict === "passed" || verdict === "failed" || verdict === "pending") return verdict;
  return undefined;
}
