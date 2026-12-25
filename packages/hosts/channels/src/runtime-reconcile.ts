import type { OwnershipScope } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { type ChannelReplyKeyInput, isSettledReply } from "./delivery.js";
import { type AgentIdentity, ownershipFromIdentity } from "./identity.js";
import { withoutFiles } from "./outbound-files.js";
import type { RuntimeCore } from "./runtime-core.js";
import { MAX_ERROR_BYTES, type RuntimeContext } from "./runtime-types.js";
import {
  CHANNEL_JOURNAL_NAMESPACES,
  type ChannelBindingRecord,
  type ChannelJournalNamespace,
  type ChannelOperationKeyInput,
  type StoredChannelRecord,
  UNRESOLVED_OPERATION_STATES,
} from "./state.js";
import type {
  ChannelDiagnostics,
  ChannelDrainResult,
  ChannelOperationRecord,
  ChannelOperationState,
  ChannelPruneResult,
  ChannelReconcileInput,
  ChannelReconcileResult,
  ChannelReply,
  ChannelReplyRecord,
  ChannelSendResult,
  ChannelSweepInput,
  ChannelSweepResult,
  ChannelUnresolvedOperation,
  ChannelUnresolvedPage,
} from "./types.js";

/** Records read per store page by `sweep` when the host gives no `limit`. */
const DEFAULT_SWEEP_PAGE = 500;

function encodePruneCursor(next: Readonly<Record<string, string>>): string {
  return Buffer.from(JSON.stringify(next), "utf8").toString("base64url");
}

/** A cursor this runtime did not issue is refused, not read as "start over" (that would loop a caller). */
function decodePruneCursor(cursor: string): Readonly<Record<string, string>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new RangeError("Invalid prune cursor");
  }
  const known = new Set<string>(Object.values(CHANNEL_JOURNAL_NAMESPACES));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new RangeError("Invalid prune cursor");
  for (const [key, value] of Object.entries(parsed)) {
    if (!known.has(key) || typeof value !== "string") throw new RangeError("Invalid prune cursor");
  }
  return parsed as Readonly<Record<string, string>>;
}

export function createRuntimeReconcile(ctx: RuntimeContext, core: RuntimeCore) {
  const { counters, inflight, journal, limits, options, replies, routes } = ctx;
  const { boundText, identityActive, nowIso, pendingCount, releaseLease, settleOperation, track } = core;

  /**
   * A journal call whose throw is a storage failure, kept apart from its `null` (a CAS miss or an
   * absent record): a store outage is `"unavailable"`, never a conflict or "nothing" (plan 267 Task 6).
   */
  async function orUnavailable<T>(call: () => Promise<T>): Promise<T | "unavailable"> {
    try {
      return await call();
    } catch {
      counters.storageFailures += 1;
      return "unavailable";
    }
  }
  async function drain(options_: { readonly deadlineMs?: number } = {}): Promise<ChannelDrainResult> {
    const deadline = options_.deadlineMs === undefined ? undefined : Date.now() + Math.max(0, options_.deadlineMs);
    while (inflight.size > 0) {
      const waits = [...inflight];
      if (deadline === undefined) {
        await Promise.all(waits);
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await Promise.race([Promise.all(waits), delay(remaining)]);
    }
    return {
      settled: inflight.size === 0,
      pending: inflight.size,
      completed: counters.completed,
      failed: counters.failed,
      cancelled: counters.cancelled,
    };
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms).unref();
    });
  }

  let stopping: Promise<void> | undefined;
  function stop(reason: Error = new Error("Channel runtime stopped")): Promise<void> {
    stopping ??= (async () => {
      ctx.stopped = true;
      for (const route of routes.values()) {
        for (const queued of route.queue) {
          if (!queued.cancelled) {
            queued.cancelled = true;
            counters.cancelled += 1;
            track(settleOperation(queued, "cancelled", { errorCode: "cancelled_at_shutdown" }));
          }
        }
        route.queue.length = 0;
        const active = route.active;
        if (active?.controller !== undefined) active.controller.abort(reason);
        else if (active !== undefined && !active.cancelled) {
          // Waiting for a concurrency slot: no controller exists yet, so mark it so it exits.
          active.cancelled = true;
          counters.cancelled += 1;
        }
      }
      await drain({ deadlineMs: limits.stopDeadlineMs });
      for (const route of routes.values()) {
        if (route.ownershipHint !== undefined) await releaseLease(route, route.ownershipHint);
      }
    })();
    return stopping;
  }

  async function reconcile(input: ChannelReconcileInput): Promise<ChannelReconcileResult> {
    if (journal === undefined || replies === undefined) return { status: "unavailable" };
    if (!identityActive(input.identity)) return { status: "denied" };
    if (
      typeof input.operationId !== "string" ||
      input.operationId.length === 0 ||
      typeof input.connectionId !== "string" ||
      !Number.isSafeInteger(input.expectedVersion)
    ) {
      return { status: "not_found" };
    }
    const ownership = ownershipFromIdentity(input.identity);
    const keyInput: ChannelOperationKeyInput = {
      ownership,
      connectionId: input.connectionId,
      operationId: input.operationId,
    };
    let stored: StoredChannelRecord<ChannelOperationRecord> | null;
    try {
      stored = await journal.loadOperation(keyInput);
    } catch {
      counters.storageFailures += 1;
      return { status: "unavailable" };
    }
    if (stored === null) return { status: "not_found" };
    if (stored.version !== input.expectedVersion) return { status: "conflict", state: stored.record.state };

    // Unproven model/tool work: never replayed. Resolution is an explicit, recorded dead-letter.
    if (stored.record.state === "executing") {
      if (input.acknowledgeDuplicateRisk !== true) return { status: "conflict", state: stored.record.state, detail: "duplicate_risk" };
      const saved = await orUnavailable(() =>
        journal.saveOperation(
          keyInput,
          { ...stored.record, state: "execution_unknown", updatedAt: nowIso() },
          stored.version,
          stored.fencingToken,
        ),
      );
      if (saved === "unavailable") return { status: "unavailable" };
      if (saved === null) return { status: "conflict", state: stored.record.state };
      return { status: "resolved", outcome: "execution_unknown", state: "execution_unknown" };
    }
    if (stored.record.state === "accepted") {
      const saved = await orUnavailable(() =>
        journal.saveOperation(keyInput, { ...stored.record, state: "abandoned", updatedAt: nowIso() }, stored.version, stored.fencingToken),
      );
      if (saved === "unavailable") return { status: "unavailable" };
      if (saved === null) return { status: "conflict", state: stored.record.state };
      return { status: "resolved", outcome: "abandoned", state: "abandoned" };
    }

    // Settled work may still have an undelivered or ambiguous reply: resending needs the ack.
    const replyKey: ChannelReplyKeyInput = {
      ownership,
      connectionId: input.connectionId,
      operationId: input.operationId,
    };
    const staged = await orUnavailable(() => replies.load(replyKey));
    if (staged === "unavailable") return { status: "unavailable" };
    if (staged === null) return { status: "resolved", outcome: "none", state: stored.record.state };
    const resendable =
      staged.record.state === "pending" || staged.record.state === "delivery_unknown" || staged.record.state === "delivery_failed";
    if (!resendable) return { status: "resolved", outcome: "none", state: stored.record.state };
    // A known failure is safe to retry; `pending`/`delivery_unknown` may already have landed.
    if (staged.record.state !== "delivery_failed" && input.acknowledgeDuplicateRisk !== true) {
      return { status: "conflict", state: stored.record.state, detail: "duplicate_risk" };
    }
    const reply: ChannelReply = {
      connectionId: staged.record.connectionId,
      externalConversationId: staged.record.externalConversationId,
      text: withoutFiles(staged.record),
      kind: staged.record.kind,
      ...(staged.record.controls === undefined ? {} : { controls: staged.record.controls }),
      ...(staged.record.card === true ? { card: true } : {}),
      ...(staged.record.threadId === undefined ? {} : { threadId: staged.record.threadId }),
    };
    let result: ChannelSendResult | undefined;
    let ambiguous = false;
    try {
      result = await options.deliver(reply);
    } catch {
      ambiguous = true;
    }
    const state = ambiguous ? "delivery_unknown" : result?.delivered ? "delivered" : "delivery_failed";
    counters.renderFallbacks += result?.renderFallbacks ?? 0;
    if (result?.delivered) counters.deliveries += 1;
    else if (!ambiguous) counters.deliveryFailures += 1;
    const updated: ChannelReplyRecord = {
      ...staged.record,
      state,
      attempts: staged.record.attempts + 1,
      updatedAt: nowIso(),
      ...(result?.messageId === undefined ? {} : { messageId: result.messageId }),
      ...(result?.reason === undefined ? {} : { reason: boundText(result.reason, MAX_ERROR_BYTES) }),
    };
    const saved = await orUnavailable(() => replies.mark(replyKey, updated, staged.version));
    if (saved === "unavailable") return { status: "unavailable" };
    if (saved === null) {
      counters.storageFailures += 1;
      return { status: "conflict", state: stored.record.state };
    }
    return {
      status: "resolved",
      outcome: result?.delivered ? "reply_delivered" : ambiguous ? "reply_unknown" : "reply_failed",
      state: stored.record.state,
    };
  }

  async function listUnresolved(input: {
    readonly identity: AgentIdentity;
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<ChannelUnresolvedPage> {
    if (journal === undefined) return { items: [] };
    if (!identityActive(input.identity)) return { items: [] };
    const limit = Math.min(Math.max(1, input.limit ?? limits.maxJournalPage), limits.maxJournalPage);
    const ownership = ownershipFromIdentity(input.identity);
    // A journal that cannot be read rejects: an empty page would say nothing needs attention
    // (plan 267 Task 6).
    let page: Awaited<ReturnType<typeof journal.list<ChannelOperationRecord>>>;
    try {
      page = await journal.list<ChannelOperationRecord>({
        ownership,
        namespace: CHANNEL_JOURNAL_NAMESPACES.operation,
        limit,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      });
    } catch (error) {
      counters.storageFailures += 1;
      throw error;
    }
    const unresolved: ChannelUnresolvedOperation[] = [];
    for (const item of page.items) {
      if (UNRESOLVED_OPERATION_STATES.includes(item.record.state)) {
        unresolved.push({
          operationId: item.record.operationId,
          connectionId: item.record.connectionId,
          state: item.record.state,
          version: item.version,
          updatedAt: item.updatedAt,
        });
        continue;
      }
      const reply =
        replies === undefined
          ? null
          : await orUnavailable(() =>
              replies.load({ ownership, connectionId: item.record.connectionId, operationId: item.record.operationId }),
            );
      // An unreadable reply is listed (without a reply state): it may be undelivered work.
      const replyState = reply === "unavailable" ? undefined : reply?.record.state;
      const needsReplyWork =
        reply === "unavailable" || replyState === "pending" || replyState === "delivery_unknown" || replyState === "delivery_failed";
      if (!needsReplyWork) continue;
      unresolved.push({
        operationId: item.record.operationId,
        connectionId: item.record.connectionId,
        state: item.record.state,
        ...(replyState === undefined ? {} : { replyState }),
        version: item.version,
        updatedAt: item.updatedAt,
      });
    }
    return page.nextCursor === undefined ? { items: unresolved } : { items: unresolved, nextCursor: page.nextCursor };
  }

  /**
   * The one retention rule: which past-retention records a prune or sweep keeps, per namespace. A settled
   * operation whose reply is not settled is kept with it, so `listUnresolved`/`reconcile` can still reach it.
   */
  const RETENTION: readonly {
    readonly namespace: ChannelJournalNamespace;
    readonly keep: (record: unknown, ownership: OwnershipScope) => boolean | Promise<boolean>;
  }[] = [
    {
      namespace: CHANNEL_JOURNAL_NAMESPACES.operation,
      keep: async (record, ownership) => {
        const op = record as Partial<ChannelOperationRecord>;
        if (typeof op.state !== "string" || UNRESOLVED_OPERATION_STATES.includes(op.state as ChannelOperationState)) return true;
        if (replies === undefined || typeof op.connectionId !== "string" || typeof op.operationId !== "string") return false;
        const reply = await replies
          .load({ ownership, connectionId: op.connectionId, operationId: op.operationId })
          .catch(ignore("an unreadable reply is kept: deleting it blind could drop undelivered work"));
        return reply === undefined || (reply !== null && !isSettledReply(reply.record));
      },
    },
    { namespace: CHANNEL_JOURNAL_NAMESPACES.reply, keep: (record) => !isSettledReply(record as ChannelReplyRecord) },
    {
      namespace: CHANNEL_JOURNAL_NAMESPACES.binding,
      keep: (record) => (record as Partial<ChannelBindingRecord>).suspended === true,
    },
    { namespace: CHANNEL_JOURNAL_NAMESPACES.cursor, keep: () => false },
    { namespace: CHANNEL_JOURNAL_NAMESPACES.control, keep: () => false },
  ];

  type Tally = { scanned: number; deleted: number; retained: number };

  /**
   * Read one page and delete what retention allows. `ownership` absent = every scope (each record is
   * deleted in its own scope). Returns the cursor for the next page: the same cursor again when this
   * page deleted rows (offset cursors shift down by the deleted count; keyset cursors are unaffected),
   * `null` when the namespace was read to the end, `undefined` when the page could not be read.
   */
  async function prunePage(input: {
    readonly namespace: ChannelJournalNamespace;
    readonly keep: (record: unknown, ownership: OwnershipScope) => boolean | Promise<boolean>;
    readonly ownership?: OwnershipScope;
    readonly cursor?: string;
    readonly limit: number;
    readonly cutoff: number;
    readonly signal?: AbortSignal;
    readonly tally: Tally;
  }): Promise<string | null | undefined> {
    const store = journal;
    if (store === undefined) return null;
    const page = await store
      .list<unknown>({
        namespace: input.namespace,
        limit: input.limit,
        ...(input.ownership === undefined ? {} : { ownership: input.ownership }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      .catch(ignore("an unreadable page is counted below and returned as undefined: the prune reports it incomplete"));
    if (page === undefined) {
      counters.storageFailures += 1;
      return undefined;
    }
    let deleted = 0;
    for (const item of page.items) {
      input.tally.scanned += 1;
      // The record's own stamp is authoritative (it records when the state transition happened);
      // the store's `updatedAt` is the fallback for records that carry none.
      const own = (item.record as { updatedAt?: unknown }).updatedAt;
      const stamp = typeof own === "string" && Number.isFinite(Date.parse(own)) ? own : item.updatedAt;
      if (Date.parse(stamp) > input.cutoff || (await input.keep(item.record, item.ownership))) {
        input.tally.retained += 1;
        continue;
      }
      const removed = await store
        .remove({ ownership: item.ownership, namespace: input.namespace, key: item.key })
        .catch((error: unknown) => ((error as { code?: unknown } | undefined)?.code === "ERR_PRISM_LIFECYCLE_HELD" ? "held" : false));
      if (removed === true) {
        deleted += 1;
        input.tally.deleted += 1;
      } else if (removed === "held") {
        // A legal hold keeps the record: the store did its job, so this is not a storage failure.
        input.tally.retained += 1;
      } else {
        counters.storageFailures += 1;
        input.tally.retained += 1;
      }
    }
    if (page.nextCursor === undefined) return null;
    return deleted > 0 ? (input.cursor ?? "") : page.nextCursor;
  }

  /** Retention prune in one scope: one page per namespace per call; `nextCursor` carries the rest. */
  async function prune(input: {
    readonly identity: AgentIdentity;
    readonly now?: string;
    readonly cursor?: string;
  }): Promise<ChannelPruneResult> {
    const tally: Tally = { scanned: 0, deleted: 0, retained: 0 };
    if (journal === undefined) return tally;
    if (!identityActive(input.identity)) return tally;
    const ownership = ownershipFromIdentity(input.identity);
    const cutoff = Date.parse(input.now ?? nowIso()) - limits.retentionDays * 24 * 60 * 60_000;
    // Cursor: the per-namespace store cursors still to read ("" = from the start).
    const pending = input.cursor === undefined ? undefined : decodePruneCursor(input.cursor);
    const next: Record<string, string> = {};
    for (const { namespace, keep } of RETENTION) {
      const from = pending === undefined ? "" : pending[namespace];
      if (from === undefined) continue;
      const after = await prunePage({
        namespace,
        keep,
        ownership,
        ...(from === "" ? {} : { cursor: from }),
        limit: limits.maxJournalPage,
        cutoff,
        tally,
      });
      if (after === undefined) next[namespace] = from;
      else if (after !== null) next[namespace] = after;
    }
    return Object.keys(next).length === 0 ? tally : { ...tally, nextCursor: encodePruneCursor(next) };
  }

  /** Host retention sweep across every ownership scope, page by page, until each namespace is read to the end. */
  async function sweep(input: ChannelSweepInput = {}): Promise<ChannelSweepResult> {
    const tally: Tally = { scanned: 0, deleted: 0, retained: 0 };
    let pages = 0;
    let complete = true;
    if (journal === undefined) return { ...tally, pages, complete };
    const cutoff = input.before === undefined ? Date.parse(nowIso()) - limits.retentionDays * 24 * 60 * 60_000 : Date.parse(input.before);
    if (!Number.isFinite(cutoff)) throw new TypeError("sweep: before must be an ISO time");
    const limit = Math.max(1, Math.floor(input.limit ?? DEFAULT_SWEEP_PAGE));
    for (const { namespace, keep } of RETENTION) {
      let cursor: string | undefined;
      for (;;) {
        if (input.signal?.aborted === true) return { ...tally, pages, complete: false };
        const after = await prunePage({
          namespace,
          keep,
          ...(cursor === undefined || cursor === "" ? {} : { cursor }),
          limit,
          cutoff,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          tally,
        });
        pages += 1;
        if (after === undefined) {
          complete = false;
          break;
        }
        if (after === null) break;
        cursor = after;
      }
    }
    return { ...tally, pages, complete };
  }

  function diagnostics(): ChannelDiagnostics {
    return {
      admitted: counters.admitted,
      denied: counters.denied,
      unsupported: counters.unsupported,
      duplicates: counters.duplicates,
      queued: pendingCount(),
      active: ctx.activeRuns,
      completed: counters.completed,
      failed: counters.failed,
      cancelled: counters.cancelled,
      suspended: counters.suspended,
      deliveries: counters.deliveries,
      deliveryFailures: counters.deliveryFailures,
      renderFallbacks: counters.renderFallbacks,
      truncated: counters.truncated,
      storageFailures: counters.storageFailures,
      leaseLosses: counters.leaseLosses,
    };
  }

  return { drain, diagnostics, listUnresolved, prune, reconcile, stop, sweep };
}
