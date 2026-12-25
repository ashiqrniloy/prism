/** Plan 255 Task 12: a session's serialized appends, branch snapshot and live history, moved out of `session.ts`. */

import type { Message, SessionBranchRead, SessionEntry } from "../../contracts.js";
import { AgentDecisionError, isSessionAppendConflict } from "../../contracts.js";
import { redactSessionEntry } from "../../redaction.js";
import { ceilingsOf } from "../../run-limits.js";
import { createExternalState, type ExternalStateHandle, foldExternalState } from "../../session/external-state.js";
import { type PackageStateData } from "../../session/state.js";
import type { SessionContextSnapshot } from "../../session-stores.js";
import {
  createSessionEntry,
  entriesInScope,
  extendSnapshot,
  getSessionBranchEntries,
  OWNERSHIP_SCOPE_KEYS,
  readSessionSnapshot,
  snapshotTail,
} from "../../session-stores.js";
import { ignore } from "../../util/ignore.js";
import { buildHistoryRepair, extendHistoryRepair, type HistoryRepair, repairUnansweredToolCalls } from "../history-repair.js";
import type { RuntimeAgentSession } from "../session.js";
import { carryBranchMessageTokens } from "./compaction-runner.js";
import { liveRun, type RunScope } from "./run-scope.js";

export async function appendSessionLimits(session: RuntimeAgentSession, runId?: string): Promise<void> {
  if (!session.hasSessionLimits()) return;
  const data = session.sessionLimitsTracker.toEntryData();
  await session.serialAppend(() =>
    session.appendNow(
      createSessionEntry({
        sessionId: session.id,
        parentId: session.currentLeafId,
        ...(runId ? { runId } : {}),
        kind: "session_limits",
        data,
      }),
    ),
  );
}

export async function appendPackageState(session: RuntimeAgentSession, data: PackageStateData): Promise<void> {
  await session.serialAppend(() =>
    session.appendNow(
      createSessionEntry({
        sessionId: session.id,
        parentId: session.currentLeafId,
        ...runIdStamp(session),
        kind: "package_state",
        data,
      }),
    ),
  );
}

/** `run.state(key)` for the loop `vendor` (roadmap §2.12.9 K5): an `external_state` log on session branch. */
export function externalState(session: RuntimeAgentSession, vendor: string, key: string): ExternalStateHandle {
  const ceilings = ceilingsOf(session.agent);
  return createExternalState(
    {
      limits: {
        entryBytes: ceilings.stateValueBytes,
        entries: ceilings.externalStateEntries,
        bytes: ceilings.externalStateBytes,
      },
      branch: () => session.entries(),
      write: async (build) => {
        await session.ready();
        await session.serialAppend(async () => {
          // Totals from the cached snapshot and its checkpoint (plan 230 Task 3), not a branch read per write.
          const source = snapshotTail(await session.snapshot());
          const totals = foldExternalState(source.entries, source.externalState).find((item) => item.vendor === vendor && item.key === key);
          const data = build(totals ?? { vendor, key, count: 0, bytes: 0, seq: 0 });
          await session.appendNow(
            createSessionEntry({
              sessionId: session.id,
              parentId: session.currentLeafId,
              ...runIdStamp(session),
              kind: "external_state",
              data,
            }),
          );
        });
      },
      redact: (value) => session.redactBetweenRuns(value),
    },
    vendor,
    key,
  );
}

export async function entries(session: RuntimeAgentSession): Promise<readonly SessionEntry[]> {
  const reader = session.branchReader();
  return reader
    ? getSessionBranchEntries(reader, { sessionId: session.id, leafId: session.currentLeafId }, session.branchReadOptions())
    : getSessionBranchEntries(await session.store.list(session.id), { leafId: session.currentLeafId });
}

/** Paged branch reads follow at most `ceilings.branchReadPages` pages (plan 239 Task 4). */
export function branchReadOptions(session: RuntimeAgentSession): { readonly maxPages: number } {
  return { maxPages: ceilingsOf(session.agent).branchReadPages };
}

export function branchReader(session: RuntimeAgentSession) {
  // ponytail: prefer readBranchPath when present (memory, SQLite, Postgres) so snapshot does
  // not list() the whole session. JSONL and other omitters fall back to list() + in-memory walk.
  const read = session.store.readBranchPath;
  return read ? (query: SessionBranchRead) => read.call(session.store, query) : undefined;
}

/**
 * Appends at the tip, one at a time. A `package_state` write from a hook or background task can overlap
 * the run's own append, and two appends from the same tip would orphan one of them. An entry made for
 * the tip it saw is rebased onto the tip it lands on.
 *
 * `signal` is opt-in: pass it only for an entry the session can lose when the run is aborted. A tool result,
 * an answer to an undispatched call, a suspension, a checkpoint or the session limits must still be written.
 */
export async function appendEntry(session: RuntimeAgentSession, entry: SessionEntry, signal?: AbortSignal): Promise<void> {
  const forTip = entry.parentId === session.currentLeafId;
  await session.serialAppend(() =>
    session.appendNow(forTip && entry.parentId !== session.currentLeafId ? { ...entry, parentId: session.currentLeafId } : entry, {
      signal,
    }),
  );
}

export function serialAppend<T>(session: RuntimeAgentSession, job: () => Promise<T>): Promise<T> {
  const run = session.appendTail.then(() => {
    // Before the job builds its entry, so the entry is made for the tip it lands on.
    settleTipConflict(session);
    return job();
  });
  session.appendTail = run.catch(ignore("the caller awaits run itself; this tail only keeps the append queue alive"));
  return run;
}

/**
 * After a tip conflict, the conflicting run writes nothing more: every later append in it rethrows the
 * conflict. Outside that run, the session adopts the store's current leaf the conflict reported.
 */
export function settleTipConflict(session: RuntimeAgentSession): void {
  const conflict = session.tipConflict;
  if (!conflict) return;
  if (conflict.run !== undefined && conflict.run === liveRun(session)) throw conflict.error;
  session.tipConflict = undefined;
  if (conflict.leafId !== undefined) session.currentLeafId = conflict.leafId;
  session.invalidateSnapshot();
  session.historyRepair = undefined;
}

/**
 * Plan 241 Task 9: the claim a resume makes on a suspension. Always a tip append, even after `checkout()`,
 * so a store with `tipCheck` admits one claim per suspension; a conflict means another resume claimed it.
 * An abort before the claim is written leaves the suspension resumable.
 */
export async function appendClaim(session: RuntimeAgentSession, entry: SessionEntry, signal?: AbortSignal): Promise<void> {
  try {
    await session.serialAppend(() => session.appendNow({ ...entry, parentId: session.currentLeafId }, { forceTip: true, signal }));
  } catch (error) {
    if (isSessionAppendConflict(error)) {
      throw new AgentDecisionError("ERR_PRISM_DECISION_STALE", "suspension already claimed by another resume", { cause: error });
    }
    throw error;
  }
}

export interface AppendNowOptions {
  /** Append as a tip append even after `checkout()`. */
  readonly forceTip?: boolean;
  /** Passed to the store. Leave it out for an entry that must be written after an abort. */
  readonly signal?: AbortSignal;
}

export async function appendNow(session: RuntimeAgentSession, entry: SessionEntry, options: AppendNowOptions = {}): Promise<void> {
  // Entries carry the owning scope so a resume by id can fail closed across scopes.
  const scope = session.runScope?.ownership ?? session.scope;
  const stamp: Record<string, unknown> = {};
  for (const key of ["tenantId", "accountId", "userId"] as const) {
    if (scope?.[key] !== undefined && entry.metadata?.[key] === undefined) stamp[key] = scope[key];
  }
  const owned = Object.keys(stamp).length > 0 ? { ...entry, metadata: { ...entry.metadata, ...stamp } } : entry;
  const redacted = redactSessionEntry(owned, session.runScope?.redactor);
  const previousLeafId = session.currentLeafId;
  const cached = session.snapshotCache;
  // Plan 230 Task 2: an append at session session's own tip is linear; the first one after `checkout(leafId)` is a branch.
  const tip = previousLeafId !== undefined && (options.forceTip === true || !session.branchPending);
  try {
    await session.store.append(redacted, {
      expectedParentId: previousLeafId,
      idempotencyKey: session.runScope?.idempotencyKey,
      ...(tip ? { tip: true } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    session.invalidateSnapshot();
    if (tip && isSessionAppendConflict(error) && error.conflict.idempotencyDuplicate !== true) {
      session.tipConflict = { error, leafId: error.conflict.currentLeafId, run: liveRun(session) };
    }
    throw error;
  }
  session.branchPending = false;
  session.currentLeafId = redacted.id;
  if (redacted.kind === "message" && redacted.message) liveRun(session)?.messages.push(redacted.message);
  // Plan 210 Task 0.3: an append the store accepted on the cached tip extends the cache with one
  // detached copy instead of a branch re-read. It keeps its `expiresAt`, so `snapshot()` still
  // revalidates against the store at least once per TTL. Every other append invalidates.
  const extended =
    cached && session.snapshotCacheTtlMs > 0 && cached.generation === session.snapshotGeneration && cached.leafId === previousLeafId
      ? extendSnapshot(cached.value, structuredClone(redacted))
      : undefined;
  if (cached && extended) carryBranchMessageTokens(cached.value, extended, redacted);
  session.invalidateSnapshot();
  if (cached && extended)
    session.snapshotCache = { leafId: redacted.id, generation: session.snapshotGeneration, expiresAt: cached.expiresAt, value: extended };
}

/** Rebuild the live history from the branch; resolves the ids of calls the provider view repaired. */
export async function rebuildHistory(session: RuntimeAgentSession): Promise<readonly string[]> {
  const snapshot = await session.snapshot();
  const owned = callsOwnedBySuspension(session);
  let repair: HistoryRepair | undefined;
  let callIds: ReadonlySet<string>;
  let compacted: boolean;
  if (owned) {
    // A resume's owned calls change the view, so it is repaired whole and not kept.
    session.historyRepair = undefined;
    const ids = new Set<string>();
    repair = repairUnansweredToolCalls(snapshot.messages, owned, ids);
    callIds = ids;
    compacted = snapshot.entries.some((entry) => entry.kind === "compaction");
  } else {
    // Plan 255 Task 11: a run start walks only the entries appended since the repair the session kept.
    let state = session.historyRepair;
    repair = state && extendHistoryRepair(state, snapshot.entries, snapshot.messages);
    if (!state || !repair) {
      const built = buildHistoryRepair(snapshot.entries, snapshot.messages);
      state = session.historyRepair = built.state;
      repair = built.repair;
    }
    callIds = state.callIds;
    compacted = state.compacted;
  }
  const runCallIds = liveRun(session)?.toolCallIds;
  if (runCallIds) {
    // The walk's ids join the run's set (plan 243 Task 2); ids before a compaction are invisible to the walk,
    // while package state may still hold them, so every provider call is then assigned.
    runCallIds.addBase(callIds);
    if (compacted) runCallIds.assignAllCalls();
  }
  return setHistory(session, repair);
}

/**
 * Replace the live history in place. A mid-run compaction must never reassign `history`: the
 * active loop holds that array (`RunScope.loopHistory`), so a fresh array would silently drop every
 * later turn from the session view (run result text/content, tool narrowing) while the loop kept
 * appending to its own copy.
 */
export function replaceHistory(session: RuntimeAgentSession, messages: readonly Message[]): readonly string[] {
  // The provider view answers calls the branch never answered (a 0.13.0 branch, a process that died);
  // the stored branch and `messages()` are untouched.
  // The walk also feeds the run's tool-call id set, which only grows (plan 243 Task 2).
  session.historyRepair = undefined;
  return setHistory(session, repairUnansweredToolCalls(messages, callsOwnedBySuspension(session), liveRun(session)?.toolCallIds));
}

export function setHistory(session: RuntimeAgentSession, repair: HistoryRepair): readonly string[] {
  session.history.length = 0;
  // A loop, not `push(...view)`: a spread passes the whole branch as call arguments.
  for (const message of repair.messages) session.history.push(message);
  const loopHistory = liveRun(session)?.loopHistory;
  if (loopHistory && loopHistory !== session.history) {
    loopHistory.length = 0;
    loopHistory.push(...session.history);
  }
  return repair.repaired;
}

/**
 * Calls a suspension still owns: a resume (or a gated round in flight) settles them with their real
 * result, so the repair must not answer them. A fresh run has no `durable` state: starting it
 * abandons the suspension, so every unanswered call is repaired.
 */
export function callsOwnedBySuspension(session: RuntimeAgentSession): ReadonlySet<string> | undefined {
  const state = session.durable?.state;
  const run = liveRun(session);
  const gated = run?.gatedRound;
  const nested = run?.nestedRound;
  if (!state && !gated?.size && !nested?.size) return undefined;
  const owned = new Set<string>([...(gated?.keys() ?? []), ...(nested?.keys() ?? [])]);
  for (const entry of state?.pendingCalls ?? []) owned.add(entry.call.id);
  if (state?.pending) owned.add(state.pending.call.id);
  for (const nested of state?.nestedRuns ?? []) owned.add(nested.toolCallId);
  return owned;
}

export async function snapshot(session: RuntimeAgentSession): Promise<SessionContextSnapshot> {
  // Outside the run that hit a tip conflict, read from the leaf the other writer left (plan 230 Task 2).
  if (session.tipConflict && (session.tipConflict.run === undefined || session.tipConflict.run !== liveRun(session)))
    settleTipConflict(session);
  const now = performance.now();
  const cached = session.snapshotCache;
  if (cached && cached.leafId === session.currentLeafId && cached.generation === session.snapshotGeneration) {
    if (cached.expiresAt > now) return cached.value;
    // An append or checkout during the `get` replaces the cache; that snapshot then rebuilds below.
    if ((await revalidateSnapshot(session, cached.value)) && session.snapshotCache === cached) {
      session.snapshotCache = { ...cached, expiresAt: now + session.snapshotCacheTtlMs };
      return cached.value;
    }
  }
  // Plan 230 Task 3: from the newest compaction on; its checkpoint stands for the branch before it.
  // The leaf and generation are read before the await: a concurrent append (a memory worker's record) may move
  // the tip while the branch is read, and the snapshot is then of the leaf asked for, cached under that leaf.
  const leafId = session.currentLeafId;
  const generation = session.snapshotGeneration;
  const value = await readSessionSnapshot(session.store, { sessionId: session.id, leafId }, session.branchReadOptions());
  if (leafId !== undefined && value.leafId !== leafId) throw new Error(`Unknown session leaf: ${leafId}`);
  session.snapshotCache = { leafId, generation, expiresAt: now + session.snapshotCacheTtlMs, value };
  return value;
}

/**
 * Plan 210 Task 0.3: an expired cache is renewed by one `store.get` of its tip instead of a branch
 * re-read. Entries are append-only and a session is deleted whole, so the branch under a tip that is
 * still stored, in session session, with the same parent and ownership stamps, cannot have changed.
 * TTL `0`, a store without `get`, or any mismatch answers `false`, and the caller rebuilds.
 */
export async function revalidateSnapshot(session: RuntimeAgentSession, cached: SessionContextSnapshot): Promise<boolean> {
  const tip = cached.entries.at(-1);
  if (session.snapshotCacheTtlMs === 0 || !session.store.get || !tip || tip.id !== session.currentLeafId) return false;
  const stored = await session.store.get(tip.id);
  return (
    stored !== undefined &&
    stored.id === tip.id &&
    stored.sessionId === session.id &&
    stored.parentId === tip.parentId &&
    OWNERSHIP_SCOPE_KEYS.every((key) => stored.metadata?.[key] === tip.metadata?.[key]) &&
    entriesInScope([stored], session.scope)
  );
}

/** The live run's id as an entry field, or nothing between runs. */
function runIdStamp(session: { readonly runScope?: RunScope }): { runId?: string } {
  const run = liveRun(session);
  return run ? { runId: run.id } : {};
}
