import { type Message, type ToolResult, UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";

import { isSearchOnly, type LedgerEntry, type ResearchState } from "./ledger.js";

const MARKER = /\[\[cite:([A-Za-z0-9_-]+)\]\]/g;
export const NO_CITATIONS = "<no-citations>";

export function lastAssistantText(history: readonly Message[]): string {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    if (message?.role !== "assistant") continue;
    return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  }
  return "";
}

export function citationIds(text: string): readonly string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(MARKER)) {
    const id = match[1];
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** `requireFetched` leaves search-only entries out of the citable set. */
export function citableIds(entries: readonly LedgerEntry[], requireFetched: boolean): ReadonlySet<string> {
  return new Set(entries.flatMap((entry) => (requireFetched && isSearchOnly(entry) ? [] : [entry.id])));
}

export function unresolvedIds(
  ids: readonly string[],
  entries: readonly LedgerEntry[],
  options: { readonly requireCitations: boolean; readonly requireFetched: boolean },
): readonly string[] {
  const known = citableIds(entries, options.requireFetched);
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length === 0 && ids.length === 0 && options.requireCitations) return [NO_CITATIONS];
  return missing;
}

/**
 * Repairs are counted per run: a new `runId` starts the count at 0. A run's continuations keep its
 * run id, so `maxRepairs` bounds one run, and the next run in the session gets its own budget.
 */
export function citationDecision(
  previous: ResearchState,
  unresolved: readonly string[],
  options: { readonly runId: string; readonly maxRepairs: number; readonly requireFetched: boolean },
): { readonly state: ResearchState; readonly continueReason?: string } {
  const state = previous.repairsRunId === options.runId ? previous : { ...previous, repairs: 0, repairsRunId: options.runId };
  if (unresolved.length === 0) {
    return { state: { ...state, verdict: "passed", unresolved: [] } };
  }
  if (state.repairs < options.maxRepairs) {
    const fetchRule = options.requireFetched ? " A search result must be fetched before it is cited." : "";
    return {
      state: { ...state, repairs: state.repairs + 1, verdict: "pending", unresolved },
      continueReason: `Unresolved citations: ${unresolved.join(", ")}. Cite only ledger ids from ledger: S<n> lines, using cite.${fetchRule}`,
    };
  }
  return { state: { ...state, verdict: "failed", unresolved } };
}

export function withLedgerLine(result: ToolResult, line: string): ToolResult {
  const note = { type: "text" as const, text: line };
  // Untrusted results reach the model as their text content (the kernel envelope), so the line rides
  // the text. A trusted object value keeps the copy in `value`, and the kernel then sends the text block once.
  const untrusted = result.metadata?.trust === UNTRUSTED_EXTERNAL_TRUST;
  const value =
    !untrusted && typeof result.value === "object" && result.value !== null && !Array.isArray(result.value)
      ? { ...result.value, ledger: line }
      : result.value;
  return {
    toolCallId: result.toolCallId,
    name: result.name,
    content: [...(result.content ?? []), note],
    ...(value === undefined ? {} : { value }),
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
  };
}

export function citeMarker(id: string): string {
  return `[[cite:${id}]]`;
}
