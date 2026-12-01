import { type Message, type SessionEntry, sessionEntryForkedFrom } from "@arnilo/prism";
import { estimateEntryTokens } from "./tokens.js";

const OBSERVATION_ELIGIBLE_ROLES = new Set<Message["role"]>(["user", "assistant", "tool"]);

export function isEligibleObservationSourceEntry(entry: SessionEntry): boolean {
  if (entry.kind !== "message" || !entry.message) return false;
  return OBSERVATION_ELIGIBLE_ROLES.has(entry.message.role);
}

/**
 * The branch's entries by id, including the ids a fork's copies had in the sessions they were copied from
 * (`sessionEntryForkedFrom`, plan 218.3 Task 4): ledger records written before a fork cite the parent's ids, and resolve
 * to the fork's copies. An entry the fork did not copy (after its fork point) resolves to nothing.
 */
export function entriesById(entries: readonly SessionEntry[]): ReadonlyMap<string, SessionEntry> {
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) {
    byId.set(entry.id, entry);
    for (const id of sessionEntryForkedFrom(entry)) if (!byId.has(id)) byId.set(id, entry);
  }
  return byId;
}

/** The index of the entry `id` names on the branch, through a fork's copies too (`entriesById`); `-1` when absent. */
export function entryIndexOf(entries: readonly SessionEntry[], id: string): number {
  return entries.findIndex((entry) => entry.id === id || sessionEntryForkedFrom(entry).includes(id));
}

export function unscannedEntries(entries: readonly SessionEntry[], latestObservationCoverageId?: string): readonly SessionEntry[] {
  const start = latestObservationCoverageId ? entryIndexOf(entries, latestObservationCoverageId) + 1 : 0;
  return entries.slice(Math.max(0, start));
}

export function eligibleObservationSources(unscanned: readonly SessionEntry[]): readonly SessionEntry[] {
  return unscanned.filter(isEligibleObservationSourceEntry);
}

export function eligibleObservationTokenCount(sources: readonly SessionEntry[]): number {
  return sources.reduce((sum, entry) => sum + estimateEntryTokens(entry), 0);
}
