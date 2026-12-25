/** Plan 255 Task 12: `session.fork()`, moved out of `session.ts`. */

import { isCompactionEntryData } from "../../compaction.js";
import type { CompactionEntryData, Session, SessionEntry, SessionForkOptions, SessionStore } from "../../contracts.js";
import { AgentDisposedError } from "../../contracts.js";
import { forkedEntryMetadata } from "../../session/fork-lineage.js";
import { getSessionBranchEntries, rebuildSessionContext } from "../../session-stores.js";
import { copyStoredResults, storedResultRefs } from "../../tool-result-offload.js";
import { tryAgentRuntime } from "../create-agent.js";
import { randomId } from "../helpers.js";
import type { RuntimeAgentSession } from "../session.js";

export async function fork(session: RuntimeAgentSession, options: SessionForkOptions = {}): Promise<Session> {
  if (tryAgentRuntime(session.agent)?.disposed) throw new AgentDisposedError();
  const leafId = options.at ?? session.currentLeafId;
  const reader = session.branchReader();
  const branch = reader
    ? await getSessionBranchEntries(reader, { sessionId: session.id, leafId }, session.branchReadOptions())
    : getSessionBranchEntries(await session.store.list(session.id), { leafId });
  const id = randomId("session");
  const remap = new Map<string, string>();
  const copied: SessionEntry[] = [];
  for (const entry of branch) {
    const parentId = entry.parentId ? remap.get(entry.parentId) : undefined;
    // A suspended run belongs to the session it suspended in, so the fork would resume someone else's run.
    if (entry.kind === "suspended_run") {
      if (parentId !== undefined) remap.set(entry.id, parentId);
      continue;
    }
    const nextId = randomId("entry");
    remap.set(entry.id, nextId);
    const { id: _oldId, parentId: _oldParentId, sessionId: _oldSessionId, ...rest } = entry;
    const data = entry.kind === "compaction" ? forkCompactionData(entry.data, remap, copied.length) : rest.data;
    // Plan 218.3 Task 4: each copy names the ids it had before (`sessionEntryForkedFrom`), so a package that cited
    // parent ids resolves them to the fork's copies.
    const metadata = forkedEntryMetadata(entry);
    const next = { ...rest, ...(data !== undefined ? { data } : {}), metadata, id: nextId, parentId, sessionId: id } as SessionEntry;
    copied.push(next);
  }
  // Plan 230 Task 5: one atomic batch when the store has it; otherwise one append at a time, removing the partial copy on failure.
  if (session.store.appendMany) await session.store.appendMany(copied);
  else await appendForkEntries(session.store, id, copied);
  try {
    await copyStoredResults({
      from: session.store,
      to: session.store,
      fromSessionId: session.id,
      toSessionId: id,
      refs: storedResultRefs(copied),
      ownership: session.scope,
    });
  } catch (error) {
    await failPartialFork(session.store, id, error, "copying its entries");
  }
  const forked = new (session.constructor as typeof RuntimeAgentSession)({
    agent: session.agent,
    id,
    store: session.store,
    leafId: copied.at(-1)?.id,
    metadata: session.metadata,
    ownership: session.scope,
    snapshotCacheTtlMs: session.snapshotCacheTtlMs,
  });
  // Resolved opened: package state is hydrated from the copied entries and `session.opened` has fired.
  const runtime = tryAgentRuntime(session.agent);
  // The copy above awaited the store: a dispose that began meanwhile must not get a session it cannot see.
  if (runtime?.disposed) throw new AgentDisposedError();
  const registry = runtime?.openSessions;
  registry?.add(forked);
  try {
    await forked.openResumedSession(rebuildSessionContext(copied, { leafId: copied.at(-1)?.id }));
  } catch (error) {
    registry?.delete(forked);
    throw error;
  }
  return forked;
}

/**
 * A copied compaction's `data`, with its entry ids pointing at the fork's copies (plan 230 Task 5): `throughEntryId`,
 * `keepEntryIds`, the checkpoint's `pinnedEntryIds` and `branchLength` (the fork drops suspended runs), and the
 * compaction package's `firstKeptEntryId`. An id the fork did not copy is left as is; it names no entry of the fork.
 */
function forkCompactionData(data: unknown, remap: ReadonlyMap<string, string>, branchLength: number): unknown {
  if (!isCompactionEntryData(data)) return data;
  const id = (value: string) => remap.get(value) ?? value;
  const record = data as CompactionEntryData & { readonly firstKeptEntryId?: unknown };
  return {
    ...record,
    ...(record.throughEntryId !== undefined ? { throughEntryId: id(record.throughEntryId) } : {}),
    ...(record.keepEntryIds !== undefined ? { keepEntryIds: record.keepEntryIds.map(id) } : {}),
    ...(typeof record.firstKeptEntryId === "string" ? { firstKeptEntryId: id(record.firstKeptEntryId) } : {}),
    ...(record.checkpoint !== undefined
      ? { checkpoint: { ...record.checkpoint, branchLength, pinnedEntryIds: record.checkpoint.pinnedEntryIds.map(id) } }
      : {}),
  };
}

/**
 * Fork's fallback for a store without `appendMany`: one append at a time. On failure it removes what it wrote
 * through `deleteSession` and rethrows; when it cannot, the error names the partial session.
 */
async function appendForkEntries(store: SessionStore, sessionId: string, entries: readonly SessionEntry[]): Promise<void> {
  let written = 0;
  try {
    for (const entry of entries) {
      await store.append(entry);
      written += 1;
    }
  } catch (error) {
    if (written === 0) throw error;
    await failPartialFork(store, sessionId, error, `${written} of ${entries.length} entries`);
  }
}

async function failPartialFork(store: SessionStore, sessionId: string, error: unknown, after: string): Promise<never> {
  const removed = store.deleteSession ? await store.deleteSession(sessionId).catch(() => false) : false;
  if (removed) throw error;
  throw new Error(`session fork failed after ${after}; partial session ${sessionId} was left in the store`, { cause: error });
}
