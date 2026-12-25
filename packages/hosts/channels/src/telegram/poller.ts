// Plan 263 Task 10 (split from telegram.ts): the Telegram long-poll receiver. It holds the service-owned
// receiver lease for its whole loop, parks retryable admissions in update order, and advances the
// durable cursor only past updates that are admitted, finally disposed, or parked.
import { randomUUID } from "node:crypto";
import type { OwnershipScope } from "@arnilo/prism";
import { asRecord } from "@arnilo/prism/util";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import { backoffDelayMs, delay } from "../adapter-kit.js";
import { retryableAdmission } from "../admission.js";
import type { CheckpointStore, LeaseRecord, LeaseStore } from "../checkpoint-contract.js";
import { createChannelStateStore, scopeOf } from "../state.js";
import type { ChannelAdmitOptions, ChannelInboundEvent, ChannelReceive, ChannelReceiverReport } from "../types.js";
import { callbackId, type TelegramApi, TelegramApiError, updateId } from "./api.js";
import type { TelegramInboundMedia } from "./media.js";

const RECEIVER_LEASE_NAMESPACE = "prism.channels.v1.telegram.receiver";
const RECEIVER_LEASE_KEY_PREFIX = "r1:";
/** Retryable admissions the poller holds (each with its prepared media) before it stops advancing its offset. */
const MAX_PARKED_UPDATES = 1_000;
/** How often parked admissions are retried, and the long-poll timeout while any are parked. */
const PARKED_RETRY_MS = 1_000;
/** A failed receiver-lease renewal is retried from 1 s, doubling (jittered) to 60 s (plan 263 Task 5). */
const LEASE_RETRY_BASE_MS = 1_000;
const LEASE_RETRY_MAX_MS = 60_000;

export interface TelegramPollerConfig {
  readonly connectionId: string;
  readonly checkpoints: CheckpointStore;
  readonly leases: LeaseStore;
  readonly cursorOwnership: OwnershipScope;
  readonly api: TelegramApi;
  readonly media: TelegramInboundMedia;
  readonly pollTimeoutSeconds: number;
  readonly pollLimit: number;
  readonly leaseTtlMs: number;
  readonly maxConcurrentAdmissions: number;
  readonly reportState: ChannelReceiverReport;
  readonly random?: () => number;
  /** Shared host lifecycle: stop fetching and admitting new updates while draining. */
  readonly lifecycle?: HostLifecycle;
}

function receiverKey(connectionId: string): string {
  return `${RECEIVER_LEASE_KEY_PREFIX}${connectionId}`;
}

async function releaseReceiver(
  leases: LeaseStore,
  ownership: OwnershipScope,
  connectionId: string,
  ownerId: string,
  lease: LeaseRecord | undefined,
) {
  if (lease === undefined) return;
  try {
    await leases.releaseLease({
      namespace: RECEIVER_LEASE_NAMESPACE,
      key: receiverKey(connectionId),
      ...scopeOf(ownership),
      ownerId,
      token: lease.token,
    });
  } catch {
    // A lease expiry/release failure cannot make this process the receiver again.
  }
}

interface ParkedUpdate {
  readonly id: number;
  readonly event: ChannelInboundEvent;
  readonly options: ChannelAdmitOptions;
}

/** Runs `run` over `items` with at most `limit` in flight. */
async function boundedAll<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      await run(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function createTelegramPoller(config: TelegramPollerConfig) {
  const options = config;
  const { api, media, pollTimeoutSeconds, pollLimit, leaseTtlMs, maxConcurrentAdmissions, reportState } = config;
  const state = createChannelStateStore({ checkpoints: config.checkpoints, maxJournalRecordBytes: 1024 });
  const ownerId = `telegram-poll-${randomUUID()}`;
  /** From `getMe`: lets admission ignore `/command@<another bot>` in group chats. */
  let botUsername: string | undefined;
  let lease: LeaseRecord | undefined;

  async function renew(signal: AbortSignal): Promise<boolean> {
    if (lease === undefined) return false;
    try {
      const renewed = await options.leases.renewLease({
        namespace: RECEIVER_LEASE_NAMESPACE,
        key: receiverKey(options.connectionId),
        ...scopeOf(options.cursorOwnership),
        ownerId,
        token: lease.token,
        ttlMs: leaseTtlMs,
        signal,
      });
      if (renewed === null) {
        // Lapsed or taken over: re-acquire, never renew a token another receiver may now hold.
        lease = undefined;
        return false;
      }
      lease = renewed;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A failed renewal (a store error, or a lease that lapsed) no longer ends polling: report
   * `degraded`, then renew or re-acquire with jittered backoff until it succeeds (`running`) or the
   * adapter stops (`false`). No update is fetched while the lease is not held.
   */
  async function recoverLease(signal: AbortSignal): Promise<boolean> {
    reportState("degraded", { code: "ERR_PRISM_CHANNEL_LEASE", message: "Telegram receiver lease renewal failed; retrying" });
    for (let attempt = 0; ; attempt += 1) {
      await delay(backoffDelayMs(attempt, LEASE_RETRY_BASE_MS, LEASE_RETRY_MAX_MS, options.random), signal);
      if (signal.aborted) return false;
      if (lease !== undefined && (await renew(signal))) break;
      if (signal.aborted) return false;
      try {
        const acquired = await options.leases.tryAcquireLease({
          namespace: RECEIVER_LEASE_NAMESPACE,
          key: receiverKey(options.connectionId),
          ...scopeOf(options.cursorOwnership),
          ownerId,
          ttlMs: leaseTtlMs,
          signal,
        });
        if (acquired !== null) {
          lease = acquired;
          break;
        }
      } catch {
        // Still unavailable: the next attempt waits longer.
      }
    }
    reportState("running");
    return true;
  }

  async function answerCallbackQuery(id: string, signal: AbortSignal): Promise<void> {
    try {
      await api.call<boolean>("answerCallbackQuery", { callback_query_id: id }, signal);
    } catch (error) {
      if (error instanceof TelegramApiError && error.retryAfter !== undefined) {
        try {
          await delay(error.retryAfter * 1000, signal);
          await api.call<boolean>("answerCallbackQuery", { callback_query_id: id }, signal);
        } catch {
          // Telegram requires a callback acknowledgement even when control handling later fails closed.
        }
      }
    }
  }

  /** Retryable admissions parked per chat, in update order, each with its memoized media preparation. */
  const parked = new Map<string, ParkedUpdate[]>();
  const parkedIds = new Set<number>();

  function park(chat: string, entry: ParkedUpdate): boolean {
    if (parkedIds.size >= MAX_PARKED_UPDATES) return false;
    const queue = parked.get(chat);
    if (queue === undefined) parked.set(chat, [entry]);
    else queue.push(entry);
    parkedIds.add(entry.id);
    return true;
  }

  /** True when admission settled (accepted, denied for good, unsupported); false when it should be retried. */
  async function settles(receive: ChannelReceive, event: ChannelInboundEvent, admitOptions: ChannelAdmitOptions): Promise<boolean> {
    try {
      return !retryableAdmission(await receive(event, admitOptions));
    } catch {
      return false;
    }
  }

  /** Re-admits each chat's parked updates in order; a chat stops at its first still-retryable update. */
  async function retryParked(receive: ChannelReceive): Promise<void> {
    await boundedAll([...parked.keys()], maxConcurrentAdmissions, async (chat) => {
      const queue = parked.get(chat) ?? [];
      while (queue.length > 0) {
        const head = queue[0] as ParkedUpdate;
        if (!(await settles(receive, head.event, head.options))) return;
        queue.shift();
        parkedIds.delete(head.id);
      }
      parked.delete(chat);
    });
  }

  /**
   * Admits one sorted batch. Chats run concurrently (bounded); each chat's updates run in order, and
   * an update behind a parked one in its chat is parked too. Returns the lowest update id left
   * without a disposition (parking full, or handling threw), if any.
   */
  async function admitBatch(
    batch: ReadonlyArray<{ readonly update: Record<string, unknown>; readonly id: number }>,
    receive: ChannelReceive,
    signal: AbortSignal,
  ): Promise<number | undefined> {
    const chats = new Map<
      string,
      Array<{ readonly update: Record<string, unknown>; readonly id: number; readonly event?: ChannelInboundEvent }>
    >();
    for (const { update, id } of batch) {
      const parsed = media.parseUpdate(update);
      const event = parsed === undefined || botUsername === undefined ? parsed : { ...parsed, botUsername };
      // Unparsed updates share one ordered group: they only need their callback acknowledged.
      const chat = event === undefined ? "" : `c:${event.externalConversationId}`;
      const items = chats.get(chat) ?? [];
      items.push({ update, id, ...(event === undefined ? {} : { event }) });
      chats.set(chat, items);
    }
    let blocked: number | undefined;
    await boundedAll([...chats], maxConcurrentAdmissions, async ([chat, items]) => {
      for (const item of items) {
        try {
          const callback = callbackId(item.update);
          if (callback !== undefined) await answerCallbackQuery(callback, signal);
          if (item.event === undefined) continue;
          const entry: ParkedUpdate = { id: item.id, event: item.event, options: media.admitOptions(item.event, signal) };
          const behind = (parked.get(chat)?.length ?? 0) > 0;
          if (!behind && (await settles(receive, entry.event, entry.options))) continue;
          if (park(chat, entry)) continue;
        } catch {
          // Defensive: an update whose handling threw stays unconfirmed and is polled again.
        }
        blocked = Math.min(blocked ?? item.id, item.id);
        return;
      }
    });
    return blocked;
  }

  async function poll(receive: ChannelReceive, signal: AbortSignal): Promise<void> {
    const cursor = await state.loadCursor({ ownership: options.cursorOwnership, connectionId: options.connectionId });
    let offset = cursor?.record.lastEventId === undefined ? undefined : Number(cursor.record.lastEventId) + 1;
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) offset = undefined;
    let lastRetry = 0;
    for (;;) {
      if (signal.aborted) return;
      if (options.lifecycle !== undefined && !options.lifecycle.admit()) return;
      if (parkedIds.size > 0 && Date.now() - lastRetry >= PARKED_RETRY_MS) {
        await retryParked(receive);
        lastRetry = Date.now();
      }
      let updates: unknown;
      try {
        updates = await api.call<unknown>(
          "getUpdates",
          {
            ...(offset === undefined ? {} : { offset }),
            // A short poll while updates are parked, so their retry is not held behind a long poll.
            timeout: parkedIds.size > 0 ? Math.min(pollTimeoutSeconds, PARKED_RETRY_MS / 1000) : pollTimeoutSeconds,
            limit: pollLimit,
            allowed_updates: ["message", "callback_query"],
          },
          signal,
        );
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TelegramApiError && error.retryAfter !== undefined) {
          await delay(error.retryAfter * 1000, signal);
        } else if (error instanceof TelegramApiError && (error.status === 401 || error.status === 403 || error.kind === "credential")) {
          reportState("stopped", {
            code: "ERR_PRISM_CHANNEL_AUTH",
            message: `Telegram refused the bot token (${error.status === undefined ? "credential" : `HTTP ${error.status}`}); polling stopped`,
          });
          return;
        } else {
          await delay(1000, signal);
        }
        continue;
      }
      if (options.lifecycle !== undefined && !options.lifecycle.admit()) return;
      if (!(await renew(signal)) && !(await recoverLease(signal))) return;
      if (!Array.isArray(updates)) {
        await delay(1000, signal);
        continue;
      }
      const ordered: Array<{ update: Record<string, unknown>; id: number }> = [];
      const ids = new Set<number>();
      for (const raw of updates) {
        const update = asRecord(raw);
        const id = update === undefined ? undefined : updateId(update);
        if (update === undefined || id === undefined || ids.has(id) || parkedIds.has(id)) continue;
        if (offset !== undefined && id < offset) continue;
        ids.add(id);
        ordered.push({ update, id });
      }
      ordered.sort((a, b) => a.id - b.id);
      const first = ordered[0];
      if (first === undefined) continue;
      const blocked = await admitBatch(ordered, receive, signal);
      // Every update below `last` is admitted, finally disposed, or parked: confirm them to Telegram.
      const last = blocked === undefined ? (ordered.at(-1)?.id ?? first.id) : blocked - 1;
      if (last >= first.id) {
        try {
          await state.advanceCursor({ ownership: options.cursorOwnership, connectionId: options.connectionId }, String(last));
          offset = last + 1;
        } catch {
          // Not confirmed: the batch is polled again; admitted updates are duplicates, parked ones are skipped.
          if (blocked === undefined) await delay(1000, signal);
        }
      }
      if (blocked !== undefined) await delay(1000, signal);
    }
  }

  async function release(): Promise<void> {
    await releaseReceiver(options.leases, options.cursorOwnership, options.connectionId, ownerId, lease);
    lease = undefined;
  }

  return {
    /**
     * Takes the receiver lease, reads the bot's username and refuses an active webhook, then returns the
     * running loop. The loop's failure is reported (unless `stopped()`), and the lease is released when it ends.
     */
    async start(receive: ChannelReceive, signal: AbortSignal, stopped: () => boolean): Promise<{ readonly loop: Promise<void> }> {
      try {
        const acquired = await options.leases.tryAcquireLease({
          namespace: RECEIVER_LEASE_NAMESPACE,
          key: receiverKey(options.connectionId),
          ...scopeOf(options.cursorOwnership),
          ownerId,
          ttlMs: leaseTtlMs,
          signal,
        });
        if (acquired === null) throw new Error("Telegram receiver is already active");
        lease = acquired;
        const me = asRecord(await api.call<unknown>("getMe", {}, signal));
        botUsername = typeof me?.username === "string" && me.username.length > 0 ? me.username : undefined;
        const webhook = asRecord(await api.call<unknown>("getWebhookInfo", {}, signal));
        if (typeof webhook?.url === "string" && webhook.url.length > 0) throw new Error("Telegram webhook is active; polling is refused");
      } catch (error) {
        await release();
        throw error;
      }
      // Wrapped: a returned bare promise would be awaited, and `start` would block until polling ends.
      const loop = poll(receive, signal)
        .catch((error: unknown) => {
          // The loop's failure is reported, not swallowed (plan 263 Task 5).
          if (!stopped())
            reportState("stopped", {
              code: "ERR_PRISM_CHANNEL_RECEIVER_FAILED",
              message: `Telegram polling failed: ${error instanceof Error ? error.message : "unknown error"}`,
            });
        })
        .finally(release);
      return { loop };
    },
    release,
  };
}
