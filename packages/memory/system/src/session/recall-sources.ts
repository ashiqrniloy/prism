/**
 * Plan 260.2 Task 6: the originals behind records from linked sessions and recorded events, for `memory.recall` and
 * `memory:session:recall`. Which ids are read, and from which session, comes from the ledger's records only, never from
 * the caller: a linked entry is read through the host's reader only when a record with that session's source cites it.
 * Recorded events are the ledger's own stored (redacted) text, so they need no read.
 */
import type { SessionEntry } from "@arnilo/prism";

import type { ObservationalMemoryLedger } from "./ledger.js";
import type { RecallSourceOriginals } from "./recall.js";
import type { MemorySessionReader } from "./sources.js";

/** A linked session a record cites, and the entry ids to read from it. */
interface LinkedWant {
  readonly label: string;
  readonly ids: Set<string>;
}

/** The session's recorded events as in-memory entries (never appended): the page header names them `event`. */
function eventEntries(ledger: ObservationalMemoryLedger, sessionId: string): Map<string, SessionEntry> {
  const byId = new Map<string, SessionEntry>();
  for (const event of ledger.events ?? [])
    byId.set(event.id, {
      id: event.id,
      sessionId,
      timestamp: event.at,
      kind: "event",
      summary: `${event.label} (${event.kind}): ${event.text}`,
    });
  return byId;
}

/** Linked entry id → its source, from every record with a session source; the newest citing record's label wins. */
function linkedCitations(ledger: ObservationalMemoryLedger): Map<string, { readonly sessionId: string; readonly label: string }> {
  const bySource = new Map<string, { readonly sessionId: string; readonly label: string }>();
  for (const item of ledger.observations) {
    const source = item.source;
    if (source?.kind !== "session") continue;
    for (const id of item.sourceEntryIds) bySource.set(id, { sessionId: source.sessionId, label: source.label });
  }
  return bySource;
}

/**
 * The originals for `wanted` (linked entry ids by session, each from a record's source), plus the recorded events.
 * One `reader.get` per session; a missing reader or a failed read leaves that session's ids `unavailable`. Entries the
 * reader returns that were not asked for are dropped.
 */
async function readOriginals(
  ledger: ObservationalMemoryLedger,
  sessionId: string,
  wanted: ReadonlyMap<string, LinkedWant>,
  reader: MemorySessionReader | undefined,
): Promise<RecallSourceOriginals> {
  const entries = eventEntries(ledger, sessionId);
  const unavailable = new Map<string, string>();
  for (const [linkedId, want] of wanted) {
    let read: readonly SessionEntry[] | undefined;
    if (reader !== undefined) {
      try {
        read = await reader.get(linkedId, [...want.ids]);
      } catch {
        read = undefined;
      }
    }
    const found = new Map((read ?? []).filter((entry) => want.ids.has(entry.id)).map((entry) => [entry.id, entry]));
    for (const id of want.ids) {
      const entry = found.get(id);
      if (entry) entries.set(id, entry);
      else if (read === undefined) unavailable.set(id, want.label);
    }
  }
  return { entries, unavailable };
}

/**
 * The originals an `ids` answer needs. A summary reads no linked session; `full` reads each linked session the
 * requested records cite once, for the ids not on the owner's branch.
 */
export async function idsOriginals(
  ledger: ObservationalMemoryLedger,
  sessionId: string,
  ids: readonly string[],
  full: boolean,
  reader: () => MemorySessionReader | undefined,
): Promise<RecallSourceOriginals | undefined> {
  const requested = new Set(ids);
  const records = ledger.observations.filter((item) => item.source !== undefined && requested.has(item.id));
  if (records.length === 0) return undefined;
  const wanted = new Map<string, LinkedWant>();
  if (full) {
    for (const item of records) {
      const source = item.source;
      if (source?.kind !== "session") continue;
      const want = wanted.get(source.sessionId) ?? { label: source.label, ids: new Set<string>() };
      for (const id of item.sourceEntryIds) want.ids.add(id);
      wanted.set(source.sessionId, want);
    }
  }
  return readOriginals(ledger, sessionId, wanted, wanted.size ? reader() : undefined);
}

/** The originals an `entry` page needs: the event, or the one linked entry a record cites, or none. */
export async function entryOriginals(
  ledger: ObservationalMemoryLedger,
  sessionId: string,
  entry: string,
  reader: () => MemorySessionReader | undefined,
): Promise<RecallSourceOriginals | undefined> {
  if (ledger.events?.some((event) => event.id === entry)) return readOriginals(ledger, sessionId, new Map(), undefined);
  const source = linkedCitations(ledger).get(entry);
  if (source === undefined) return undefined;
  return readOriginals(ledger, sessionId, new Map([[source.sessionId, { label: source.label, ids: new Set([entry]) }]]), reader());
}
