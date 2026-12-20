/**
 * Sleep's per-scope lease (plan 221 Task 2; Task 1 finding 2). With a `leases` service (the SQLite or Postgres
 * session store) a lease excludes every process that shares it; without one, an in-process lease keyed by the
 * long-term memory store excludes only this process, and the README says so.
 *
 * The lease protects Sleep runs from each other. It never locks long-term memory: a session's Rehearsal writes go on,
 * and the markdown store's lock is taken per write batch by the normal write path.
 */
import { randomUUID } from "node:crypto";

export const SLEEP_LEASE_NAMESPACE = "memory.sleep";
/** Lease time-to-live; the holder renews it at a third of this while it runs. */
export const SLEEP_LEASE_TTL_MS = 60_000;

/**
 * The four `LeaseStore` methods Sleep calls (`@arnilo/prism-extensions/workflows`), declared here so the memory system
 * imports nothing across bundles. Every caller uses one owner scope (none), so a lease row never conflicts across
 * owner scopes; the key carries the tenant.
 */
export interface SleepLeaseStore {
  tryAcquireLease(input: {
    readonly namespace: string;
    readonly key: string;
    readonly ownerId: string;
    readonly ttlMs: number;
  }): Promise<{ readonly token: string } | null>;
  renewLease(input: {
    readonly namespace: string;
    readonly key: string;
    readonly ownerId: string;
    readonly token: string;
    readonly ttlMs: number;
  }): Promise<{ readonly token: string } | null>;
  releaseLease(input: {
    readonly namespace: string;
    readonly key: string;
    readonly ownerId: string;
    readonly token: string;
  }): Promise<boolean>;
}

/** A held lease: `lost()` turns true when a renewal fails; `release()` is idempotent. */
export interface SleepLease {
  lost(): boolean;
  release(): Promise<void>;
}

const LEASE_CONFLICT_CODE = "ERR_PRISM_LEASE_CONFLICT";

/** In-process leases for agents without a `leases` service, keyed by the long-term memory store. */
const held = new WeakMap<object, Set<string>>();

export function sleepLeaseKey(tenantId: string, resourceId: string): string {
  return `${tenantId}:${resourceId}`;
}

/**
 * Takes the scope's lease, or answers `in_progress` when another run holds it. A `LeaseConflictError` (a row held
 * under a different owner scope, Task 1 constraint a) also reads as `in_progress`, never as a crash.
 */
export async function acquireSleepLease(input: {
  readonly leases?: SleepLeaseStore;
  /** The long-term memory store: the in-process lease's key space. */
  readonly store: object;
  readonly key: string;
  readonly ttlMs?: number;
}): Promise<SleepLease | "in_progress"> {
  const ttlMs = input.ttlMs ?? SLEEP_LEASE_TTL_MS;
  if (input.leases === undefined) {
    let keys = held.get(input.store);
    if (keys === undefined) {
      keys = new Set();
      held.set(input.store, keys);
    }
    if (keys.has(input.key)) return "in_progress";
    keys.add(input.key);
    let released = false;
    return {
      lost: () => false,
      async release() {
        if (released) return;
        released = true;
        keys.delete(input.key);
      },
    };
  }
  const leases = input.leases;
  const ownerId = `memory-sleep:${randomUUID()}`;
  const base = { namespace: SLEEP_LEASE_NAMESPACE, key: input.key, ownerId };
  let record: { readonly token: string } | null;
  try {
    record = await leases.tryAcquireLease({ ...base, ttlMs });
  } catch (error) {
    if ((error as { code?: unknown })?.code === LEASE_CONFLICT_CODE) return "in_progress";
    throw error;
  }
  if (record === null) return "in_progress";
  let token = record.token;
  let lost = false;
  let released = false;
  const timer = setInterval(
    () => {
      leases
        .renewLease({ ...base, token, ttlMs })
        .then((renewed) => {
          if (renewed === null) lost = true;
          else token = renewed.token;
        })
        .catch(() => {
          lost = true;
        });
    },
    Math.max(1, Math.floor(ttlMs / 3)),
  );
  (timer as { unref?: () => void }).unref?.();
  return {
    lost: () => lost,
    async release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      await leases.releaseLease({ ...base, token }).catch(() => false);
    },
  };
}
